#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
// The bin target is named `Podium` so the Dock tile under `tauri dev` reads the
// product name (see Cargo.toml). rustc derives the crate name from the target
// name and warns that it is not snake case — the warning is about a spelling we
// chose deliberately, and the crate name is not something call sites ever write.
#![allow(non_snake_case)]

mod bootstrap;
#[cfg(target_os = "macos")]
mod fullscreen_escape;
mod handoff;
#[cfg(target_os = "linux")]
mod linux_backend;
mod logging;
mod payload_startup;
mod relaunch;
mod updater;
mod version;

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::path::BaseDirectory;
use tauri::webview::{DownloadEvent, NewWindowResponse};
#[cfg(target_os = "macos")]
use tauri::window::{Effect, EffectState, EffectsBuilder};
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_dialog::DialogExt;
use updater::{check_update, claim_update_ownership, install_update, set_update_channel};

const DESKTOP_SUPERVISED_ENV: &str = "PODIUM_DESKTOP_SUPERVISED";
const PODIUM_CLI_PATH_ENV: &str = "PODIUM_CLI_PATH";
const DESKTOP_SUCCESSOR_FILE_ENV: &str = "PODIUM_DESKTOP_SUCCESSOR_FILE";
/// BSD EX_CONFIG: the CLI's established signal for a daemon the server rejected
/// permanently. systemd already treats this as RestartPreventExitStatus.
const DAEMON_BLOCKED_EXIT_CODE: i32 = 78;
/// This shell's own PID, handed to every backend we spawn so the backend can tie its
/// lifetime to ours (POD-1228). The reap below only runs on a deliberate quit — a GUI
/// crash, a SIGKILL, or a plain SIGTERM executes none of our exit code at all, and the
/// sidecar is simply reparented and keeps holding the fixed hook-ingest port. Nothing we
/// can put in an exit handler covers "the exit handler never ran", so the backend polls
/// for our death instead (packages/runtime/src/supervisor.ts).
const SUPERVISOR_PID_ENV: &str = "PODIUM_SUPERVISOR_PID";
const PODIUM_URL_SCHEME: &str = "podium";
// Each pre-activation layer rejects its newest input after 32 accepted URLs.
// Keeping the native queue finite prevents an OS-delivered burst from growing
// without bound while the webview is absent or cannot evaluate the bridge.
const NATIVE_OPEN_QUEUE_CAPACITY: usize = 32;
const SUPERVISOR_SHUTDOWN_FILE_ENV: &str = "PODIUM_SUPERVISOR_SHUTDOWN_FILE";

fn supervisor_shutdown_file() -> std::path::PathBuf {
    bootstrap::state_dir()
        .join("desktop-supervisors")
        .join(format!("{}.shutdown", std::process::id()))
}

fn bundled_sidecar_resource(windows: bool) -> &'static str {
    if windows {
        "resources/podium.exe"
    } else {
        "resources/podium"
    }
}
const NATIVE_WINDOW_PERMISSIONS: &[&str] = &[
    "core:window:allow-start-dragging",
    "core:window:allow-internal-toggle-maximize",
    "core:window:allow-set-theme",
    "allow-claim-update-ownership",
    "allow-check-update",
    "allow-install-update",
    "allow-set-update-channel",
    "allow-repair-payload",
    "allow-daemon-connectivity",
    "allow-begin-cloud-sign-in",
    "allow-runtime-probe-report",
    // A remote window may name a candidate; native code verifies the pinned key.
    "allow-cloud-move",
    "allow-move-server",
    "process:allow-restart",
];

#[derive(Default)]
struct DesktopSuccessorState {
    pid: AtomicU32,
    file: Mutex<Option<std::path::PathBuf>>,
}

/// A local backend restart is different from an outage: while supervision is deliberately
/// bringing the process back, the served document must stay put. The watchdog owns the health
/// check that ends this pause because `spawn()` only proves that a process exists, not that its
/// identity-checked HTTP endpoint is ready. The startup probe and outage watchdog allow 120 seconds,
/// exceeding the parent's 90-second migration-bearing handover deadline.
#[derive(Default)]
struct LocalRestartPause {
    started: Mutex<Option<std::time::Instant>>,
}

impl LocalRestartPause {
    const BUDGET: std::time::Duration =
        std::time::Duration::from_secs(bootstrap::SERVER_BOOT_BUDGET_SECS);

    fn begin(&self) {
        if let Ok(mut started) = self.started.lock() {
            started.get_or_insert_with(std::time::Instant::now);
        }
    }

    fn is_active(&self) -> bool {
        self.started.lock().is_ok_and(|started| started.is_some())
    }

    fn should_stand_down(&self, server_ready: bool) -> bool {
        self.should_stand_down_at(server_ready, std::time::Instant::now())
    }

    fn should_stand_down_at(&self, server_ready: bool, now: std::time::Instant) -> bool {
        let Ok(mut started) = self.started.lock() else {
            return false;
        };
        let Some(since) = *started else {
            return false;
        };
        if server_ready || now.saturating_duration_since(since) >= Self::BUDGET {
            *started = None;
            return false;
        }
        true
    }
}

#[derive(Clone)]
struct PayloadRepairPaths {
    seed: std::path::PathBuf,
    install: std::path::PathBuf,
}

#[derive(Default)]
struct PayloadRepairState {
    paths: Mutex<Option<PayloadRepairPaths>>,
    busy: AtomicBool,
}

#[derive(Default)]
struct NativeOpenQueue {
    state: Mutex<NativeOpenQueueState>,
}

#[derive(Default)]
struct NativeOpenQueueState {
    pending: VecDeque<String>,
    draining: bool,
}

fn is_configured_podium_url(url: &Url) -> bool {
    url.scheme() == PODIUM_URL_SCHEME
}

fn native_open_eval(raw: &str) -> String {
    let literal = serde_json::to_string(raw).unwrap_or_else(|_| "\"\"".to_string());
    format!("window.__PODIUM_DELIVER_NATIVE_OPEN__?.({literal});")
}

fn enqueue_native_open(queue: &NativeOpenQueue, raw: String) -> bool {
    let mut state = queue.state.lock().unwrap();
    // The head being evaluated is still accepted work even while it is
    // temporarily outside `pending`. Count it so a concurrent arrival cannot
    // turn a full 32-entry queue into 33 when that head has to be restored.
    let accepted = state.pending.len() + usize::from(state.draining);
    if accepted >= NATIVE_OPEN_QUEUE_CAPACITY {
        log::warn!("dropping newest OS-delivered Podium URL because the native-open queue is full");
        return false;
    }
    state.pending.push_back(raw);
    true
}

fn drain_native_open_queue(queue: &NativeOpenQueue, mut deliver: impl FnMut(&str) -> bool) {
    {
        let mut state = queue.state.lock().unwrap();
        if state.draining {
            return;
        }
        state.draining = true;
    }

    loop {
        let Some(raw) = ({
            let mut state = queue.state.lock().unwrap();
            let next = state.pending.pop_front();
            if next.is_none() {
                state.draining = false;
            }
            next
        }) else {
            return;
        };

        if !deliver(&raw) {
            let mut state = queue.state.lock().unwrap();
            state.pending.push_front(raw);
            state.draining = false;
            return;
        }
    }
}

fn deliver_or_queue_native_open(app: &AppHandle, queue: &NativeOpenQueue, url: &Url) {
    if !is_configured_podium_url(url) {
        log::warn!("refusing OS-delivered URL outside the configured podium scheme");
        return;
    }
    log::info!("accepted an OS-delivered Podium URL");
    let raw = url.as_str().to_string();
    // Every accepted URL enters one authoritative FIFO before delivery. A
    // warm URL must never bypass older cold work or a head restored after an
    // eval failure, and concurrent flush attempts are serialized by the
    // queue's draining flag.
    enqueue_native_open(queue, raw);
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    // A deep link is an explicit request to return to Podium. CloseRequested
    // hides the main window, so warm delivery must restore it before the page
    // activates the target. RunEvent::Reopen only covers Dock activation.
    let _ = window.show();
    let _ = window.set_focus();
    flush_native_open_queue(&window, queue);
}

fn flush_native_open_queue(window: &tauri::WebviewWindow, queue: &NativeOpenQueue) {
    drain_native_open_queue(queue, |raw| {
        if let Ok(url) = Url::parse(raw) {
            if url.host_str() == Some("signed-in") {
                // Reserved for native cookie delivery, never forwarded into page JS.
                let target = bootstrap::read_config()
                    .server_url
                    .and_then(|server| handoff::receive(&url, &server));
                match target {
                    Some(target) => {
                        if window.navigate(target).is_err() {
                            log::warn!("could not navigate to desktop sign-in redemption");
                            window
                                .app_handle()
                                .dialog()
                                .message("Could not finish signing in. Please try again.")
                                .title("Sign-in failed")
                                .show(|_| {});
                        }
                    }
                    None => {
                        log::warn!("refusing invalid desktop sign-in handoff");
                        window
                            .app_handle()
                            .dialog()
                            .message(
                                "This sign-in link is invalid or no cloud server is configured.",
                            )
                            .title("Sign-in failed")
                            .show(|_| {});
                    }
                }
                return true;
            }
        }
        if let Err(error) = window.eval(native_open_eval(raw)) {
            log::warn!("could not flush a native Podium URL: {error}");
            return false;
        }
        true
    });
}

/// Initialization scripts run before the React tree. Rust can therefore hand
/// cold and warm URLs to this tiny page-local queue without racing the host's
/// effect. The host marks itself ready only after its CustomEvent listener is
/// installed, and every queued raw URL is dispatched once through that event.
fn native_open_bridge_script() -> &'static str {
    include_str!("../native-open.js")
}

/// A `Command` for the payload entrypoint. On Windows the backend is a console program:
/// without CREATE_NO_WINDOW every start would open a console window next to the app.
fn payload_command(runnable: &Path) -> Command {
    let mut command = Command::new(runnable);
    if let Some(install) = runnable.parent() {
        command.envs(bootstrap::payload_launcher_env(install));
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

/// Opt-in WebView2 remote debugging for driving the Windows app from tests and agents
/// (`PODIUM_WEBVIEW_DEBUG_PORT=9222`; scripts/boat-windows/ui.ts connects to it). Setting
/// browser arguments replaces Tauri's defaults, so they are repeated here. The usual
/// WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS does not work: WebView2 ignores it once the app
/// passes arguments of its own.
#[cfg(windows)]
fn webview_debug_browser_args() -> Option<String> {
    let port = std::env::var("PODIUM_WEBVIEW_DEBUG_PORT").ok()?;
    let port: u16 = port.trim().parse().ok()?;
    Some(format!(
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --remote-debugging-port={port}"
    ))
}

fn local_host_sidecar_command(
    runnable: &Path,
    sidecar_args: &[String],
    port: u16,
    web_dir: &Path,
    mobile_web_dir: &Path,
    shutdown_file: &Path,
) -> Command {
    // A transfer or prior orderly stop may have consumed this marker. Every new child starts
    // from an absent marker; the path is scoped to this shell PID.
    let _ = std::fs::remove_file(shutdown_file);
    let mut command = payload_command(runnable);
    command
        .args(sidecar_args)
        // The daemon makes this exact fleet-managed CLI authoritative for every session.
        .env(PODIUM_CLI_PATH_ENV, runnable)
        .env(
            DESKTOP_SUCCESSOR_FILE_ENV,
            runnable
                .parent()
                .expect("payload entrypoint has an install directory")
                .join(".desktop-successor-pid"),
        )
        .env("PODIUM_PORT", port.to_string())
        .env("PODIUM_WEB_DIR", web_dir.to_string_lossy().to_string())
        .env(
            "PODIUM_MOBILE_WEB_DIR",
            mobile_web_dir.to_string_lossy().to_string(),
        )
        .env(DESKTOP_SUPERVISED_ENV, "1")
        .env("PODIUM_DESKTOP_VERSION", version::APP_VERSION)
        .env(
            "PODIUM_DESKTOP_ARTIFACT_DIGEST",
            crate::updater::native_installed_digest().unwrap_or_default(),
        )
        .env(SUPERVISOR_PID_ENV, std::process::id().to_string())
        .env(SUPERVISOR_SHUTDOWN_FILE_ENV, shutdown_file);
    command
}

/// The supervised parent for a machine whose server is elsewhere. It takes no server
/// argument: `podium parent --takeover` reads the machine's own config and supervisor state
/// and resolves its service assignment from those (docs/specs/supervisor-machine-presence.md
/// §2). The shell starts it; it never tells it what to run.
fn remote_parent_command(runnable: &Path, shutdown_file: &Path) -> Command {
    let _ = std::fs::remove_file(shutdown_file);
    let mut command = payload_command(runnable);
    command
        .args(["parent", "--takeover"])
        .env(PODIUM_CLI_PATH_ENV, runnable)
        .env(
            DESKTOP_SUCCESSOR_FILE_ENV,
            runnable
                .parent()
                .expect("payload entrypoint has an install directory")
                .join(".desktop-successor-pid"),
        )
        .env(DESKTOP_SUPERVISED_ENV, "1")
        .env("PODIUM_DESKTOP_VERSION", version::APP_VERSION)
        .env(
            "PODIUM_DESKTOP_ARTIFACT_DIGEST",
            crate::updater::native_installed_digest().unwrap_or_default(),
        )
        .env(SUPERVISOR_PID_ENV, std::process::id().to_string())
        .env(SUPERVISOR_SHUTDOWN_FILE_ENV, shutdown_file);
    command
}

/// Where a webview download lands: `downloads/<name>`, stepping to `name (2).ext`,
/// `name (3).ext`, … past whatever already exists. `name` is whatever the response
/// or URL called the file; anything path-like in it is reduced to its final
/// component so a served name can never climb out of the downloads folder.
fn download_destination(downloads: &Path, name: &str) -> PathBuf {
    let leaf = name.rsplit(['/', '\\']).next().unwrap_or("").trim();
    let leaf = if leaf.is_empty() || leaf == "." || leaf == ".." {
        "download"
    } else {
        leaf
    };
    let candidate = downloads.join(leaf);
    if !candidate.exists() {
        return candidate;
    }
    let (stem, ext) = match leaf.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => (stem, Some(ext)),
        _ => (leaf, None),
    };
    (2..)
        .map(|n| match ext {
            Some(ext) => downloads.join(format!("{stem} ({n}).{ext}")),
            None => downloads.join(format!("{stem} ({n})")),
        })
        .find(|path| !path.exists())
        .expect("an unbounded counter finds a free name")
}

/// The file's own name for a download: the URL's last path segment, or the
/// `download=` name the file viewer's link carries when the route is query-style
/// (`/files/asset?…&path=%2Fw%2Fnotes.md&download=1`), whose last segment is just
/// "asset". The server's Content-Disposition holds the same name; wry does not
/// hand it to this hook, so it is recovered from the URL the page built.
fn download_name_from_url(url: &Url) -> String {
    let from_path = url
        .query_pairs()
        .find(|(key, _)| key == "path")
        .map(|(_, value)| value.into_owned())
        .and_then(|path| path.rsplit('/').next().map(str::to_owned))
        .filter(|leaf| !leaf.is_empty());
    from_path
        .or_else(|| {
            url.path_segments()
                .and_then(|segments| segments.last().map(str::to_owned))
                .filter(|leaf| !leaf.is_empty())
        })
        .unwrap_or_else(|| "download".to_string())
}

/// The name to save under: the one the webview suggests, which it took from the server's
/// Content-Disposition or the link's `download`, else what the address says.
fn download_name(suggested: &Path, url: &Url) -> String {
    suggested
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| download_name_from_url(url))
}

/// Whether the file can be created there. macOS lets a person refuse an app the Downloads
/// folder, and every later write then fails without a word; trying is the only way to know, and
/// the first try is what makes macOS ask.
fn can_create(path: &Path) -> std::io::Result<()> {
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)?;
    std::fs::remove_file(path)
}

/// Ask where to save. Choosing the place in the system's own panel is also what allows the app
/// to write there, whatever its folder permissions say. Runs on the main thread, as the
/// download callback of WebKit does.
#[cfg(target_os = "macos")]
fn ask_where_to_save(name: &str) -> Option<PathBuf> {
    rfd::FileDialog::new().set_file_name(name).save_file()
}

/// Where a download goes, `None` when the person cancelled or there is no place for it.
fn choose_download_target(downloads: Option<PathBuf>, name: &str) -> Result<Option<PathBuf>, String> {
    let problem = match downloads {
        Some(downloads) => {
            let target = download_destination(&downloads, name);
            match can_create(&target) {
                Ok(()) => return Ok(Some(target)),
                Err(error) => format!("cannot save to {}: {error}", downloads.display()),
            }
        }
        None => "this account has no downloads folder".to_string(),
    };
    log::warn!("{problem}");
    #[cfg(target_os = "macos")]
    return Ok(ask_where_to_save(name));
    #[cfg(not(target_os = "macos"))]
    Err(problem)
}

fn download_failed_notice(app: &AppHandle, detail: &str) {
    app.dialog()
        .message(detail)
        .title("Download failed")
        .show(|_| {});
}

/// The addresses the operating system's browser (or mail or phone app) opens for us.
fn opens_outside(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https" | "mailto" | "tel")
}

fn native_window_capability(
    identifier: &str,
    remote_pattern: Option<String>,
) -> tauri::ipc::CapabilityBuilder {
    let mut capability = tauri::ipc::CapabilityBuilder::new(identifier).window("main");
    for permission in NATIVE_WINDOW_PERMISSIONS {
        capability = capability.permission(*permission);
    }
    if let Some(pattern) = remote_pattern {
        capability = capability.remote(pattern);
    }
    capability
}

fn retarget_session_cookie(
    app: &AppHandle,
    source_url: &Url,
    server_url: &str,
) -> Result<bool, String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "main window is unavailable".to_string())?;
    let cookies = window
        .cookies_for_url(source_url.clone())
        .map_err(|error| format!("cannot read local session cookie: {error}"))?;
    let Some(source_cookie) = cookies
        .into_iter()
        .find(|cookie| cookie.name() == bootstrap::device_sign_in_cookie_name(source_url.scheme()))
    else {
        return Ok(false);
    };
    let target_cookie = bootstrap::session_cookie_for_target(source_cookie.value(), server_url)?;
    window
        .set_cookie(target_cookie)
        .map_err(|error| format!("cannot set transferred session cookie: {error}"))?;
    Ok(true)
}

fn retarget_existing_window(
    app: &AppHandle,
    source_url: &Url,
    server_url: &str,
) -> Result<(), String> {
    // The local daemon has moved. The signed-in page waits for its own
    // notice and confirmation, with no machine-transfer cookie handoff.
    if bootstrap::cloud_move::pending_desktop_source().is_some() {
        return Ok(());
    }
    let target = Url::parse(&bootstrap::webview_http_url(server_url))
        .map_err(|error| format!("invalid transfer target: {error}"))?;
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "main window is unavailable".to_string())?;
    if window
        .url()
        .is_ok_and(|current| current.origin() == target.origin())
    {
        // The page followed its server by itself: it keeps its place and the sign-in it got there.
        log::info!("the window is already on the transferred origin");
        return grant_transfer_remote_capabilities(app, server_url);
    }
    match retarget_session_cookie(app, source_url, server_url)? {
        true => {
            log::info!("copied the device sign-in cookie in memory for the transferred origin")
        }
        false => log::info!("no local device sign-in cookie to transfer"),
    }
    grant_transfer_remote_capabilities(app, server_url)?;
    window
        .navigate(target)
        .map_err(|error| format!("cannot navigate transferred window: {error}"))?;
    log::info!("existing window retargeted to transferred origin");
    Ok(())
}

/// The page follows its moved server by navigating itself. Give the address the server went to
/// the shell's native rights (window controls, links, updates) before that page loads; without
/// them it could not check for updates until the app was started again (POD-9222).
fn grant_followed_move(app: &AppHandle, url: &Url) {
    let Some(server_url) = bootstrap::finished_move_target() else {
        return;
    };
    let moved_here = Url::parse(&bootstrap::webview_http_url(&server_url))
        .is_ok_and(|target| target.origin() == url.origin());
    if !moved_here {
        return;
    }
    match grant_transfer_remote_capabilities(app, &server_url) {
        Ok(()) => log::info!("the page follows its server to {server_url}"),
        Err(error) => log::error!("{error}"),
    }
}

/// How often a LOCAL window re-checks that the server it is loaded from is still there.
const LOCAL_DOCUMENT_POLL: std::time::Duration = std::time::Duration::from_secs(1);

/// How many healthy polls between refreshes of the persisted local build stamp.
///
/// The stamp the PAGE holds is fixed at window creation (an initialization script cannot be
/// rewritten), so a server updated in place mid-session leaves the open window's copy one
/// build behind. What this refresh buys is the NEXT boot: the stale guard on the baked
/// fallback then grades itself against the build that most recently owned the local data,
/// not against whatever was running when the app was last launched. ~30s, because the read
/// is a `/version` GET and that endpoint may read git on a source host (POD-2048).
const LOCAL_BUILD_STAMP_REFRESH_POLLS: u32 = 30;

/// Keep a local (all-in-one / server) window on a document that can actually render.
///
/// The boot probe answers one question — "was the sidecar up when we opened the window" — and
/// the acceptance case is the other one: kill the server while the app is RUNNING and the
/// webview is parked on a dead origin, where a reload gets the webview engine's own network
/// error page instead of Podium's reconnect UX. So the shell keeps watching and MOVES the
/// window: to the baked dist after a sustained outage, and back to the served origin once the
/// server returns — the convergent direction, because the served UI is the one that matches
/// the server.
///
/// Two rules keep this from being a footgun:
///
/// - It moves the window between THIS shell's own two documents, and once to the server's new
///   address when the server has moved away and the page did not follow by itself. The moment
///   the window is on anything else it stops: a REMOTE origin is not ours to move.
/// - The liveness poll is cheap (`/health`), but RETURNING to the served origin requires the
///   identity-checked probe, because that is a decision to LOAD a page from that origin.
fn spawn_local_document_watchdog(
    app: AppHandle,
    port: u16,
    shutting_down: Arc<AtomicBool>,
    local_restart: Arc<LocalRestartPause>,
) {
    std::thread::spawn(move || {
        if cfg!(debug_assertions)
            && std::env::var("PODIUM_DESKTOP_RUNTIME_PROBE").as_deref()
                == Ok("server-down-disabled")
        {
            log::warn!("runtime probe deliberately disabled the local document watchdog");
            return;
        }
        let (Ok(served), Ok(baked)) = (
            Url::parse(&bootstrap::local_served_http_url(port)),
            Url::parse(bootstrap::baked_document_url()),
        ) else {
            log::warn!("local document watchdog not started: unparseable document URL");
            return;
        };
        let mut watch = bootstrap::ServedOriginWatch::default();
        let mut window_seen = false;
        let mut polls_since_stamp: u32 = 0;
        loop {
            std::thread::sleep(LOCAL_DOCUMENT_POLL);
            if shutting_down.load(Ordering::Acquire) {
                return;
            }
            let Some(window) = app.get_webview_window("main") else {
                // Before the build: keep waiting. After it: the window is gone for good.
                if window_seen {
                    return;
                }
                continue;
            };
            window_seen = true;
            let Ok(current) = window.url() else { continue };
            let Some(showing) = bootstrap::document_shown(&current, port) else {
                log::info!("local document watchdog stopping: window is on {current}");
                return;
            };
            if local_restart.is_active() {
                let server_ready = bootstrap::probe_local_server(port);
                if local_restart.should_stand_down(server_ready) {
                    watch = bootstrap::ServedOriginWatch::default();
                    log::info!("local document watchdog standing down for supervised restart");
                    continue;
                }
                // A successful identity probe or the bounded boot budget ends the pause. In
                // either case discard any pre-restart streak; the next ordinary poll begins a
                // new observation window.
                watch = bootstrap::ServedOriginWatch::default();
                if server_ready {
                    continue;
                }
            }
            let healthy = match showing {
                bootstrap::LocalDocument::Served => bootstrap::local_server_alive(port),
                bootstrap::LocalDocument::Baked => bootstrap::probe_local_server(port),
            };
            // Keep the persisted build stamp current while the server is up, so the stale
            // guard on a later baked boot grades against the right build.
            polls_since_stamp = polls_since_stamp.saturating_add(1);
            if !healthy && bootstrap::cloud_move::pending_desktop_source().is_some() {
                // A retired origin serves a 410 notice. Keep it on screen for confirmation.
                return;
            }
            if healthy && polls_since_stamp >= LOCAL_BUILD_STAMP_REFRESH_POLLS {
                polls_since_stamp = 0;
                bootstrap::record_local_build_stamp(port);
            }
            let target = watch.observe(showing, healthy);
            if watch.ask_for_move() {
                if let Some(server_url) = bootstrap::finished_move_target() {
                    log::info!("the local server moved to {server_url}; the window follows it");
                    match retarget_existing_window(&app, &served, &server_url) {
                        Ok(()) => return,
                        Err(error) => log::warn!("the window could not follow: {error}"),
                    }
                }
            }
            let Some(target) = target else { continue };
            let (url, label) = match target {
                bootstrap::LocalDocument::Baked => (baked.clone(), "baked dist fallback"),
                bootstrap::LocalDocument::Served => (served.clone(), "local server"),
            };
            log::info!("local server is {healthy}; moving the window to the {label}");
            // `current` was sampled before a probe that may block for 1.5 seconds. A transfer
            // can retarget the window during that gap; re-read immediately before navigation
            // so this watchdog never drags a transferred window back to its baked document.
            let Ok(latest) = window.url() else { continue };
            if latest != current {
                log::info!(
                    "local document watchdog skipped {label}: window moved from {current} to {latest}"
                );
                continue;
            }
            if let Err(error) = window.navigate(url) {
                log::warn!("could not move the window to the {label}: {error}");
            }
        }
    });
}

/// How often supervision checks whether the backend child is still alive. Cheap enough to be
/// invisible and far below the 500ms floor of the respawn backoff, so it costs no reaction time.
const SUPERVISION_POLL: std::time::Duration = std::time::Duration::from_millis(200);

/// How long a reaped backend gets to close sessions, drain logs, and remove its pidfile before a
/// forced kill. The supervisor checks the cross-platform shutdown marker once per second and the
/// normal server close budget is four seconds, so six seconds leaves room for both.
const REAP_GRACE: std::time::Duration = std::time::Duration::from_secs(6);
const REAP_POLL: std::time::Duration = std::time::Duration::from_millis(50);

/// Ask the backend to exit, and make sure it does.
///
/// `Child::kill` is the wrong first move for a process that owns sessions, a pidfile, and a log
/// sink. The marker gives every OS the same cooperative path through the runtime supervisor.
/// Unix also receives SIGTERM for compatibility with older sidecars. A forced kill stays as the
/// bounded backstop, so quitting can never hang indefinitely.
///
/// Unix only for the signal because `std::process` has no portable "terminate politely". The
/// marker is the primary cross-platform request, including on Windows.
fn reap_backend(child: &mut std::process::Child) {
    let shutdown_file = supervisor_shutdown_file();
    if let Some(parent) = shutdown_file.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Err(error) = std::fs::write(&shutdown_file, b"shutdown\n") {
        log::warn!("cannot request graceful backend shutdown: {error}");
    }

    #[cfg(unix)]
    {
        // SIGTERM. Declared here rather than pulled in via `libc`: this is the crate's only FFI,
        // and the signature (`int kill(pid_t, int)`, `pid_t` = i32) is fixed by POSIX.
        unsafe extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        const SIGTERM: i32 = 15;
        let pid = child.id() as i32;
        if pid > 1 {
            unsafe {
                kill(pid, SIGTERM);
            }
        }
    }
    let deadline = std::time::Instant::now() + REAP_GRACE;
    while std::time::Instant::now() < deadline {
        match child.try_wait() {
            // Exited on its own terms, or is already unwaitable — either way, done.
            Ok(Some(_)) | Err(_) => return,
            Ok(None) => std::thread::sleep(REAP_POLL),
        }
    }
    log::warn!("backend did not exit within the graceful shutdown budget; killing");
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(target_os = "linux")]
fn process_executable(pid: u32) -> Option<std::path::PathBuf> {
    std::fs::read_link(format!("/proc/{pid}/exe")).ok()
}

#[cfg(target_os = "macos")]
fn process_executable(pid: u32) -> Option<std::path::PathBuf> {
    #[link(name = "proc")]
    unsafe extern "C" {
        fn proc_pidpath(pid: i32, buffer: *mut std::ffi::c_void, buffersize: u32) -> i32;
    }
    let mut buffer = [0_u8; 4096];
    let length = unsafe {
        proc_pidpath(
            pid as i32,
            buffer.as_mut_ptr().cast::<std::ffi::c_void>(),
            buffer.len() as u32,
        )
    };
    if length <= 0 {
        return None;
    }
    let end = buffer
        .iter()
        .position(|byte| *byte == 0)
        .unwrap_or(length as usize);
    Some(std::path::PathBuf::from(std::ffi::OsStr::from_bytes(
        &buffer[..end],
    )))
}

#[cfg(target_os = "macos")]
use std::os::unix::ffi::OsStrExt;

#[cfg(windows)]
mod win_process {
    //! Process queries the successor adoption needs, from kernel32 directly (no extra crate).
    use std::os::windows::ffi::OsStringExt;
    type Handle = *mut std::ffi::c_void;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
        fn CloseHandle(handle: Handle) -> i32;
        fn GetExitCodeProcess(handle: Handle, code: *mut u32) -> i32;
        fn QueryFullProcessImageNameW(handle: Handle, flags: u32, name: *mut u16, size: *mut u32) -> i32;
    }

    fn with_process<T>(pid: u32, f: impl FnOnce(Handle) -> Option<T>) -> Option<T> {
        if pid == 0 {
            return None;
        }
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() {
            return None;
        }
        let result = f(handle);
        unsafe { CloseHandle(handle) };
        result
    }

    /// A pid names a live process only while it has not exited: Windows keeps the object (and
    /// so OpenProcess succeeds) as long as any handle to an exited process is open.
    pub fn is_alive(pid: u32) -> bool {
        with_process(pid, |handle| {
            let mut code = 0_u32;
            (unsafe { GetExitCodeProcess(handle, &mut code) } != 0).then_some(code == STILL_ACTIVE)
        })
        .unwrap_or(false)
    }

    pub fn executable(pid: u32) -> Option<std::path::PathBuf> {
        with_process(pid, |handle| {
            let mut buffer = vec![0_u16; 32_768];
            let mut size = buffer.len() as u32;
            let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut size) };
            (ok != 0).then(|| std::ffi::OsString::from_wide(&buffer[..size as usize]).into())
        })
    }
}

#[cfg(windows)]
fn process_executable(pid: u32) -> Option<std::path::PathBuf> {
    win_process::executable(pid)
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn process_executable(_pid: u32) -> Option<std::path::PathBuf> {
    None
}

/// Render the complete child termination fact that matters to supervision. `ExitStatus::code()`
/// alone loses the most useful distinction here: a daemon killed by a signal is not the same
/// event as one that deliberately returned the terminal-refusal code. Keep this helper platform
/// neutral so the same record shape is available in Linux, macOS, and Windows diagnostics.
fn exit_status_details(status: Option<&std::process::ExitStatus>) -> String {
    let Some(status) = status else {
        return "status=unavailable code=None signal=None".to_string();
    };
    // Annotated because the `#[cfg(not(unix))]` arm is a bare `None` with nothing to infer from:
    // on Windows this block is the ONLY definition of `signal`, and inference has no other site
    // to take the parameter from. Unix compiles either way, so the mistake is invisible until a
    // Windows build runs.
    let signal: Option<i32> = {
        #[cfg(unix)]
        {
            std::os::unix::process::ExitStatusExt::signal(status)
        }
        #[cfg(not(unix))]
        {
            None
        }
    };
    format!(
        "status={status:?} code={:?} signal={signal:?} success={} raw={:?}",
        status.code(),
        status.success(),
        status,
    )
}

/// Include the PID and the executable the kernel says that PID is actually running. The launch
/// path knows which file it asked for, but an atomic payload swap can make that path stale by the
/// time a respawn occurs; `/proc`/`proc_pidpath` is the evidence of what really ran.
fn child_details(child: &std::process::Child) -> String {
    let pid = child.id();
    let executable = process_executable(pid)
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|| "<unavailable>".to_string());
    format!("pid={pid} executable={executable}")
}

#[cfg(unix)]
fn process_is_alive(pid: u32) -> bool {
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    if pid <= 1 {
        return false;
    }
    let result = unsafe { kill(pid as i32, 0) };
    result == 0 || std::io::Error::last_os_error().raw_os_error() == Some(1)
}

#[cfg(windows)]
fn process_is_alive(pid: u32) -> bool {
    win_process::is_alive(pid)
}

#[cfg(not(any(unix, windows)))]
fn process_is_alive(_pid: u32) -> bool {
    false
}

fn successor_is_payload_parent(pid: u32, successor_file: &Path) -> bool {
    let Some(install) = successor_file.parent() else {
        return false;
    };
    let expected = install.join(if cfg!(windows) {
        "podium-cli.exe"
    } else {
        "podium-cli"
    });
    let (Ok(expected), Some(actual)) = (expected.canonicalize(), process_executable(pid)) else {
        return false;
    };
    actual.canonicalize().is_ok_and(|path| path == expected)
}

fn take_live_successor_pid(path: &Path) -> Option<u32> {
    let raw = std::fs::read_to_string(path).ok()?;
    let _ = std::fs::remove_file(path);
    let pid = raw.trim().parse::<u32>().ok()?;
    if pid == std::process::id() {
        return None;
    }
    (process_is_alive(pid) && successor_is_payload_parent(pid, path)).then_some(pid)
}

fn reap_successor_pid(pid: u32, successor_file: &Path) {
    #[cfg(unix)]
    {
        unsafe extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        const SIGTERM: i32 = 15;
        const SIGKILL: i32 = 9;
        if pid <= 1 || !successor_is_payload_parent(pid, successor_file) {
            log::warn!("refusing to signal unverified successor pid {pid}");
            return;
        }
        unsafe {
            kill(pid as i32, SIGTERM);
        }
        let deadline = std::time::Instant::now() + REAP_GRACE;
        while std::time::Instant::now() < deadline {
            if !process_is_alive(pid) {
                return;
            }
            std::thread::sleep(REAP_POLL);
        }
        if successor_is_payload_parent(pid, successor_file) {
            unsafe {
                kill(pid as i32, SIGKILL);
            }
        }
    }
}

fn follow_successor_chain(
    successor_file: &Path,
    first_pid: u32,
    successor: &Arc<DesktopSuccessorState>,
    shutting_down: &Arc<AtomicBool>,
) -> bool {
    let mut pid = first_pid;
    loop {
        successor.pid.store(pid, Ordering::Release);
        log::info!("desktop supervision followed parent handover to pid {pid}");
        while process_is_alive(pid) && successor_is_payload_parent(pid, successor_file) {
            if shutting_down.load(Ordering::Acquire) {
                return true;
            }
            std::thread::sleep(SUPERVISION_POLL);
        }
        match take_live_successor_pid(successor_file) {
            Some(next) => pid = next,
            None => {
                successor.pid.store(0, Ordering::Release);
                return false;
            }
        }
    }
}

/// Wait for the supervised child to exit **without holding the child slot's lock while it runs**.
///
/// The lock is the hand-off between this thread and the quit path: `RunEvent::Exit` and
/// `WindowEvent::Destroyed` both lock the same slot, on the main thread, to take the child and
/// kill it. Blocking in `Child::wait()` under that lock holds it for the child's ENTIRE lifetime,
/// so ⌘Q deadlocked — the main thread waited for a lock released only by the child dying, and the
/// only thing that would have killed the child was the main thread. macOS force quits an app whose
/// main thread never returns from `terminate:`, which is what "the desktop app crashes on ⌘Q" was.
/// Polling `try_wait` costs one syscall every [`SUPERVISION_POLL`] and leaves the slot free
/// between checks.
///
/// Returns `None` when there is nothing left to supervise: the slot was emptied by a shutdown
/// handler, or shutdown began while waiting. `Some(status)` is the exit the caller must decide on
/// — `Some(None)` when the exit happened but its status could not be read.
fn await_child_exit(
    child_state: &Arc<Mutex<Option<std::process::Child>>>,
    shutting_down: &Arc<AtomicBool>,
    poll: std::time::Duration,
    successor: Option<&Arc<DesktopSuccessorState>>,
    local_restart: Option<&Arc<LocalRestartPause>>,
) -> Option<Option<std::process::ExitStatus>> {
    loop {
        if let (Some(successor), Some(local_restart)) = (successor, local_restart) {
            let handover_started = successor
                .file
                .lock()
                .ok()
                .and_then(|path| path.clone())
                .is_some_and(|path| path.exists());
            if handover_started {
                local_restart.begin();
            }
        }
        {
            let mut guard = child_state.lock().unwrap();
            match guard.as_mut() {
                Some(child) => match child.try_wait() {
                    Ok(Some(status)) => {
                        log::info!(
                            "supervised backend child exited; pid={} {}",
                            child.id(),
                            exit_status_details(Some(&status)),
                        );
                        return Some(Some(status));
                    }
                    Ok(None) => {}
                    Err(error) => {
                        log::error!(
                            "cannot poll the supervised backend; pid={} executable={:?}: {error}",
                            child.id(),
                            process_executable(child.id()),
                        );
                        return Some(None);
                    }
                },
                None => return None,
            }
        }
        if shutting_down.load(Ordering::Acquire) {
            return None;
        }
        std::thread::sleep(poll);
    }
}

fn should_respawn_backend(exit_code: Option<i32>) -> bool {
    exit_code != Some(DAEMON_BLOCKED_EXIT_CODE)
}

/// Supervise the backend child. Ordinary exits retain the existing bounded-backoff respawn;
/// only a durable, matching server-transfer transition retargets the existing webview.
///
/// There is exactly ONE spawn command, before and after a transfer. The shell is a launcher
/// and a crash owner — systemd's job — never a supervisor: what a machine runs after its
/// server moves is the parent's own service assignment, resolved from the transferred config
/// and supervisor state (docs/specs/supervisor-machine-presence.md §2). A shell that swapped
/// in a daemon-shaped command of its own would be a second, disagreeing source of topology,
/// and would permanently drop the port and web directories the server role needs if that
/// assignment ever came back.
fn spawn_respawn_monitor<F, R, B, D>(
    child_state: Arc<Mutex<Option<std::process::Child>>>,
    shutting_down: Arc<AtomicBool>,
    successor: Arc<DesktopSuccessorState>,
    local_restart: Option<Arc<LocalRestartPause>>,
    spawn_fn: F,
    retarget_window: R,
    report_blocked_server: B,
    exit_decision: D,
    label: String,
) where
    F: Fn() -> std::io::Result<std::process::Child> + Send + 'static,
    R: Fn(&str) -> Result<(), String> + Send + 'static,
    B: Fn(&str) + Send + 'static,
    D: Fn() -> bootstrap::BackendExitDecision + Send + 'static,
{
    std::thread::spawn(move || {
        log::info!("native backend monitor started; label={label}");
        let mut backoff_ms: u64 = 500;
        let mut retargeted_to: Option<String> = None;
        let mut paused_exit_pid: Option<u32> = None;
        const BACKOFF_CAP_MS: u64 = 5_000;

        loop {
            let observed_pid = child_state
                .lock()
                .ok()
                .and_then(|guard| guard.as_ref().map(std::process::Child::id));
            let Some(exited) = await_child_exit(
                &child_state,
                &shutting_down,
                SUPERVISION_POLL,
                Some(&successor),
                local_restart.as_ref(),
            ) else {
                log::info!("native backend monitor stopped: child slot is empty; label={label}");
                break;
            };
            log::warn!(
                "native backend exit observed; label={label} observed_pid={observed_pid:?} executable={:?} {}",
                observed_pid.and_then(process_executable),
                exit_status_details(exited.as_ref()),
            );

            if shutting_down.load(Ordering::Acquire) {
                log::info!("native backend monitor stopping during shell shutdown; label={label}");
                break;
            }

            let exit_code = exited.as_ref().and_then(std::process::ExitStatus::code);
            log::info!(
                "native backend exit classification; label={label} code={exit_code:?} respawn={} status={}",
                should_respawn_backend(exit_code),
                exit_status_details(exited.as_ref()),
            );
            if !should_respawn_backend(exit_code) {
                log::warn!(
                    "backend exited {DAEMON_BLOCKED_EXIT_CODE} after a terminal server refusal; \
                     leaving it stopped until this machine is paired with a new code"
                );
                let _ = child_state.lock().map(|mut child| child.take());
                break;
            }

            let successor_file = successor.file.lock().ok().and_then(|path| path.clone());
            log::info!(
                "native backend successor marker; label={label} path={successor_file:?} exists={}",
                successor_file.as_ref().is_some_and(|path| path.exists()),
            );
            if let Some((path, pid)) = successor_file
                .as_deref()
                .and_then(|path| take_live_successor_pid(path).map(|pid| (path, pid)))
            {
                // The direct child is the outgoing parent and has already exited. From this
                // point the detached successor is the crash-supervision subject.
                let _ = child_state.lock().map(|mut child| child.take());
                if follow_successor_chain(path, pid, &successor, &shutting_down) {
                    break;
                }
                log::warn!("supervised parent successor exited; restoring the payload parent");
            }

            let decision = if retargeted_to.is_some() {
                bootstrap::BackendExitDecision::Respawn
            } else {
                exit_decision()
            };
            log::info!("native backend exit decision; label={label} decision={decision:?}");
            let intentional_transfer = match decision {
                bootstrap::BackendExitDecision::Respawn => false,
                bootstrap::BackendExitDecision::Retarget {
                    transfer_id,
                    server_url,
                } => {
                    log::info!(
                        "transfer {transfer_id} committed; retargeting shell to {server_url}"
                    );
                    if let Err(error) = retarget_window(&server_url) {
                        log::error!("committed transfer retarget failed: {error}");
                        let _ = child_state.lock().map(|mut child| child.take());
                        break;
                    }
                    retargeted_to = Some(server_url);
                    true
                }
                bootstrap::BackendExitDecision::Hold { reason } => {
                    log::warn!(
                        "backend exited during an unproven role transition; not respawning: {reason}"
                    );
                    let _ = child_state.lock().map(|mut child| child.take());
                    break;
                }
                bootstrap::BackendExitDecision::BlockedServerTransport { reason } => {
                    log::error!(
                        "backend exited for a server blocked by desktop transport policy: {reason}"
                    );
                    report_blocked_server(&reason);
                    let _ = child_state.lock().map(|mut child| child.take());
                    break;
                }
            };

            if !intentional_transfer {
                if let Some(local_restart) = local_restart.as_ref() {
                    if observed_pid.is_some() && observed_pid != paused_exit_pid {
                        local_restart.begin();
                        paused_exit_pid = observed_pid;
                    }
                }
                log::warn!(
                    "backend exited ({exited:?}); \
                     respawning in {backoff_ms}ms {label}"
                );
                std::thread::sleep(std::time::Duration::from_millis(backoff_ms));
                backoff_ms = (backoff_ms * 2).min(BACKOFF_CAP_MS);
            }

            if shutting_down.load(Ordering::Acquire) {
                break;
            }

            log::info!(
                "native backend respawn attempt; label={label} retargeted_to={} backoff_ms={backoff_ms}",
                retargeted_to.as_deref().unwrap_or("<none>"),
            );
            match spawn_fn() {
                Ok(mut new_child) => {
                    let spawned_details = child_details(&new_child);
                    log::info!(
                        "native backend respawn spawn succeeded; label={label} {spawned_details}"
                    );
                    // Shutdown can begin between the check above and this store. By then the
                    // exit handlers have already emptied the slot, so a child parked here now
                    // would outlive the app and keep holding its port. Re-check under the lock
                    // the handlers use, and reap rather than store.
                    let mut guard = child_state.lock().unwrap();
                    if shutting_down.load(Ordering::Acquire) {
                        reap_backend(&mut new_child);
                        break;
                    }
                    *guard = Some(new_child);
                    log::info!("native backend child slot stored; label={label} {spawned_details}");
                    backoff_ms = 500;
                }
                Err(error) => {
                    log::error!("native backend respawn failed; label={label} error={error}")
                }
            }
        }
    });
}

/// Best-effort, log-only read of the spawned backend's `/version` (local all-in-one only).
/// Uses a raw `std::net` HTTP/1.0 GET — no HTTP-client dependency — with short timeouts.
/// Any failure is logged as a warning and never fatal: a single bundled artifact keeps the
/// shell and backend versions matched, so this is diagnostics, not a gate.
fn log_backend_version(port: u16) {
    match bootstrap::local_http_get(port, "/version", std::time::Duration::from_millis(500)) {
        Ok((status, body)) => log::info!("backend /version [{status}]: {}", body.trim()),
        Err(e) => log::warn!("could not read backend /version: {e}"),
    }
}

const NATIVE_DESKTOP_BRIDGE_VERSION: u32 = 1;
#[cfg(target_os = "macos")]
const DESKTOP_PLATFORM: &str = "macos";
#[cfg(target_os = "windows")]
const DESKTOP_PLATFORM: &str = "windows";
#[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
const DESKTOP_PLATFORM: &str = "linux";
#[cfg(target_os = "macos")]
const NATIVE_DECORATIONS: bool = false;
#[cfg(not(target_os = "macos"))]
const NATIVE_DECORATIONS: bool = true;

/// Eval a web-app menu hook if the page has registered it. Missing handlers are
/// a no-op: setup/onboarding has nothing to spawn, and an empty workspace must
/// not close the window.
fn eval_menu_hook(app: &tauri::AppHandle, hook: &str) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.eval(&format!("window.{hook} && window.{hook}();"));
    }
}

/// Tell the page whether the main window is in a native fullscreen Space, where macOS
/// hides the traffic lights and the command bar drops their inset. The page cannot
/// measure this itself: on a notched display a fullscreen window stops below the notch
/// strip, the same height as a zoomed one.
#[cfg(target_os = "macos")]
fn sync_fullscreen_attribute(window: &tauri::WebviewWindow) {
    let full = window.is_fullscreen().unwrap_or(false);
    let _ = window.eval(format!(
        "(() => {{ const d = document.documentElement.dataset; \
         if ({full}) d.podiumFullscreen = 'true'; else delete d.podiumFullscreen; }})();"
    ));
}

/// JS expression for `launchMode` in a LOCAL (all-in-one / server) shell.
///
/// The question this answers is "is the page in front of the user THIS shell's own UI, or a
/// remote server's?" — because a runtime transfer moves the existing window to a remote origin,
/// after which this device is a daemon and the update dialog must say so. Origin alone cannot
/// answer it any more: since POD-2510 the local UI is SERVED, so an all-in-one page is
/// `http://127.0.0.1:<port>` — exactly the http(s) shape that used to mean "remote".
///
/// So the shell emits the served-local origin it actually chose and the page compares against
/// that. `{served_origin_literal}` is that origin as a JS string literal (`null` if this shell
/// has no local server); `{launch_mode_literal}` is the resolved local mode.
///
/// Kept as a template constant rather than an inline `format!` so `tauri-conf.test.ts` can lift
/// it out of this source and EVALUATE it against simulated page locations — the defect it
/// replaces was a JS expression that read correctly and returned the wrong string.
const LOCAL_LAUNCH_MODE_EXPRESSION: &str = "((window.location.protocol === 'tauri:' || window.location.hostname === 'tauri.localhost' || window.location.origin === {served_origin_literal}) ? {launch_mode_literal} : 'daemon')";

fn native_desktop_hook(
    launch_mode: &str,
    machine_id: Option<&str>,
    current_version: &str,
    served_local_origin: Option<&str>,
) -> String {
    // The hosting toggle is exposed only in client mode — the one state where
    // this device is not already running a daemon. The command itself re-checks the mode.
    let enable_hosting = if launch_mode == "client" {
        ",\n            enableHosting: (pairCode) => window.__TAURI_INTERNALS__.invoke('enable_hosting', { pairCode }),\n            clientRegistrationStatus: () => window.__TAURI_INTERNALS__.invoke('client_registration_status'),\n            registerClient: (pairCode, target) => window.__TAURI_INTERNALS__.invoke('register_client', { pairCode, target })"
    } else {
        ""
    };
    // Desktop updates are available in every launch mode. The page may be remote or older
    // than this shell, so these methods are always present and are feature-detected by the page.
    let update_commands = ",\n            claimUpdateOwnership: () => window.__TAURI_INTERNALS__.invoke('claim_update_ownership'),\n            checkUpdate: (channel) => window.__TAURI_INTERNALS__.invoke('check_update', { channel }),\n            installUpdate: (channel, expectedVersion) => window.__TAURI_INTERNALS__.invoke('install_update', { channel, expectedVersion }),\n            setUpdateChannel: (channel, endpoint) => window.__TAURI_INTERNALS__.invoke('set_update_channel', { channel, endpoint }),\n            repairPayload: () => window.__TAURI_INTERNALS__.invoke('repair_payload')";
    let daemon_status =
        ",\n            daemonConnectivity: () => window.__TAURI_INTERNALS__.invoke('daemon_connectivity')";
    // POD-5921: a window on a REMOTE server follows it when its address changes. The identity
    // is the one the shell injected from config.json (`__PODIUM_SERVER_IDENTITY__`, before this
    // hook). Its pin is learned natively; the page cannot replace it.
    let follow_server = if matches!(launch_mode, "daemon" | "supervisor" | "client") {
        ",\n            serverIdentity: window.__PODIUM_SERVER_IDENTITY__ ?? null,\n            moveServer: (origin, transferId, claimToken) => window.__TAURI_INTERNALS__.invoke('move_server', { origin, transferId: transferId ?? null, claimToken: claimToken ?? null })"
    } else {
        ""
    };
    // Hand a URL to the OS browser on purpose. The injected opener shim only rescues
    // CROSS-origin links (bootstrap::opener_shim_script); a page that wants the real browser
    // for one of the server's OWN URLs — "Open in browser" on a file — has no other route,
    // because the webview answers a same-origin `_blank` with an in-app window. Runs on the
    // narrow open-url grant the shim already uses ("external-link-opener" capability).
    let open_external = ",\n            openExternal: (url) => window.__TAURI_INTERNALS__.invoke('plugin:opener|open_url', { url }),\n            beginCloudSignIn: (url, challenge) => window.__TAURI_INTERNALS__.invoke('begin_cloud_sign_in', { url, challenge })";
    // Native appearance sync (macOS vibrancy): the NSVisualEffectView behind the
    // transparent command bar renders with the WINDOW's NSAppearance, which follows
    // the OS — not the page's data-theme/.dark state. The page reports its resolved
    // theme here ('light' | 'dark' | null); null returns the window to following the
    // system. Passing null for mode=system is load-bearing: forcing an appearance
    // also flips the webview's prefers-color-scheme, which would lock system mode
    // to whatever was last forced.
    let set_theme = ",\n            setTheme: (theme) => window.__TAURI_INTERNALS__.invoke('plugin:window|set_theme', { label: 'main', value: theme })";
    // This device's supervisor-owned machine identity, so the web UI can mark the
    // matching row "this machine". serde_json escaping — the value comes from disk.
    let machine_id = machine_id
        .and_then(|id| serde_json::to_string(id).ok())
        .map(|lit| format!(",\n            machineId: {lit}"))
        .unwrap_or_default();
    let staging = env!("PODIUM_HOSTED_STAGE") == "staging";
    let hosted_origins = env!("PODIUM_HOSTED_ORIGINS");
    let launch_mode_literal =
        serde_json::to_string(launch_mode).unwrap_or_else(|_| "\"all-in-one\"".to_string());
    let current_version_literal =
        serde_json::to_string(current_version).unwrap_or_else(|_| "\"unknown\"".to_string());
    let launch_mode_expression = if matches!(launch_mode, "all-in-one" | "server") {
        let served_origin_literal = served_local_origin
            .and_then(|origin| serde_json::to_string(origin).ok())
            .unwrap_or_else(|| "null".to_string());
        LOCAL_LAUNCH_MODE_EXPRESSION
            .replace("{served_origin_literal}", &served_origin_literal)
            .replace("{launch_mode_literal}", &launch_mode_literal)
    } else {
        launch_mode_literal
    };
    format!(
        r#"window.__PODIUM_DESKTOP__ = Object.freeze({{
            platform: "{DESKTOP_PLATFORM}",
            nativeDecorations: {NATIVE_DECORATIONS},
            currentVersion: {current_version_literal},
            staging: {staging},
            hostedOrigins: Object.freeze({hosted_origins}),
            confirmCloudMove: (notice, text) => window.__TAURI_INTERNALS__.invoke('cloud_move', {{ action: 'confirm', notice, text }}),
            finishCloudMove: () => window.__TAURI_INTERNALS__.invoke('cloud_move', {{ action: 'finish' }}),
            readCloudMoveText: () => window.__TAURI_INTERNALS__.invoke('cloud_move', {{ action: 'read' }}),
            clearCloudMoveText: () => window.__TAURI_INTERNALS__.invoke('cloud_move', {{ action: 'clear' }}),
            bridgeVersion: {NATIVE_DESKTOP_BRIDGE_VERSION},
            launchMode: {launch_mode_expression}{machine_id},
            minimize: () => window.__TAURI_INTERNALS__.invoke('plugin:window|minimize', {{ label: 'main' }}),
            toggleMaximize: () => window.__TAURI_INTERNALS__.invoke('plugin:window|toggle_maximize', {{ label: 'main' }}),
            close: () => window.__TAURI_INTERNALS__.invoke('plugin:window|close', {{ label: 'main' }}){update_commands}{daemon_status}{follow_server}{open_external}{set_theme}{enable_hosting}
        }});"#
    )
}

fn runtime_probe_enabled() -> bool {
    cfg!(debug_assertions)
        && matches!(
            std::env::var("PODIUM_DESKTOP_RUNTIME_PROBE").as_deref(),
            Ok("1" | "server-down" | "server-down-disabled")
        )
}

/// Report what a real debug webview rendered to the isolated runtime harness. This is an
/// initialization script rather than a Rust-side URL log because the acceptance boundary is the
/// document body: only JavaScript running inside WebKitGTK can prove the reconnect UI rendered
/// instead of the engine's network-error page.
fn runtime_probe_script() -> String {
    if !runtime_probe_enabled() {
        return String::new();
    }
    let Ok(raw) = std::env::var("PODIUM_DESKTOP_RUNTIME_TRACE_URL") else {
        return String::new();
    };
    let Ok(endpoint) = Url::parse(&raw) else {
        return String::new();
    };
    if endpoint.scheme() != "http" || endpoint.host_str() != Some("127.0.0.1") {
        log::warn!("runtime probe trace URL must be an isolated loopback HTTP endpoint");
        return String::new();
    }
    let literal = serde_json::to_string(endpoint.as_str()).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        r#"(() => {{
          const endpoint = {literal};
          const report = () => {{
            const bridge = window.__PODIUM_DESKTOP__;
            const payload = JSON.stringify({{
              at: Date.now(),
              href: window.location.href,
              launchMode: bridge && bridge.launchMode,
              readyState: document.readyState,
              bodyText: (document.body && document.body.innerText || '').slice(0, 6000)
            }});
            fetch(endpoint, {{ method: 'POST', mode: 'no-cors', body: payload }}).catch(() => {{}});
            if (window.__TAURI_INTERNALS__) {{
              window.__TAURI_INTERNALS__.invoke('runtime_probe_report', {{
                bodyText: (document.body && document.body.innerText || '').slice(0, 6000)
              }}).catch(() => {{}});
            }}
          }};
          window.addEventListener('DOMContentLoaded', report);
          window.addEventListener('load', report);
          setInterval(report, 500);
        }})()"#
    )
}

/// Initialization for the baked document when the external payload cannot start. Keep this
/// entirely in the signed shell: recovery UI must not depend on bytes it is meant to recover.
fn payload_unavailable_injection(error: &str) -> String {
    let error_literal =
        serde_json::to_string(error).unwrap_or_else(|_| "\"payload startup failed\"".to_string());
    format!(
        "window.__PODIUM_PAYLOAD_UNAVAILABLE__ = true;\nwindow.__PODIUM_PAYLOAD_ERROR__ = {error_literal};"
    )
}

/// Initialization for the bundled document when a configured remote server violates the desktop
/// transport policy. The untrusted page never loads, and the signed frame explains the refusal.
fn server_transport_blocked_injection(error: &str) -> String {
    let error_literal = serde_json::to_string(error)
        .unwrap_or_else(|_| "\"the configured server uses an insecure transport\"".to_string());
    format!(
        "window.__PODIUM_SERVER_TRANSPORT_BLOCKED__ = true;\nwindow.__PODIUM_SERVER_TRANSPORT_ERROR__ = {error_literal};"
    )
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DaemonConnectivity {
    state: String,
    server_url: Option<String>,
    authorization_reason: Option<String>,
    blocked_reason: Option<String>,
    updated_at: String,
}

fn parse_daemon_connectivity(text: &str) -> Option<DaemonConnectivity> {
    let status = serde_json::from_str::<DaemonConnectivity>(text).ok()?;
    matches!(
        status.state.as_str(),
        "connected" | "disconnected" | "unauthorized" | "blocked"
    )
    .then_some(status)
}

/// Read the daemon-owned durable status file for the page running inside this
/// shell. The returned fields are already the status CLI's operator-safe set.
#[tauri::command]
fn daemon_connectivity() -> Option<DaemonConnectivity> {
    let dir = bootstrap::state_dir();
    let canonical = dir.join("machine.json");
    if canonical.exists() {
        let machine: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(canonical).ok()?).ok()?;
        if machine["version"] != 1 {
            return None;
        }
        return parse_daemon_connectivity(&machine.get("connectivity")?.to_string());
    }
    let text = std::fs::read_to_string(dir.join("connectivity.json")).ok()?;
    parse_daemon_connectivity(&text)
}

/// These commands are granted only to the configured client window. The current
/// URL is checked again because an earlier remote grant can outlive config changes.
#[tauri::command]
fn client_registration_status(
    window: tauri::WebviewWindow,
) -> Result<bootstrap::ClientRegistrationStatus, String> {
    if window.label() != "main" {
        return Err("registration requires the main window".to_string());
    }
    bootstrap::client_registration_status(window.url().map_err(|e| e.to_string())?.as_str())
}

#[tauri::command]
fn register_client(
    window: tauri::WebviewWindow,
    pair_code: String,
    target: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("registration requires the main window".to_string());
    }
    bootstrap::write_client_registration(
        &pair_code,
        &target,
        window.url().map_err(|e| e.to_string())?.as_str(),
    )
}

/// Debug acceptance seam: page text crosses the real WebKit→Tauri invoke
/// boundary into this run's isolated state. Production calls are a no-op.
#[tauri::command]
fn runtime_probe_report(body_text: String) -> Result<(), String> {
    if !cfg!(debug_assertions)
        || std::env::var("PODIUM_DESKTOP_RUNTIME_PROBE").as_deref() != Ok("1")
    {
        return Ok(());
    }
    let state = bootstrap::state_dir();
    std::fs::create_dir_all(&state).map_err(|error| error.to_string())?;
    let pending = state.join("runtime-window.txt.pending");
    let target = state.join("runtime-window.txt");
    std::fs::write(&pending, body_text).map_err(|error| error.to_string())?;
    std::fs::rename(pending, target).map_err(|error| error.to_string())
}

/// In-app "host sessions on this device": rewrite the local config from client
/// to daemon mode with a hub-minted pairing code. The web UI then triggers a shell restart
/// (__PODIUM_RESTART__) so `resolve_launch` picks up daemon mode and spawns the sidecar,
/// which pairs over its WebSocket handshake. All validation lives in
/// `bootstrap::write_hosting_config` — notably serverUrl is never accepted from the caller.
#[tauri::command]
fn enable_hosting(pair_code: String) -> Result<(), String> {
    bootstrap::write_hosting_config(&pair_code)
}

/// The page names a candidate. Rust proves its pinned installation key before any config,
/// cookie, capability or navigation effect, including when a transfer claim is supplied.
#[tauri::command]
async fn move_server(
    app: AppHandle,
    origin: String,
    transfer_id: Option<String>,
    claim_token: Option<String>,
) -> Result<(), String> {
    bootstrap::move_server(&origin, |moved| {
        // A transfer claim issues the new cookie at its destination. Copy the old cookie
        // only after native verification, when following an address without a claim.
        if claim_token.as_deref().map_or(true, str::is_empty) {
            match retarget_session_cookie(&app, &moved.source, &moved.server_url) {
                Ok(true) => {
                    log::info!("copied the device sign-in cookie to the followed server origin")
                }
                Ok(false) => log::info!("no device sign-in cookie to carry to the followed server"),
                Err(error) => {
                    log::warn!("could not carry the session to the followed server: {error}")
                }
            }
        }
        grant_transfer_remote_capabilities(&app, &moved.server_url)?;
        let destination = bootstrap::move_target_url(&moved.origin, claim_token.as_deref());
        app.get_webview_window("main")
            .ok_or_else(|| "main window is unavailable".to_string())?
            .navigate(destination)
            .map_err(|error| format!("cannot navigate to the followed server: {error}"))?;
        log::info!(
            "window followed its server to {} ({})",
            moved.origin.origin().ascii_serialization(),
            transfer_id
                .as_deref()
                .map(|_| "transfer")
                .unwrap_or("connect")
        );
        Ok(())
    })
    .await
}

/// POD-5921: does the configured remote server answer at all? One `/health` GET with a short
/// timeout and no redirects, before the window is pointed at it. A dead quick tunnel is NOT a
/// navigation error — Cloudflare answers for the dead name with its own page — so asking is the
/// only reliable way to know.
fn remote_server_answers(server_url: &str) -> bool {
    let Ok(base) = bootstrap::validated_webview_http_url(server_url) else {
        return false;
    };
    let Ok(health) = base.join("/health") else {
        return false;
    };
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    tauri::async_runtime::block_on(async move {
        let Ok(client) = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(5))
            .redirect(reqwest::redirect::Policy::none())
            .build()
        else {
            return false;
        };
        matches!(client.get(health).send().await, Ok(response) if response.status().is_success() || response.status() == reqwest::StatusCode::GONE)
    })
}

/// URLPattern for the origin the remote-mode window actually LOADS. The window is
/// pointed at the ws(s) relay URL mapped to http(s) (see `remote_window_target`), so
/// the capability pattern must be derived from that mapped URL — a raw `wss://…`
/// origin would never match the page's `https://…` origin and the grant would be dead.
///
/// It therefore takes the LOADED origin, not "the server URL": under split hosting those
/// differ (`bootstrap::remote_window_origin_url`), and it is the loaded one the page's
/// `window.__TAURI__` calls come from. The transport policy is applied here too — a grant is
/// the native bridge, and it is never handed to an origin the window was refused permission
/// to load — and the ws(s) → http(s) mapping inside it keeps every self-hosted install, which
/// passes a ws(s) server URL, on today's behaviour; an https app host passes through unchanged.
fn remote_capability_pattern(window_origin: &str) -> Result<String, String> {
    let url = bootstrap::validated_webview_http_url(window_origin)?;
    Ok(format!("{}/*", url.origin().ascii_serialization()))
}

fn reap_tracked_successor(app: &AppHandle) {
    let Some(state) = app.try_state::<Arc<DesktopSuccessorState>>() else {
        return;
    };
    let pid = state.pid.swap(0, Ordering::AcqRel);
    if pid == 0 {
        return;
    }
    let path = state.file.lock().ok().and_then(|path| path.clone());
    match path {
        Some(path) => reap_successor_pid(pid, &path),
        None => log::warn!("cannot reap successor pid {pid}: bridge path is unavailable"),
    }
}

#[tauri::command]
fn repair_payload(
    app: AppHandle,
    repair: tauri::State<'_, Arc<PayloadRepairState>>,
    child_state: tauri::State<'_, Arc<Mutex<Option<std::process::Child>>>>,
    successor: tauri::State<'_, Arc<DesktopSuccessorState>>,
) -> Result<(), String> {
    repair
        .busy
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .map_err(|_| "payload repair is already running".to_string())?;

    let result = (|| {
        let paths = repair
            .paths
            .lock()
            .map_err(|_| "payload repair state is unavailable".to_string())?
            .clone()
            .ok_or_else(|| "this desktop mode has no local payload".to_string())?;
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|error| error.to_string())?
            .as_nanos();
        let parent = paths
            .install
            .parent()
            .ok_or_else(|| "payload install has no parent directory".to_string())?;
        let staged = parent.join(format!(".payload-repair-staged-{nonce}"));
        let backup = parent.join(format!(".payload-repair-backup-{nonce}"));

        bootstrap::seed_payload_if_absent(&paths.seed, &staged)
            .map_err(|error| format!("cannot stage signed recovery payload: {error}"))?;

        // Stage first, then cross the process boundary and filesystem boundary together.
        // Holding the child slot through the rename prevents the monitor from observing
        // the exit and respawning from the old path in the middle of the transaction.
        let mut child_guard = child_state
            .lock()
            .map_err(|_| "payload process state is unavailable".to_string())?;
        if let Some(child) = child_guard.as_mut() {
            let _ = child.kill();
        }
        let successor_pid = successor.pid.swap(0, Ordering::AcqRel);
        if successor_pid != 0 {
            let successor_file = successor
                .file
                .lock()
                .ok()
                .and_then(|path| path.clone())
                .ok_or_else(|| "successor bridge path is unavailable".to_string())?;
            reap_successor_pid(successor_pid, &successor_file);
        }

        let had_install = paths.install.exists();
        if had_install {
            std::fs::rename(&paths.install, &backup)
                .map_err(|error| format!("cannot preserve current payload: {error}"))?;
        }
        if let Err(error) = std::fs::rename(&staged, &paths.install) {
            if had_install {
                let _ = std::fs::rename(&backup, &paths.install);
            }
            return Err(format!("cannot install recovery payload: {error}"));
        }
        drop(child_guard);
        log::info!(
            "restored signed seed payload at {:?}; prior payload retained at {:?}",
            paths.install,
            had_install.then_some(backup)
        );
        Ok(())
    })();

    repair.busy.store(false, Ordering::Release);
    if result.is_ok() {
        // An initial spawn failure has no live supervisor to restart the restored payload.
        // Restart the signed frame so setup retries from the newly installed bytes. This
        // command runs on the main thread, where `restart()` would spawn directly and skip
        // the event loop's relaunch; `request_restart()` goes through it.
        app.request_restart();
    }
    result
}

fn grant_transfer_remote_capabilities(app: &AppHandle, server_url: &str) -> Result<(), String> {
    let pattern = remote_capability_pattern(server_url)?;
    // Granting again for each origin a window follows its server to (POD-5921) is fine: the
    // runtime authority merges capabilities, it does not reject a repeated identifier.
    let window = native_window_capability("transfer-window-controls", Some(pattern.clone()));
    let opener = tauri::ipc::CapabilityBuilder::new("transfer-external-link-opener")
        .window("main")
        .remote(pattern.clone())
        .permission("opener:allow-open-url")
        .permission("opener:allow-default-urls");
    let sqlite = tauri::ipc::CapabilityBuilder::new("transfer-replica-sqlite")
        .window("main")
        .remote(pattern.clone())
        .permission("sql:allow-load")
        .permission("sql:allow-select")
        .permission("sql:allow-execute")
        .permission("sql:allow-close");
    let updates = tauri::ipc::CapabilityBuilder::new("transfer-update-bridge")
        .window("main")
        .remote(pattern)
        .permission("allow-claim-update-ownership")
        .permission("allow-check-update")
        .permission("allow-install-update")
        .permission("allow-set-update-channel")
        .permission("allow-repair-payload")
        // Same reason as the startup grant below: without listen/unlisten the
        // transferred origin can invoke the install but never hear it report.
        .permission("core:event:allow-listen")
        .permission("core:event:allow-unlisten");
    for capability in [window, opener, sqlite, updates] {
        app.add_capability(capability)
            .map_err(|error| format!("cannot grant transferred origin capability: {error}"))?;
    }
    Ok(())
}

#[tauri::command]
fn choose_server(app: AppHandle, cloud: bool) -> Result<(), String> {
    bootstrap::choose_server(cloud)?;
    app.request_restart();
    Ok(())
}

fn main() {
    #[cfg(target_os = "linux")]
    linux_backend::configure();

    // Record panics before plugin registration or window setup, including failures
    // that leave the shell unable to open. build.rs stamps the merged Tauri config's
    // app version, so logs and panics have app.package_info()'s version before the
    // app exists.
    logging::init();
    let native_open_queue = Arc::new(NativeOpenQueue::default());
    let mut builder = tauri::Builder::default();
    // FIX 1: single-instance guard — if a 2nd instance is launched, focus the existing
    // window and exit the duplicate. Registered FIRST so it fires before any setup work.
    // Escape hatch: PODIUM_ALLOW_MULTI=1 skips the guard so a second app (e.g. a demo
    // instance pointed at a different server via PODIUM_STATE_DIR) can run alongside the
    // primary — the guard keys on the bundle identifier, so without this two copies of the
    // same build can never coexist.
    if std::env::var("PODIUM_ALLOW_MULTI").as_deref() != Ok("1") {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }
        }));
    }
    // Keep this immediately after single-instance. Its `deep-link` feature
    // turns a Linux/Windows second process argv into the same open-url event
    // macOS sends to the running process.
    builder = builder.plugin(tauri_plugin_deep_link::init());
    let app = builder
        // Auto-updater stack: updater (check/download/install signed artifacts),
        // dialog (the prompt-then-restart confirmation), process (app.restart()).
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        // Opener: hands external URLs (agent login links from the terminal) to the OS
        // browser. The webview itself silently drops window.open/_blank navigations, so
        // an injected shim routes them here (see bootstrap::opener_shim_script).
        .plugin(tauri_plugin_opener::init())
        // SQL (sqlite): backs the web client's replica persistence (POD-789) —
        // TanStack DB's Tauri adapter opens sqlite:podium-replica.sqlite in the
        // app config dir. Granted to the main window (incl. remote-loaded
        // client/daemon modes) via the replica-sqlite capability below.
        .plugin(tauri_plugin_sql::Builder::default().build())
        .invoke_handler(tauri::generate_handler![
            choose_server,
            enable_hosting,
            client_registration_status,
            register_client,
            handoff::begin_cloud_sign_in,
            daemon_connectivity,
            runtime_probe_report,
            claim_update_ownership,
            check_update,
            install_update,
            set_update_channel,
            repair_payload,
            bootstrap::cloud_move::cloud_move,
            move_server
        ])
        .setup(move |app| {
            app.manage(native_open_queue.clone());
            #[cfg(target_os = "linux")]
            if let Err(error) = app.deep_link().register_all() {
                // Installed desktop entries still carry the static scheme.
                // Runtime registration is the AppImage/dev fallback and must
                // not make an otherwise usable shell fail to start.
                log::warn!("could not register desktop deep links at runtime: {error}");
            }
            if let Some(urls) = app.deep_link().get_current()? {
                for url in urls {
                    deliver_or_queue_native_open(app.handle(), &native_open_queue, &url);
                }
            }
            let deep_link_app = app.handle().clone();
            let warm_open_queue = native_open_queue.clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    deliver_or_queue_native_open(&deep_link_app, &warm_open_queue, &url);
                }
            });

            // TEST AID: record the running app version so the e2e can deterministically
            // distinguish 0.1.0 from 0.1.1 across a self-replace+restart. Only writes when
            // PODIUM_STATE_DIR is set (the e2e sets it to a scratch dir); a no-op otherwise.
            if let Ok(state_dir) = std::env::var("PODIUM_STATE_DIR") {
                let version = app.package_info().version.to_string();
                let path = std::path::Path::new(&state_dir).join("running-version");
                let _ = std::fs::create_dir_all(&state_dir);
                if let Err(e) = std::fs::write(&path, &version) {
                    log::warn!("could not write running-version: {e}");
                } else {
                    log::info!("running version {version} (wrote {path:?})");
                }
            }

            // The bundled chooser needs only a local command. Return before
            // channel seeding (which creates config.json) or any payload spawn.
            if bootstrap::needs_server_choice() {
                app.add_capability(
                    tauri::ipc::CapabilityBuilder::new("first-run-choice")
                        .window("main")
                        .permission("allow-choose-server"),
                )?;
                WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
                    .title("Podium ADE")
                    .inner_size(900.0, 660.0)
                    .min_inner_size(480.0, 480.0)
                    .initialization_script(
                        "window.__PODIUM_CHOOSE_SERVER__ = (cloud) => window.__TAURI_INTERNALS__.invoke('choose_server', { cloud });",
                    )
                    .build()?;
                return Ok(());
            }
            let cfg = bootstrap::read_config();
            let start_cloud_sign_in = bootstrap::take_cloud_sign_in(&cfg)?;
            bootstrap::initialize_update_channel(
                cfg.update_channel,
                bootstrap::build_update_channel(),
            )
            .map_err(|error| {
                log::error!("could not initialize desktop update channel: {error}");
                error
            })?;
            let pending_source = bootstrap::cloud_move::pending_desktop_source();
            let action = bootstrap::resolve_launch(
                cfg.mode.as_deref(),
                pending_source.as_deref().or(cfg.server_url.as_deref()),
                if pending_source.is_some() { None } else { cfg.ui_url.as_deref() },
            );
            log::info!("launch action: {action:?}");
            // Reject an insecure configured server before starting a daemon, loading its page, or
            // deriving any remote native capability from it. Local shell modes have no remote
            // server at this point; their loopback served origin is validated below like any other
            // capability target.
            // `ui_url` is deliberately NOT a gate here: an app host the policy refuses is
            // IGNORED by `remote_window_target`, which falls back to the validated server URL.
            // Only the server URL can stop the launch.
            let server_transport_error = match &action {
                bootstrap::LaunchAction::LocalDaemon { server_url, .. }
                | bootstrap::LaunchAction::LocalSupervisor { server_url, .. } => {
                    bootstrap::validate_server_transport(server_url).err()
                }
                bootstrap::LaunchAction::LocalAllInOne
                | bootstrap::LaunchAction::LocalServerOnly => None,
            };
            if let Some(error) = server_transport_error.as_deref() {
                log::error!("configured server rejected by desktop transport policy: {error}");
            }
            // Resolved-mode tag exposed to the web UI (bridge.launchMode) and used to gate the
            // hosting toggle.
            let launch_mode_tag = bootstrap::page_launch_mode(&action);

            // FIX 2: shared shutting-down flag — set true in exit handlers so the supervision
            // monitor thread does not attempt to respawn the child during a deliberate quit.
            // (Always managed so the exit handlers have it, even when nothing was spawned.)
            let shutting_down = Arc::new(AtomicBool::new(false));
            app.manage(shutting_down.clone());

            let update_ownership = updater::UpdateOwnership::default();
            app.manage(update_ownership.clone());
            app.manage(updater::PendingUpdate::default());
            updater::start_supervisor_recovery(app.handle().clone(), shutting_down.clone());

            // Child slot is always managed so the window-event / exit handlers can reap whatever
            // (if anything) we spawned.
            let child_state: Arc<Mutex<Option<std::process::Child>>> = Arc::new(Mutex::new(None));
            app.manage(child_state.clone());
            let shutdown_file = supervisor_shutdown_file();
            // A normal previous quit leaves its marker behind after the backend has drained.
            // This process owns a PID-specific marker, so clearing it cannot affect another shell.
            let _ = std::fs::remove_file(&shutdown_file);
            let successor = Arc::new(DesktopSuccessorState::default());
            app.manage(successor.clone());
            let local_restart = Arc::new(LocalRestartPause::default());
            let payload_repair = Arc::new(PayloadRepairState::default());
            app.manage(payload_repair.clone());

            // Injection for remote modes (set below). Local modes decide injection after the
            // sidecar readiness probe — served-local vs baked fallback differ.
            let mut window_injection = String::new();
            // Whether to block on a local /health before opening the window (only local server).
            let wait_local_port: Option<u16>;
            // What the window LOADS. Local modes prefer the sidecar's http origin (UI matches
            // the server); baked `frontendDist` is only the offline / boot-race fallback.
            // Remote modes load the relay's own URL so the page is same-origin with it —
            // WKWebView's WebSocket from a tauri:// page to a remote TLS relay fails (1006).
            // Placeholder until the readiness probe (local) or remote_window_target (remote).
            let mut webview_url = WebviewUrl::default();
            // Origin that needs CapabilityBuilder::remote grants — THE ORIGIN THE WINDOW
            // ACTUALLY LOADS, which is the only thing a grant can match. Local served-local
            // uses the stable loopback URL; remote modes use the server URL, or the app host
            // when the server advertised one (PDM-34, `bootstrap::remote_window_origin_url`).
            // None until a branch sets it: a server the transport policy refused loads no
            // window, and so is granted nothing.
            let mut remote_window_origin: Option<String> = None;

            // POD-5921: a remote window knows its installation (config.json) and, at cold start,
            // checks its server answers before pointing the window at it.
            let follow_identity = cfg.server_identity.clone();
            let remote_server_for_window = match &action {
                bootstrap::LaunchAction::LocalDaemon { server_url, .. }
                | bootstrap::LaunchAction::LocalSupervisor { server_url, .. } => Some(server_url.clone()),
                bootstrap::LaunchAction::LocalAllInOne
                | bootstrap::LaunchAction::LocalServerOnly => None,
            };
            let initial_action = action.clone();

            // Every mode seeds the complete external payload before the parent starts — a
            // client too, since its supervisor runs from it (POD-3431). Cold-start bundle
            // delivery has lower priority than existing installation/update owners.
            let mut payload_start_error: Option<String> = None;
            let payload_install = {
                let seed = app
                    .path()
                    .resolve("resources/payload", BaseDirectory::Resource)?;
                let app_data = app.path().app_data_dir()?;
                let install = bootstrap::payload_home(&app_data);
                *payload_repair.paths.lock().unwrap() = Some(PayloadRepairPaths {
                    seed: seed.clone(),
                    install: install.clone(),
                });
                // Bundle authority comes from the immutable build stamp inside prepare;
                // the selected profile remains an independent constraint, not that source.
                let install = match payload_startup::prepare(&seed, &install, &app_data) {
                    Ok(usage) => {
                        let canonical = usage.install.clone();
                        // Keep shared installation usage across initial spawn, every child
                        // crash, and parent self-handover. Only a new cold shell may retry.
                        app.manage(Mutex::new(usage));
                        canonical
                    }
                    Err(error) => {
                        let reason = format!("payload startup failed: {error}");
                        log::error!("{reason}");
                        payload_start_error = Some(reason);
                        install
                    }
                };
                Some(install)
            };

            match action {
                bootstrap::LaunchAction::LocalAllInOne
                | bootstrap::LaunchAction::LocalServerOnly => {
                    // Shared local path: stable port (SW/cookie/IDB origin), spawn the sidecar,
                    // load the UI from that server when reachable.
                    // `--takeover`: the desktop SUPERVISES the thin parent — an orphan left by a
                    // force-killed desktop must be reclaimed, so it opts into the CLI's
                    // otherwise-refused displacement of a live same-role instance (#18).
                    let sidecar_args: Vec<String> =
                        vec!["parent".to_string(), "--takeover".to_string()];
                    let port = bootstrap::resolve_local_port(&cfg);

                    let install = payload_install
                        .as_ref()
                        .expect("a local host has an external payload");
                    let web_dir = install.join("web");
                    let mobile_web_dir = install.join("mobile");
                    if payload_start_error.is_none() {
                        match bootstrap::ensure_executable(&bootstrap::payload_entrypoint(install)) {
                            Err(error) => {
                                let reason = format!("payload is not executable: {error}");
                                log::error!("{reason}");
                                payload_start_error = Some(reason);
                            }
                            Ok(runnable) => {
                                let successor_file = install.join(".desktop-successor-pid");
                                // A marker is meaningful only when written by the parent started
                                // below. Discard a stale crash-era marker before the first child.
                                let _ = std::fs::remove_file(&successor_file);
                                *successor.file.lock().unwrap() = Some(successor_file);
                                log::info!(
                                    "spawning {runnable:?} {sidecar_args:?} on port {port}"
                                );
                                match local_host_sidecar_command(
                                    &runnable,
                                    &sidecar_args,
                                    port,
                                    &web_dir,
                                    &mobile_web_dir,
                                    &shutdown_file,
                                )
                                .spawn()
                                {
                                    Err(error) => {
                                        let reason = format!("payload spawn failed: {error}");
                                        log::error!("{reason}");
                                        payload_start_error = Some(reason);
                                    }
                                    Ok(child) => {
                                        log::info!("native backend initial host spawn succeeded; {}", child_details(&child));
                                        *child_state.lock().unwrap() = Some(child);

                                        // Supervise only a child that actually started. A failed
                                        // first spawn is recovered by the baked repair window.
                                        let runnable2 = runnable.clone();
                                        let web_dir2 = web_dir.clone();
                                        let mobile_web_dir2 = mobile_web_dir.clone();
                                        let sidecar_args2 = sidecar_args.clone();
                                        let shutdown_file2 = shutdown_file.clone();
                                        let transition_action = initial_action.clone();
                                        let monitor_app = app.handle().clone();
                                        let blocked_dialog_app = app.handle().clone();
                                        let source_cookie_url = Url::parse(
                                            &bootstrap::local_served_http_url(port),
                                        )
                                        .expect("loopback desktop URL is valid");
                                        spawn_respawn_monitor(
                                            child_state.clone(),
                                            shutting_down.clone(),
                                            successor.clone(),
                                            Some(local_restart.clone()),
                                            move || {
                                                local_host_sidecar_command(
                                                    &runnable2,
                                                    &sidecar_args2,
                                                    port,
                                                    &web_dir2,
                                                    &mobile_web_dir2,
                                                    &shutdown_file2,
                                                )
                                                .spawn()
                                            },
                                            move |server_url| {
                                                retarget_existing_window(
                                                    &monitor_app,
                                                    &source_cookie_url,
                                                    server_url,
                                                )
                                            },
                                            move |reason| {
                                                blocked_dialog_app
                                                    .dialog()
                                                    .message(reason.to_string())
                                                    .title("Server connection blocked")
                                                    .blocking_show();
                                            },
                                            move || {
                                                bootstrap::backend_exit_decision(
                                                    &transition_action,
                                                )
                                            },
                                            format!("on port {port}; executable={}", runnable.display()),
                                        );
                                    }
                                }
                            }
                        }
                    }

                    // Grant IPC to the served-local origin even before the readiness probe:
                    // when the sidecar is up we load it; grants for an unused origin are
                    // harmless if we fall back to baked.
                    wait_local_port = Some(port);
                    remote_window_origin = Some(bootstrap::local_served_http_url(port));
                }

                bootstrap::LaunchAction::LocalDaemon { server_url, ui_url }
                | bootstrap::LaunchAction::LocalSupervisor { server_url, ui_url } => {
                    // Spawn the local `podium`; it reads config → daemon mode → connects to the
                    // remote server. There is NO local server, so do not force PODIUM_PORT and do
                    // not wait for a local /health — the web client connects to the remote.
                    let install = payload_install
                        .as_ref()
                        .expect("a daemon host has an external payload");
                    if server_transport_error.is_none() && payload_start_error.is_none() {
                        match bootstrap::ensure_executable(&bootstrap::payload_entrypoint(install)) {
                            Err(error) => {
                                let reason = format!("payload is not executable: {error}");
                                log::error!("{reason}");
                                payload_start_error = Some(reason);
                            }
                            Ok(runnable) => {
                                log::info!("spawning machine parent {runnable:?} → {server_url}");
                                match remote_parent_command(&runnable, &shutdown_file).spawn()
                                {
                                    Err(error) => {
                                        let reason =
                                            format!("daemon payload spawn failed: {error}");
                                        log::error!("{reason}");
                                        payload_start_error = Some(reason);
                                    }
                                    Ok(child) => {
                                        log::info!("native backend initial daemon spawn succeeded; {}", child_details(&child));
                                        *child_state.lock().unwrap() = Some(child);
                                        let runnable2 = runnable.clone();
                                        let shutdown_file2 = shutdown_file.clone();
                                        let blocked_dialog_app = app.handle().clone();
                                        spawn_respawn_monitor(
                                            child_state.clone(),
                                            shutting_down.clone(),
                                            successor.clone(),
                                            None,
                                            move || {
                                                remote_parent_command(&runnable2, &shutdown_file2)
                                                    .spawn()
                                            },
                                            // This shell never served the UI itself, so it has no
                                            // local origin to carry a session across; it also
                                            // never classifies an exit as a transfer.
                                            |_| Err("source cookie origin is unavailable".to_string()),
                                            move |reason| {
                                                blocked_dialog_app
                                                    .dialog()
                                                    .message(reason.to_string())
                                                    .title("Server connection blocked")
                                                    .blocking_show();
                                            },
                                            || bootstrap::BackendExitDecision::Respawn,
                                            format!("(daemon); executable={}", runnable.display()),
                                        );
                                    }
                                }
                            }
                        }
                    }

                    if server_transport_error.is_none() {
                        remote_window_origin = Some(bootstrap::remote_window_origin_url(
                            &server_url,
                            ui_url.as_deref(),
                        ));
                        (webview_url, window_injection) =
                            bootstrap::remote_window_target(&server_url, ui_url.as_deref())
                                .expect("the validated remote server URL remains valid");
                        if start_cloud_sign_in {
                            if let WebviewUrl::External(target) = &mut webview_url {
                                target.set_fragment(Some("podium-cloud-sign-in"));
                            }
                        }
                    }
                    wait_local_port = None;
                }
            }

            // One canonical list backs both startup and post-transfer remote grants so the
            // custom titlebar cannot lose drag/maximize permissions during retarget.
            let mut window_capability =
                native_window_capability("native-window-controls", None);
            // External-link opener for the injected shim (see bootstrap::opener_shim_script).
            // Runtime-granted next to the window-controls capability so remote-mode windows
            // (which load the relay origin directly) get it too.
            let mut opener_capability = tauri::ipc::CapabilityBuilder::new("external-link-opener")
                .window("main")
                .permission("opener:allow-open-url")
                .permission("opener:allow-default-urls");
            // The enable_hosting command is granted ONLY to a client-mode window
            // (the sole state where the toggle exists), scoped to the configured hub origin.
            let mut hosting_capability = (launch_mode_tag == "client").then(|| {
                tauri::ipc::CapabilityBuilder::new("enable-hosting")
                    .window("main")
                    .permission("allow-enable-hosting")
                    .permission("allow-client-registration-status")
                    .permission("allow-register-client")
            });
            // Replica SQLite persistence (POD-789): the web client's TanStack DB
            // persistence adapter drives the SQL plugin. Client/daemon modes load
            // the app FROM THE HUB, so the grant must extend to that remote origin
            // (same precedent as the window-controls/opener/hosting grants; the hub
            // already serves all app JS and is fully trusted).
            let mut sqlite_capability = tauri::ipc::CapabilityBuilder::new("replica-sqlite")
                .window("main")
                .permission("sql:allow-load")
                .permission("sql:allow-select")
                .permission("sql:allow-execute")
                .permission("sql:allow-close");
            // Update bridge (POD-1670): the in-app dialog drives check/install through
            // these commands. REMOTE MODE IS THE CASE THAT MATTERS — the shell loads the
            // remote server's own web bundle, so the page invoking them lives on that
            // origin and the grant must extend there, exactly as the window-controls,
            // opener, hosting and sqlite grants do. Granted only in the static
            // capability, a remote-mode shell could never update itself, which is the
            // scenario this bridge exists for.
            // LISTENING IS PART OF THE BRIDGE, not a separate nicety (POD-2150).
            // `install_update` reports its progress by emitting
            // `podium://update-progress`, and a page that may invoke the install
            // but may not subscribe to the event gets a spinner that never moves
            // — the exact silence the progress events were added to end. The
            // static `default.json` grants exactly listen and unlisten but no
            // remote block, so it covers the local origin only. Remote mode,
            // where the page is served by the remote server, needs those exact
            // permissions named here alongside the commands they belong to.
            let mut update_capability = tauri::ipc::CapabilityBuilder::new("update-bridge")
                .window("main")
                .permission("allow-claim-update-ownership")
                .permission("allow-check-update")
                .permission("allow-install-update")
                .permission("allow-repair-payload")
                .permission("core:event:allow-listen")
                .permission("core:event:allow-unlisten");
            if let Some(window_origin) = remote_window_origin {
                match remote_capability_pattern(&window_origin) {
                    Ok(pattern) => {
                        window_capability = window_capability.remote(pattern.clone());
                        opener_capability = opener_capability.remote(pattern.clone());
                        sqlite_capability = sqlite_capability.remote(pattern.clone());
                        update_capability = update_capability.remote(pattern.clone());
                        hosting_capability = hosting_capability.map(|c| c.remote(pattern));
                    }
                    Err(error) => log::warn!(
                        "no remote window capability for invalid URL {window_origin:?}: {error}"
                    ),
                }
            }
            app.add_capability(window_capability)?;
            app.add_capability(opener_capability)?;
            app.add_capability(sqlite_capability)?;
            app.add_capability(update_capability)?;
            if let Some(capability) = hosting_capability {
                app.add_capability(capability)?;
            }

            // macOS app menu: replaces Tauri's implicit default, whose File > Close
            // Window owns Cmd+W — the accelerator never reaches the webview, so a JS
            // keydown handler alone cannot repurpose it. Here Cmd+W is a custom
            // "Close Tab" item routed to the web app (see on_menu_event below). The
            // main window is not closable from this menu: Cmd+Q (Quit) is the only
            // keyboard exit. The Edit submenu must be rebuilt too: WKWebView
            // clipboard chords (Cmd+C/V/X/A) only work as menu accelerators.
            #[cfg(target_os = "macos")]
            {
                let about =
                    MenuItemBuilder::with_id("about-podium", "About Podium ADE").build(app)?;
                let check_updates =
                    MenuItemBuilder::with_id("check-updates", "Check for Updates…").build(app)?;
                // Cmd+, is where macOS keeps app preferences, and like Cmd+N/W below
                // the chord only exists if a menu item claims it — the webview never
                // sees it otherwise. It opens the web app's Settings sheet (an
                // overlay over the held shell, not a second window), so the ellipsis
                // is honest and matches the rest of this menu's grammar.
                let settings = MenuItemBuilder::with_id("open-settings", "Settings…")
                    .accelerator("CmdOrCtrl+,")
                    .build(app)?;
                // Hide/Quit carry the app name explicitly. Left to their defaults, the
                // predefined items title themselves from NSRunningApplication's
                // localizedName, which reads CFBundleDisplayName/CFBundleName — and
                // `tauri dev` runs the bare cargo binary with no .app bundle, so the
                // menu would say "Quit Podium" (the bin target name) even after the
                // bundle was renamed. The packaged bundle gets the product name from
                // tauri.conf.json's `bundle.macOS.bundleName` + the merged Info.plist;
                // explicit text is what makes dev show the same menu the bundle ships.
                // (This menu is hardcoded English throughout, so no localization is
                // lost.)
                let podium_menu = SubmenuBuilder::new(app, "Podium ADE")
                    .item(&about)
                    .item(&check_updates)
                    .separator()
                    .item(&settings)
                    .separator()
                    .services()
                    .separator()
                    .hide_with_text("Hide Podium ADE")
                    .hide_others()
                    .show_all()
                    .separator()
                    .quit_with_text("Quit Podium ADE")
                    .build()?;
                // Cmd+N, same reasoning as Cmd+W below: an unclaimed accelerator
                // never reaches the webview, so the only way the web app can own
                // the chord is to be handed it from here. It starts the sidebar's
                // default agent (see on_menu_event), and being a real menu item
                // is also how the shortcut becomes discoverable at all.
                let new_agent = MenuItemBuilder::with_id("new-agent", "New Agent")
                    .accelerator("CmdOrCtrl+N")
                    .build(app)?;
                let add_project = MenuItemBuilder::with_id("add-project", "Add Project…").build(app)?;
                let close_tab = MenuItemBuilder::with_id("close-tab", "Close Tab")
                    .accelerator("CmdOrCtrl+W")
                    .build(app)?;
                let file_menu = SubmenuBuilder::new(app, "File")
                    .item(&new_agent)
                    .item(&add_project)
                    .separator()
                    .item(&close_tab)
                    .build()?;
                let edit_menu = SubmenuBuilder::new(app, "Edit")
                    .undo()
                    .redo()
                    .separator()
                    .cut()
                    .copy()
                    .paste()
                    .select_all()
                    .build()?;
                // Cmd+B opens and closes the flight deck; the right dock takes
                // Option+Cmd+B, VS Code's chord for its secondary sidebar.
                let toggle_flight =
                    MenuItemBuilder::with_id("toggle-flight-deck", "Toggle Flight Deck")
                        .accelerator("CmdOrCtrl+B")
                        .build(app)?;
                let toggle_right =
                    MenuItemBuilder::with_id("toggle-right-sidebar", "Toggle Right Sidebar")
                        .accelerator("Alt+CmdOrCtrl+B")
                        .build(app)?;
                // Session-input commands use one mnemonic pair. Like Cmd+W/N above,
                // these must be real menu accelerators: WKWebView never receives a
                // chord claimed by the macOS application menu.
                let focus_session_prompt =
                    MenuItemBuilder::with_id("focus-session-prompt", "Focus Session Prompt")
                        .accelerator("CmdOrCtrl+L")
                        .build(app)?;
                let toggle_session_view =
                    MenuItemBuilder::with_id("toggle-session-view", "Toggle Chat / Native View")
                        .accelerator("Shift+CmdOrCtrl+L")
                        .build(app)?;
                let view_menu = SubmenuBuilder::new(app, "View")
                    .item(&focus_session_prompt)
                    .item(&toggle_session_view)
                    .separator()
                    .item(&toggle_flight)
                    .item(&toggle_right)
                    .build()?;
                let window_menu = SubmenuBuilder::new(app, "Window")
                    .minimize()
                    .maximize()
                    .separator()
                    .fullscreen()
                    .build()?;
                let menu = MenuBuilder::new(app)
                    .items(&[&podium_menu, &file_menu, &edit_menu, &view_menu, &window_menu])
                    .build()?;
                app.set_menu(menu)?;
            }

            // Windows and Linux reserve Ctrl+W and several other application chords before the
            // webview sees them. Bind the same web-owned actions through a native menu so the OS
            // handles accelerators once and Close Tab can never fall through to window close.
            #[cfg(not(target_os = "macos"))]
            {
                let new_agent = MenuItemBuilder::with_id("new-agent", "New Agent")
                    .accelerator("CmdOrCtrl+N")
                    .build(app)?;
                let add_project =
                    MenuItemBuilder::with_id("add-project", "Add Project…").build(app)?;
                let close_tab = MenuItemBuilder::with_id("close-tab", "Close Tab")
                    .accelerator("CmdOrCtrl+W")
                    .build(app)?;
                let quit = MenuItemBuilder::with_id("quit-app", "Quit Podium ADE")
                    .accelerator("CmdOrCtrl+Q")
                    .build(app)?;
                let file_menu = SubmenuBuilder::new(app, "File")
                    .item(&new_agent)
                    .item(&add_project)
                    .separator()
                    .item(&close_tab)
                    .separator()
                    .item(&quit)
                    .build()?;
                let undo = MenuItemBuilder::with_id("edit-undo", "Undo")
                    .accelerator("CmdOrCtrl+Z")
                    .build(app)?;
                let redo = MenuItemBuilder::with_id("edit-redo", "Redo")
                    .accelerator("Shift+CmdOrCtrl+Z")
                    .build(app)?;
                let edit_menu = SubmenuBuilder::new(app, "Edit")
                    .item(&undo)
                    .item(&redo)
                    .separator()
                    .cut()
                    .copy()
                    .paste()
                    .select_all()
                    .build()?;
                let settings = MenuItemBuilder::with_id("open-settings", "Settings…")
                    .accelerator("CmdOrCtrl+,")
                    .build(app)?;
                let focus_session_prompt =
                    MenuItemBuilder::with_id("focus-session-prompt", "Focus Session Prompt")
                        .accelerator("CmdOrCtrl+L")
                        .build(app)?;
                let toggle_session_view =
                    MenuItemBuilder::with_id("toggle-session-view", "Toggle Chat / Native View")
                        .accelerator("Shift+CmdOrCtrl+L")
                        .build(app)?;
                let toggle_flight =
                    MenuItemBuilder::with_id("toggle-flight-deck", "Toggle Flight Deck")
                        .accelerator("CmdOrCtrl+B")
                        .build(app)?;
                let toggle_right =
                    MenuItemBuilder::with_id("toggle-right-sidebar", "Toggle Right Sidebar")
                        .accelerator("Alt+CmdOrCtrl+B")
                        .build(app)?;
                let view_menu = SubmenuBuilder::new(app, "View")
                    .item(&settings)
                    .separator()
                    .item(&focus_session_prompt)
                    .item(&toggle_session_view)
                    .separator()
                    .item(&toggle_flight)
                    .item(&toggle_right)
                    .build()?;
                let check_updates =
                    MenuItemBuilder::with_id("check-updates", "Check for Updates…").build(app)?;
                let about =
                    MenuItemBuilder::with_id("about-podium", "About Podium ADE").build(app)?;
                let help_menu = SubmenuBuilder::new(app, "Help")
                    .item(&check_updates)
                    .item(&about)
                    .build()?;
                let menu = MenuBuilder::new(app)
                    .items(&[&file_menu, &edit_menu, &view_menu, &help_menu])
                    .build()?;
                app.set_menu(menu)?;
            }

            // Wait for the local backend (if any) to accept connections, then open the window.
            // Remote modes (daemon/client) skip the wait — the web client handles connect/retry.
            let handle = app.handle().clone();
            let update_ownership_for_window = update_ownership.clone();
            let updater_handle = app.handle().clone();
            let update_channel = cfg.update_channel;
            // The window also gets a restart hook so a setup mode-change can re-run the shell:
            // raw plugin invoke avoids adding a Tauri JS dependency to apps/web.
            let restart_hook = "window.__PODIUM_RESTART__ = () => \
                window.__TAURI_INTERNALS__.invoke('plugin:process|restart');";
            let machine_id = bootstrap::read_supervisor_machine_id();
            // `package_info` reads the version stamped into tauri.conf.json by
            // stage-sidecar. Cargo.toml intentionally keeps the Rust crate at
            // 0.1.0, so CARGO_PKG_VERSION would erase edge/stable prerelease
            // detail and make a successful update look unchanged in Settings.
            let desktop_version = app.package_info().version.to_string();
            // The origin this shell serves its OWN UI from, when it has a local server. The
            // page compares `window.location.origin` against it to tell "my server" from a
            // server this window was transferred to — see LOCAL_LAUNCH_MODE_EXPRESSION.
            let served_local_origin = wait_local_port.map(bootstrap::local_served_http_url);
            let native_desktop_hook = native_desktop_hook(
                launch_mode_tag,
                machine_id.as_deref(),
                &desktop_version,
                served_local_origin.as_deref(),
            );
            // Panics from PREVIOUS runs, handed to the webview to post as crash
            // events (bootstrap::native_crash_report_script). Read here — once,
            // at window construction — because reading CLEARS the queue, and a
            // second reader would silently take records off the first one.
            let native_crash_report = bootstrap::native_crash_report_script(
                &logging::take_pending_crashes(),
                machine_id.as_deref(),
            );
            let opener_shim = bootstrap::opener_shim_script();
            let native_open_bridge = native_open_bridge_script();
            let runtime_probe = runtime_probe_script();
            // Remote modes already resolved webview_url + window_injection. Local modes
            // fill them after the readiness probe inside the spawn below.
            // POD-5921: the page of a remote window learns which installation its server is.
            let watchdog_shutting_down = shutting_down.clone();
            let server_transport_error_for_window = server_transport_error;
            let payload_start_error_for_window = payload_start_error;
            std::thread::spawn(move || {
                let follow_identity = follow_identity.or_else(|| {
                    let server = remote_server_for_window.as_deref()?;
                    if server_transport_error_for_window.is_some() {
                        return None;
                    }
                    match tauri::async_runtime::block_on(bootstrap::learn_configured_server_identity(server)) {
                        Ok(identity) => Some(identity),
                        Err(error) => {
                            log::warn!("could not pin the configured server identity: {error}");
                            None
                        }
                    }
                });
                let identity_injection = follow_identity.as_ref()
                    .map(bootstrap::server_identity_injection_script).unwrap_or_default();
                let remote_init_injection = format!("{identity_injection}\n{window_injection}");
                let (resolved_url, resolved_injection) =
                    if let Some(error) = server_transport_error_for_window {
                        log::error!("opening bundled transport refusal surface: {error}");
                        (
                            WebviewUrl::default(),
                            server_transport_blocked_injection(&error),
                        )
                    } else if let Some(error) = payload_start_error_for_window {
                        log::error!("opening signed payload repair surface: {error}");
                        (WebviewUrl::default(), payload_unavailable_injection(&error))
                    } else if let Some(port) = wait_local_port {
                    // Native runtime proof seam: debug builds may force the scratch host
                    // origin so a tiny test server can set an HttpOnly cookie before the
                    // committed transition. It is not a Podium server, so it must skip the
                    // identity-checked readiness wait rather than time out against it.
                    // Production cannot enter this path.
                    if cfg!(debug_assertions)
                        && std::env::var("PODIUM_DESKTOP_RUNTIME_PROBE").as_deref() == Ok("1")
                    {
                        log::info!("runtime probe loading scratch host origin on port {port}");
                        (
                            WebviewUrl::External(
                                Url::parse(&bootstrap::local_served_http_url(port))
                                    .expect("runtime probe loopback URL is valid"),
                            ),
                            bootstrap::local_injection_script(
                                port,
                                bootstrap::read_local_build_stamp().as_deref(),
                            ),
                        )
                    } else {
                        let ready = bootstrap::wait_for_local_server(
                            port,
                            (bootstrap::SERVER_BOOT_BUDGET_SECS * 1000 / 150) as u32,
                            150,
                        );
                        // Which build owns this device's local data. Refreshed from the
                        // server when it is up; read from disk when it is not, which is
                        // exactly the case the baked fallback's stale guard needs it for.
                        let local_build_stamp = if ready {
                            bootstrap::record_local_build_stamp(port)
                        } else {
                            bootstrap::read_local_build_stamp()
                        };
                        if ready {
                            // Log-only shell↔backend check: read the local backend's /version.
                            log_backend_version(port);
                            log::info!(
                                "loading UI from local server {}",
                                bootstrap::local_served_http_url(port)
                            );
                        } else {
                            log::warn!(
                                "no Podium server for this instance answered on port {port} within the timeout; loading baked dist fallback (local build stamp: {})",
                                local_build_stamp.as_deref().unwrap_or("none recorded")
                            );
                        }
                        let mut injection = bootstrap::local_injection_script(
                            port,
                            local_build_stamp.as_deref(),
                        );
                        if !ready {
                            injection.push_str(&payload_unavailable_injection(
                                "the local payload started but did not become ready",
                            ));
                        }
                        (bootstrap::local_window_target(port, ready), injection)
                    }
                } else {
                    let cold_start = match remote_server_for_window.as_deref() {
                        Some(server_url) if follow_identity.is_some() => bootstrap::remote_cold_start(
                            remote_server_answers(server_url),
                            true,
                        ),
                        _ => bootstrap::RemoteColdStart::Remote,
                    };
                    match (cold_start, remote_server_for_window.as_deref()) {
                        (bootstrap::RemoteColdStart::Baked, Some(server_url)) => {
                            // The server did not answer. The bundled app looks for it and moves
                            // the window there — never the engine's (or a tunnel's) error page.
                            log::warn!(
                                "remote server {server_url} did not answer at cold start; loading the bundled app to find it"
                            );
                            (
                                WebviewUrl::default(),
                                format!(
                                    "{identity_injection}\n{}",
                                    bootstrap::remote_unreachable_injection_script(server_url)
                                ),
                            )
                        }
                        _ => (webview_url, remote_init_injection),
                    }
                };
                // External-link shim (ALL modes): route window.open/_blank to the OS browser.
                let init = format!(
                    "{resolved_injection}\n{restart_hook}\n{native_desktop_hook}\n{opener_shim}\n{native_open_bridge}\n{native_crash_report}\n{runtime_probe}"
                );
                let page_open_queue = native_open_queue.clone();
                let navigation_notice_open = Arc::new(AtomicBool::new(false));
                let handle2 = handle.clone();
                let _ = handle.run_on_main_thread(move || {
                    let navigation_app = handle2.clone();
                    let hosts_server = wait_local_port.is_some();
                    let navigation_notice = navigation_notice_open.clone();
                    let window_builder = WebviewWindowBuilder::new(&handle2, "main", resolved_url)
                        .title("Podium ADE")
                        .inner_size(1200.0, 800.0)
                        .min_inner_size(900.0, 600.0)
                        // Redirects and script-assigned locations do not pass through the link
                        // shim. Reapply the transport policy at the webview boundary so a secure
                        // server cannot move this native-capable window onto plaintext remote
                        // content after startup. WebKit reports sandboxed iframe documents here
                        // too; the validator admits only its local about:blank/srcdoc forms.
                        .on_navigation(move |url| {
                            let Err(error) = bootstrap::validate_desktop_navigation(url) else {
                                if hosts_server {
                                    grant_followed_move(&navigation_app, url);
                                }
                                return true;
                            };
                            log::error!(
                                "blocked desktop navigation to {}: {error}",
                                url.origin().ascii_serialization()
                            );
                            if !navigation_notice.swap(true, Ordering::AcqRel) {
                                let notice_closed = navigation_notice.clone();
                                navigation_app
                                    .dialog()
                                    .message(error)
                                    .title("Server connection blocked")
                                    .show(move |_| {
                                        notice_closed.store(false, Ordering::Release);
                                    });
                            }
                            false
                        })
                        // [POD-1598] Tauri installs a native OS drag-drop handler by
                        // default, and it consumes the drag BEFORE the page: the document
                        // never receives `dragover`/`drop` at all, so every HTML5 drop zone
                        // the web app renders is dead in the desktop build no matter what
                        // the page does — the composer's file attach included. Off on ALL
                        // three platforms rather than behind a cfg, because the docs
                        // ("required ... on Windows") understate it. The handler
                        // tauri-runtime-wry installs returns `true` unconditionally, and
                        // true means HANDLED: on macOS wry then answers `draggingEntered:`
                        // itself instead of forwarding to WKWebView's super, and on Linux it
                        // returns true from GTK `drag-drop` after `drop_finish`, so WebKitGTK
                        // never sees the drop either. Dropping this call is what re-enables
                        // each platform's own webview handling — wry only wires any of it up
                        // when a handler is present. Nothing in this shell consumes the
                        // native events it gives up: the shell uploads nothing, and the page
                        // owns the workspace the bytes land in.
                        .disable_drag_drop_handler()
                        // The file viewer's Download button is a plain `<a download>` to the
                        // server's `?download=1` route. WKWebView drops a download unless the
                        // app claims it, so this hook is what makes the button work in the
                        // shell at all: it names the destination (the OS Downloads folder,
                        // deduplicated) and reveals the file once it lands. macOS never reports
                        // the finished path, hence the URL-keyed ledger of what was chosen.
                        .on_download({
                            let downloads_app = handle2.clone();
                            // `None`: the person cancelled, or was told already.
                            let in_flight: Arc<Mutex<HashMap<Url, Option<PathBuf>>>> =
                                Arc::new(Mutex::new(HashMap::new()));
                            move |_webview, event| {
                                match event {
                                    DownloadEvent::Requested { url, destination } => {
                                        let name = download_name(destination, &url);
                                        let target = choose_download_target(
                                            downloads_app.path().download_dir().ok(),
                                            &name,
                                        )
                                        .unwrap_or_else(|problem| {
                                            download_failed_notice(
                                                &downloads_app,
                                                &format!("Podium {problem}."),
                                            );
                                            None
                                        });
                                        in_flight.lock().unwrap().insert(url, target.clone());
                                        let Some(target) = target else {
                                            return false;
                                        };
                                        *destination = target;
                                    }
                                    DownloadEvent::Finished { url, path, success } => {
                                        let chosen = in_flight.lock().unwrap().remove(&url);
                                        if !success {
                                            if chosen != Some(None) {
                                                log::error!("download failed: {url}");
                                                download_failed_notice(
                                                    &downloads_app,
                                                    "The file could not be downloaded. Check your connection and try again.",
                                                );
                                            }
                                            return true;
                                        }
                                        match path.or(chosen.flatten()) {
                                            Some(landed) => {
                                                if let Err(error) =
                                                    tauri_plugin_opener::reveal_item_in_dir(&landed)
                                                {
                                                    log::warn!("cannot reveal {landed:?}: {error}");
                                                }
                                            }
                                            None => log::info!("downloaded {url}"),
                                        }
                                    }
                                    _ => {}
                                }
                                true
                            }
                        })
                        // A link or `window.open` that asks for a window of its own, from the page
                        // or from an artifact in its frame, where the link shim does not run. It
                        // belongs in the browser: a second Podium window has no controls, and
                        // WebKit drops the request when nobody answers it.
                        .on_new_window({
                            let last_opened: Mutex<Option<std::time::Instant>> = Mutex::new(None);
                            move |url, _features| {
                                let now = std::time::Instant::now();
                                let mut last = last_opened.lock().unwrap();
                                // An artifact's script can ask without a click; one at a time.
                                let too_soon = last
                                    .is_some_and(|at| now - at < std::time::Duration::from_millis(500));
                                if opens_outside(&url) && !too_soon {
                                    *last = Some(now);
                                    if let Err(error) =
                                        tauri_plugin_opener::open_url(url.as_str(), None::<&str>)
                                    {
                                        log::error!("cannot open a link in the browser: {error}");
                                    }
                                }
                                NewWindowResponse::Deny
                            }
                        })
                        .initialization_script(&init)
                        .on_page_load(move |window, payload| {
                            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                                flush_native_open_queue(&window, &page_open_queue);
                                #[cfg(target_os = "macos")]
                                sync_fullscreen_attribute(&window);
                            }
                        });

                    // Native desktop chrome replaces the separate OS title bar.
                    #[cfg(target_os = "macos")]
                    let window_builder = window_builder
                        // Sidebar is the visibly translucent chrome material (Finder,
                        // Notes). HeaderView — the semantic pick for a command bar —
                        // composites in dark mode to within ~3% luminance of the opaque
                        // bar it replaces (measured #232628 vs --bar #1b1d21), i.e. it
                        // reads as opaque. The web document makes only the 48px band
                        // transparent; the content row remains an opaque app surface.
                        .transparent(true)
                        .effects(
                            EffectsBuilder::new()
                                .effect(Effect::Sidebar)
                                .state(EffectState::FollowsWindowActiveState)
                                .build(),
                        )
                        .title_bar_style(tauri::TitleBarStyle::Overlay)
                        .hidden_title(true)
                        // y centres the 14pt buttons on the 48px command bar (--topbar-h).
                        .traffic_light_position(tauri::LogicalPosition::new(14.0, 26.0));
                    // Schedule the fallback independently of window construction: a page that
                    // never loads cannot claim ownership, and even a failed webview build must
                    // leave the shell with a native update path.
                    let update_started_at = std::time::Instant::now();
                    tauri::async_runtime::spawn(async move {
                        let _ = tauri::async_runtime::spawn_blocking(move || {
                            std::thread::sleep(std::time::Duration::from_millis(
                                crate::updater::OWNERSHIP_GRACE_MS + 1,
                            ));
                        })
                        .await;
                        let elapsed_ms = update_started_at
                            .elapsed()
                            .as_millis()
                            .min(u64::MAX as u128) as u64;
                        let native = crate::updater::should_show_native_dialog(
                            update_ownership_for_window.is_claimed(),
                            elapsed_ms,
                            crate::updater::OWNERSHIP_GRACE_MS,
                        );
                        // TEST AID, same discipline as `running-version` above: record
                        // WHICH update path this boot took, in the state dir rather than
                        // the log, because under --appimage-extract-and-run AppRun
                        // redirects stdout and the log is routinely empty on a healthy
                        // boot. verify-update.sh's two arms both drive the NATIVE path,
                        // and the page claiming ownership within the grace window is a
                        // legitimate outcome that silently turns both of them into
                        // assertions about nothing. An arm that cannot see which branch
                        // ran cannot say NO, so it writes the branch down.
                        if let Ok(state_dir) = std::env::var("PODIUM_STATE_DIR") {
                            let path =
                                std::path::Path::new(&state_dir).join("update-ownership");
                            let _ = std::fs::create_dir_all(&state_dir);
                            let _ = std::fs::write(path, if native { "native" } else { "page" });
                        }
                        if native {
                            crate::updater::check_and_prompt_update(
                                updater_handle,
                                update_channel,
                            )
                            .await;
                        }
                    });

                    #[cfg(windows)]
                    let window_builder = match webview_debug_browser_args() {
                        Some(args) => window_builder.additional_browser_args(&args),
                        None => window_builder,
                    };
                    match window_builder.build() {
                        Ok(_window) => {
                            #[cfg(target_os = "macos")]
                            if let Err(error) = fullscreen_escape::install(&_window) {
                                log::error!("fullscreen Escape routing setup failed: {error}");
                            }
                        }
                        Err(error) => log::error!("window build failed: {error}"),
                    }
                });
                // Local modes only: keep the window on a document that renders when the local
                // server comes and goes (see spawn_local_document_watchdog). Remote modes have
                // no local server to watch, and the web client owns their reconnect.
                if let Some(port) = wait_local_port {
                    spawn_local_document_watchdog(
                        handle,
                        port,
                        watchdog_shutting_down,
                        local_restart,
                    );
                }
            });
            Ok(())
        })
        .on_menu_event(|app, event| match event.id.as_ref() {
            // Cmd+N (macOS app menu). The web app registers __PODIUM_NEW_AGENT__
            // from the work sidebar's spawn row; it starts the same default agent
            // in the same default repo as the "New <Agent> in <Repo>" button and
            // navigates to the fresh session. Nothing to do if the sidebar is not
            // up (setup/onboarding) — there is no default to spawn yet.
            "new-agent" => eval_menu_hook(app, "__PODIUM_NEW_AGENT__"),
            "add-project" => eval_menu_hook(app, "__PODIUM_ADD_PROJECT__"),
            "about-podium" => eval_menu_hook(app, "__PODIUM_ABOUT__"),
            "check-updates" => eval_menu_hook(app, "__PODIUM_CHECK_UPDATES__"),
            "open-settings" => eval_menu_hook(app, "__PODIUM_SETTINGS__"),
            "focus-session-prompt" => eval_menu_hook(app, "__PODIUM_FOCUS_SESSION_PROMPT__"),
            "toggle-session-view" => eval_menu_hook(app, "__PODIUM_TOGGLE_SESSION_VIEW__"),
            "toggle-flight-deck" => eval_menu_hook(app, "__PODIUM_TOGGLE_FLIGHT_DECK__"),
            "toggle-right-sidebar" => eval_menu_hook(app, "__PODIUM_TOGGLE_RIGHT_SIDEBAR__"),
            // Cmd+W (macOS app menu). The web app registers __PODIUM_CLOSE_TAB__
            // and closes a tab on the selected issue while any remain. An empty
            // workspace is a no-op — the main window is not closable from here.
            "close-tab" => eval_menu_hook(app, "__PODIUM_CLOSE_TAB__"),
            "edit-undo" => eval_menu_hook(app, "__PODIUM_UNDO__"),
            "edit-redo" => eval_menu_hook(app, "__PODIUM_REDO__"),
            "quit-app" => app.exit(0),
            _ => {}
        })
        .on_window_event(|window, event| {
            match event {
                // macOS keeps the application alive when its only window closes and reopens it
                // through the Dock. Windows and Linux take the platform-default close path,
                // which exits the app and its supervised backend. There is deliberately no tray
                // icon claiming a background mode the product has not asked for.
                #[cfg(target_os = "macos")]
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let _ = window.hide();
                }
                #[cfg(not(target_os = "macos"))]
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    window.app_handle().exit(0);
                }
                #[cfg(target_os = "macos")]
                tauri::WindowEvent::Resized(_) => {
                    if let Some(webview) = window.app_handle().get_webview_window(window.label()) {
                        sync_fullscreen_attribute(&webview);
                    }
                }
                tauri::WindowEvent::Destroyed => {
                    // Reap the child when the window is actually destroyed (e.g. app.exit).
                    let app = window.app_handle();
                    if let Some(sd) = app.try_state::<Arc<AtomicBool>>() {
                        sd.store(true, Ordering::Release);
                    }
                    if let Some(state) = app.try_state::<Arc<Mutex<Option<std::process::Child>>>>() {
                        if let Ok(mut guard) = state.lock() {
                            if let Some(mut child) = guard.take() {
                                reap_backend(&mut child);
                            }
                        }
                    }
                    reap_tracked_successor(app);
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Podium");

    let pending_restart = relaunch::PendingRestart::default();
    app.run(move |app_handle, event| {
        // Every restart (the page's, the updater's, the payload repair's) is requested through
        // the event loop, so it shows up here while the window is still live (see relaunch.rs).
        if let tauri::RunEvent::ExitRequested {
            code: Some(tauri::RESTART_EXIT_CODE),
            ..
        } = &event
        {
            pending_restart.note(app_handle);
        }
        // Dock-icon click with the window hidden (hide-on-close): reshow it, matching
        // normal macOS app behavior without inventing a separate menu-bar mode.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { .. } = event {
            if let Some(w) = app_handle.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }
        }
        if let tauri::RunEvent::Exit = event {
            // Set the shutting-down flag first so the monitor thread stops respawning.
            if let Some(sd) = app_handle.try_state::<Arc<AtomicBool>>() {
                sd.store(true, Ordering::Release);
            }
            if let Some(state) = app_handle.try_state::<Arc<Mutex<Option<std::process::Child>>>>() {
                if let Ok(mut guard) = state.lock() {
                    if let Some(mut child) = guard.take() {
                        reap_backend(&mut child);
                    }
                }
                reap_tracked_successor(app_handle);
            }
            // Start the restarted shell before Tauri's cleanup hides the window, so it comes
            // back in front; when that cannot be done, Tauri's own restart still runs.
            if let Some(foreground) = pending_restart.take() {
                if relaunch::start_next(app_handle, foreground) {
                    app_handle.cleanup_before_exit();
                    std::process::exit(0);
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::ipc::RuntimeCapability;

    /// A fresh per-test scratch folder, removed on drop.
    struct Scratch(PathBuf);
    impl Scratch {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "podium-desktop-{tag}-{}-{:?}",
                std::process::id(),
                std::thread::current().id()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn download_destination_steps_past_existing_files() {
        let dir = Scratch::new("downloads");
        assert_eq!(
            download_destination(dir.path(), "notes.md"),
            dir.path().join("notes.md")
        );
        std::fs::write(dir.path().join("notes.md"), b"x").unwrap();
        assert_eq!(
            download_destination(dir.path(), "notes.md"),
            dir.path().join("notes (2).md")
        );
        std::fs::write(dir.path().join("notes (2).md"), b"x").unwrap();
        assert_eq!(
            download_destination(dir.path(), "notes.md"),
            dir.path().join("notes (3).md")
        );
        std::fs::write(dir.path().join("Makefile"), b"x").unwrap();
        assert_eq!(
            download_destination(dir.path(), "Makefile"),
            dir.path().join("Makefile (2)")
        );
        std::fs::write(dir.path().join(".env"), b"x").unwrap();
        assert_eq!(
            download_destination(dir.path(), ".env"),
            dir.path().join(".env (2)")
        );
    }

    #[test]
    fn download_destination_never_leaves_the_downloads_folder() {
        let dir = Scratch::new("downloads-escape");
        assert_eq!(
            download_destination(dir.path(), "../../etc/passwd"),
            dir.path().join("passwd")
        );
        assert_eq!(
            download_destination(dir.path(), ".."),
            dir.path().join("download")
        );
        assert_eq!(
            download_destination(dir.path(), ""),
            dir.path().join("download")
        );
    }

    #[test]
    fn download_name_prefers_the_viewer_path_over_the_route_name() {
        let url = Url::parse(
            "http://127.0.0.1:18787/files/asset?sessionId=s1&path=%2Fw%2Fsite%2Findex.html&download=1",
        )
        .unwrap();
        assert_eq!(download_name_from_url(&url), "index.html");
        let artifact =
            Url::parse("http://127.0.0.1:18787/files/artifact/iss_1/abc/shots/a.png?download=1")
                .unwrap();
        assert_eq!(download_name_from_url(&artifact), "a.png");
        assert_eq!(
            download_name_from_url(&Url::parse("http://h/").unwrap()),
            "download"
        );
    }

    #[test]
    fn a_download_keeps_the_name_the_server_gave_it() {
        let url = Url::parse("https://h/files/artifact/iss_1/abc/My%20page.html?download=1").unwrap();
        assert_eq!(download_name(Path::new("/d/My page.html"), &url), "My page.html");
        let made_by_the_page = Url::parse("blob:null/3c1a6d0e").unwrap();
        assert_eq!(download_name(Path::new("/d/report.csv"), &made_by_the_page), "report.csv");
        assert_eq!(download_name(Path::new(""), &made_by_the_page), "download");
    }

    #[test]
    fn a_download_goes_to_the_downloads_folder_only_when_it_can_be_written() {
        let dir = Scratch::new("downloads-writable");
        assert_eq!(
            choose_download_target(Some(dir.path().to_path_buf()), "a.html"),
            Ok(Some(dir.path().join("a.html")))
        );
        // The try leaves nothing behind.
        assert!(!dir.path().join("a.html").exists());
        assert!(can_create(&dir.path().join("gone").join("a.html")).is_err());
    }

    #[test]
    fn a_new_window_opens_only_addresses_other_apps_understand() {
        for (raw, outside) in [
            ("https://example.com/a", true),
            ("http://127.0.0.1:18787/files/view/w/t/a.html", true),
            ("mailto:a@example.com", true),
            ("about:blank", false),
            ("blob:null/1", false),
            ("file:///etc/passwd", false),
            ("podium://issues/POD-1", false),
        ] {
            assert_eq!(opens_outside(&Url::parse(raw).unwrap()), outside, "{raw}");
        }
    }

    fn command_env(command: &Command, key: &str) -> Option<String> {
        command
            .get_envs()
            .find(|(name, _)| *name == key)
            .and_then(|(_, value)| value)
            .map(|value| value.to_string_lossy().into_owned())
    }

    #[test]
    fn bundled_sidecar_resource_matches_the_platform_binary_name() {
        assert_eq!(bundled_sidecar_resource(false), "resources/podium");
        assert_eq!(bundled_sidecar_resource(true), "resources/podium.exe");
    }

    #[test]
    fn native_open_boundary_accepts_only_the_configured_scheme() {
        assert!(is_configured_podium_url(
            &Url::parse("podium://issues/POD-1710").unwrap()
        ));
        assert!(!is_configured_podium_url(
            &Url::parse("https://podium.example/issues/POD-1710").unwrap()
        ));
        assert!(!is_configured_podium_url(
            &Url::parse("javascript:alert(1)").unwrap()
        ));
    }

    #[test]
    fn native_open_page_bridge_queues_until_the_custom_event_listener_is_ready() {
        let bridge = native_open_bridge_script();
        assert!(bridge.contains("new CustomEvent('podium:native-open', { detail: raw })"));
        assert!(bridge.contains("pending.length >= PENDING_CAPACITY"));
        assert!(bridge.contains("const PENDING_CAPACITY = 32"));
        assert!(bridge.contains("window.__PODIUM_NATIVE_OPEN_ACK__"));
        assert!(bridge.contains("inFlight = false"));

        let eval = native_open_eval("podium://issues/POD-1710?note='quoted'");
        assert!(eval.contains("window.__PODIUM_DELIVER_NATIVE_OPEN__"));
        assert!(eval.contains("podium://issues/POD-1710"));
        assert!(eval.contains("'quoted'"));
    }

    #[test]
    fn native_open_queue_rejects_newest_input_at_capacity() {
        let queue = NativeOpenQueue::default();
        for index in 0..NATIVE_OPEN_QUEUE_CAPACITY {
            assert!(enqueue_native_open(
                &queue,
                format!("podium://issues/POD-{index}")
            ));
        }
        assert!(!enqueue_native_open(
            &queue,
            "podium://issues/POD-excess".to_string()
        ));

        let state = queue.state.lock().unwrap();
        assert_eq!(state.pending.len(), NATIVE_OPEN_QUEUE_CAPACITY);
        assert_eq!(
            state.pending.front().map(String::as_str),
            Some("podium://issues/POD-0")
        );
        assert_eq!(
            state.pending.back().map(String::as_str),
            Some("podium://issues/POD-31")
        );
    }

    #[test]
    fn native_open_queue_rejects_new_input_while_a_full_queue_head_is_in_flight() {
        let queue = NativeOpenQueue::default();
        let accepted = (0..NATIVE_OPEN_QUEUE_CAPACITY)
            .map(|index| format!("podium://issues/POD-{index}"))
            .collect::<Vec<_>>();
        for raw in &accepted {
            assert!(enqueue_native_open(&queue, raw.clone()));
        }

        drain_native_open_queue(&queue, |raw| {
            assert_eq!(raw, accepted[0]);
            assert!(!enqueue_native_open(
                &queue,
                "podium://issues/POD-excess".to_string()
            ));
            false
        });

        let mut delivered = Vec::new();
        drain_native_open_queue(&queue, |raw| {
            delivered.push(raw.to_string());
            true
        });
        assert_eq!(delivered, accepted);
    }

    #[test]
    fn native_open_queue_keeps_later_input_behind_a_failed_head() {
        let queue = NativeOpenQueue::default();
        assert!(enqueue_native_open(
            &queue,
            "podium://issues/POD-A".to_string()
        ));
        assert!(enqueue_native_open(
            &queue,
            "podium://issues/POD-B".to_string()
        ));

        drain_native_open_queue(&queue, |raw| {
            assert_eq!(raw, "podium://issues/POD-A");
            assert!(enqueue_native_open(
                &queue,
                "podium://issues/POD-C".to_string()
            ));
            false
        });

        let mut delivered = Vec::new();
        drain_native_open_queue(&queue, |raw| {
            delivered.push(raw.to_string());
            true
        });
        assert_eq!(
            delivered,
            [
                "podium://issues/POD-A",
                "podium://issues/POD-B",
                "podium://issues/POD-C",
            ]
        );
    }

    /// ⌘Q. Supervision must leave the child slot lockable while the backend is alive, because
    /// the quit path reaps the child from the MAIN thread — and a main thread that never gets
    /// the lock never returns from `terminate:`, which macOS force quits as a crash.
    ///
    /// The assertion is `try_lock` against a deadline rather than a plain `lock()`: a regression
    /// must fail this test, not hang it.
    #[test]
    fn the_quit_path_can_reap_the_backend_while_supervision_waits() {
        use std::time::{Duration, Instant};

        // Outlives the test by far, so the child is unambiguously still running when the quit
        // path goes for the lock. The test kills it; only a failure leaks it, and only briefly.
        let child = Command::new("sleep")
            .arg("30")
            .spawn()
            .expect("spawn a long-lived stand-in for the backend");
        let child_state = Arc::new(Mutex::new(Some(child)));
        let shutting_down = Arc::new(AtomicBool::new(false));
        let app = tauri::test::mock_app();
        assert!(app.manage(shutting_down.clone()));
        assert!(app.manage(updater::UpdateOwnership::default()));
        claim_update_ownership(app.state()).expect("the mounted page claims update ownership");
        assert!(!shutting_down.load(Ordering::Acquire));

        let supervised = child_state.clone();
        let flag = shutting_down.clone();
        let supervision = std::thread::spawn(move || {
            await_child_exit(&supervised, &flag, Duration::from_millis(5), None, None)
        });

        // Give supervision time to settle into its wait before contending for the lock.
        std::thread::sleep(Duration::from_millis(50));
        assert!(
            !supervision.is_finished(),
            "a mounted page must leave supervision waiting for the live backend"
        );

        // What RunEvent::Exit does, in its order.
        app.state::<Arc<AtomicBool>>()
            .store(true, Ordering::Release);
        assert!(shutting_down.load(Ordering::Acquire));
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut guard = loop {
            match child_state.try_lock() {
                Ok(guard) => break guard,
                Err(_) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
                Err(_) => panic!(
                    "the child slot stayed locked while the backend ran: ⌘Q would deadlock the \
                     main thread"
                ),
            }
        };
        let mut child = guard.take().expect("the quit path finds the child to reap");
        reap_backend(&mut child);
        assert!(child.try_wait().expect("poll the reaped backend").is_some());
        drop(guard);

        assert!(
            supervision.join().expect("supervision thread").is_none(),
            "an emptied slot means shutdown reaped the child; supervision must stop, not respawn"
        );
    }

    /// The other half: an exit supervision itself observes still comes back as an exit, so the
    /// respawn path is intact and the ⌘Q fix did not turn a crashed backend into a silent one.
    #[test]
    fn a_backend_that_exits_on_its_own_is_reported_to_supervision() {
        use std::time::Duration;

        let child = Command::new("true")
            .spawn()
            .expect("spawn an immediate exit");
        let child_state = Arc::new(Mutex::new(Some(child)));
        let shutting_down = Arc::new(AtomicBool::new(false));
        let app = tauri::test::mock_app();
        assert!(app.manage(shutting_down.clone()));
        assert!(app.manage(updater::UpdateOwnership::default()));
        claim_update_ownership(app.state()).expect("the mounted page claims update ownership");
        assert!(!shutting_down.load(Ordering::Acquire));

        let exited = await_child_exit(
            &child_state,
            &shutting_down,
            Duration::from_millis(5),
            None,
            None,
        )
        .expect("a live slot reports the exit rather than ending supervision");
        assert!(
            exited.expect("exit status is readable").success(),
            "`true` exits 0"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_managed_page_claim_allows_respawn_until_managed_shutdown() {
        use std::sync::mpsc;
        use std::time::{Duration, Instant};

        // A failing assertion must still stop this test's monitor and owned process.
        struct Cleanup {
            child: Arc<Mutex<Option<std::process::Child>>>,
            shutting_down: Arc<AtomicBool>,
        }
        impl Drop for Cleanup {
            fn drop(&mut self) {
                self.shutting_down.store(true, Ordering::Release);
                if let Some(mut child) = self.child.lock().unwrap().take() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
        }

        let child = Command::new("sleep").arg("30").spawn().unwrap();
        let child_state = Arc::new(Mutex::new(Some(child)));
        let shutting_down = Arc::new(AtomicBool::new(false));
        let _cleanup = Cleanup {
            child: child_state.clone(),
            shutting_down: shutting_down.clone(),
        };
        let app = tauri::test::mock_app();
        assert!(app.manage(shutting_down.clone()));
        assert!(app.manage(updater::UpdateOwnership::default()));
        let (respawned, respawns) = mpsc::channel();
        spawn_respawn_monitor(
            child_state.clone(),
            shutting_down.clone(),
            Arc::new(DesktopSuccessorState::default()),
            None,
            move || {
                let child = Command::new("sleep").arg("30").spawn()?;
                let _ = respawned.send(child.id());
                Ok(child)
            },
            |_| unreachable!("an ordinary crash does not retarget the window"),
            |_| unreachable!("an ordinary crash is not a server transport refusal"),
            || bootstrap::BackendExitDecision::Respawn,
            "ownership regression".to_string(),
        );

        claim_update_ownership(app.state()).expect("the mounted page claims update ownership");
        // Give the real monitor a chance to observe the claim while the child is alive.
        std::thread::sleep(SUPERVISION_POLL * 2);
        child_state
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .kill()
            .unwrap();
        let replacement_pid = respawns
            .recv_timeout(Duration::from_secs(5))
            .expect("the monitor must respawn a backend killed after the page claim");
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let stored_pid = child_state.lock().unwrap().as_ref().map(|child| child.id());
            if stored_pid == Some(replacement_pid) {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "the replacement must reach the child slot"
            );
            std::thread::sleep(Duration::from_millis(5));
        }

        // RunEvent::Exit sets this managed flag before taking and reaping the child.
        app.state::<Arc<AtomicBool>>()
            .store(true, Ordering::Release);
        let mut child = child_state.lock().unwrap().take().unwrap();
        reap_backend(&mut child);
        assert!(child.try_wait().unwrap().is_some());
        assert!(shutting_down.load(Ordering::Acquire));
        assert!(
            matches!(
                respawns.recv_timeout(Duration::from_secs(2)),
                Err(mpsc::RecvTimeoutError::Disconnected)
            ),
            "the quit flag must stop the monitor without another respawn"
        );
    }

    #[test]
    fn supervised_restart_pause_ends_only_on_identity_or_the_boot_budget() {
        let pause = LocalRestartPause::default();
        let started = std::time::Instant::now();
        *pause.started.lock().unwrap() = Some(started);

        assert!(pause.should_stand_down_at(false, started + std::time::Duration::from_secs(65)));
        assert!(pause.is_active());
        assert!(!pause.should_stand_down_at(true, started + std::time::Duration::from_secs(66)));
        assert!(
            !pause.is_active(),
            "an identity-checked ready server resumes watching"
        );

        *pause.started.lock().unwrap() = Some(started);
        assert!(!pause.should_stand_down_at(false, started + LocalRestartPause::BUDGET));
        assert!(
            !pause.is_active(),
            "a wedged restart cannot suppress fallback forever"
        );
    }

    fn configured_app_version() -> String {
        let context: tauri::Context<tauri::Wry> = tauri::generate_context!();
        context.package_info().version.to_string()
    }

    fn assert_app_version_environment(make_command: impl Fn() -> Command) {
        // These run serially: the shell must report its baked version even before setup,
        // and an inherited predecessor's version must not describe this executable.
        let previous = std::env::var_os("PODIUM_DESKTOP_VERSION");
        std::env::remove_var("PODIUM_DESKTOP_VERSION");
        let without_environment = make_command();
        std::env::set_var("PODIUM_DESKTOP_VERSION", "0.1.0-stale");
        let with_stale_environment = make_command();
        match previous {
            Some(value) => std::env::set_var("PODIUM_DESKTOP_VERSION", value),
            None => std::env::remove_var("PODIUM_DESKTOP_VERSION"),
        }
        let expected = configured_app_version();
        for command in [&without_environment, &with_stale_environment] {
            assert_eq!(
                command_env(command, "PODIUM_DESKTOP_VERSION").as_deref(),
                Some(expected.as_str()),
            );
        }
    }

    #[test]
    fn app_version_local_sidecar_matches_tauri_package_info() {
        assert_app_version_environment(|| {
            local_host_sidecar_command(
                Path::new("podium"),
                &["parent".to_string(), "--takeover".to_string()],
                18787,
                Path::new("web"),
                Path::new("mobile"),
                Path::new("desktop.shutdown"),
            )
        });
    }

    #[test]
    fn app_version_remote_parent_matches_tauri_package_info() {
        assert_app_version_environment(|| {
            remote_parent_command(Path::new("podium"), Path::new("desktop.shutdown"))
        });
    }

    #[test]
    fn every_parent_the_desktop_starts_owns_machine_presence() {
        let host = local_host_sidecar_command(
            Path::new("podium"),
            &["parent".to_string(), "--takeover".to_string()],
            18787,
            Path::new("web"),
            Path::new("mobile"),
            Path::new("desktop.shutdown"),
        );
        let remote = remote_parent_command(Path::new("podium"), Path::new("desktop.shutdown"));

        for (label, command) in [("local host sidecar", &host), ("remote parent", &remote)] {
            assert_eq!(
                command_env(command, DESKTOP_SUPERVISED_ENV).as_deref(),
                Some("1"),
                "{label} must announce that the desktop app supervises it"
            );
            assert_eq!(
                command_env(command, PODIUM_CLI_PATH_ENV).as_deref(),
                Some("podium"),
                "{label} must expose the exact bundled CLI to managed sessions"
            );
            assert_eq!(
                command_env(command, SUPERVISOR_SHUTDOWN_FILE_ENV).as_deref(),
                Some("desktop.shutdown"),
                "{label} must expose the graceful shutdown marker"
            );
        }

        assert_eq!(
            command_env(&host, "PODIUM_MOBILE_WEB_DIR").as_deref(),
            Some("mobile"),
            "a native-hosted server must serve the bundled Expo web app"
        );
        assert_eq!(
            command_env(&host, DESKTOP_SUCCESSOR_FILE_ENV).as_deref(),
            Some(".desktop-successor-pid"),
            "the parent must have a bridge for reporting each handover successor"
        );
        assert_eq!(
            command_env(&remote, DESKTOP_SUCCESSOR_FILE_ENV).as_deref(),
            Some(".desktop-successor-pid"),
            "the remote parent must report each handover successor"
        );
        assert_eq!(
            host.get_args()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect::<Vec<_>>(),
            ["parent", "--takeover"],
        );
        assert_eq!(
            remote
                .get_args()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect::<Vec<_>>(),
            ["parent", "--takeover"]
        );
    }

    /// POD-1228. The reap below only runs when the shell exits through Tauri; a crash or a
    /// SIGKILL runs none of it and the backend is left holding its ports. Every backend we
    /// start therefore has to know which PID's death is its own cue to leave, so a missing
    /// variable on either spawn path is a silent return of the orphan.
    #[test]
    fn every_backend_the_desktop_starts_knows_whose_death_to_exit_on() {
        let host = local_host_sidecar_command(
            Path::new("podium"),
            &["parent".to_string(), "--takeover".to_string()],
            18787,
            Path::new("web"),
            Path::new("mobile"),
            Path::new("desktop.shutdown"),
        );
        let daemon = remote_parent_command(Path::new("podium"), Path::new("desktop.shutdown"));
        let expected = std::process::id().to_string();

        for (label, command) in [
            ("local host sidecar", &host),
            ("replacement daemon", &daemon),
        ] {
            assert_eq!(
                command_env(command, SUPERVISOR_PID_ENV),
                Some(expected.clone()),
                "{label} must carry this shell's pid as the one to die with"
            );
        }
    }

    #[test]
    fn remote_pages_cannot_overwrite_the_pinned_server_identity() {
        assert!(!NATIVE_WINDOW_PERMISSIONS.contains(&"allow-save-server-identity"));
    }

    #[test]
    fn transferred_window_uses_the_full_canonical_permission_set() {
        assert_eq!(
            NATIVE_WINDOW_PERMISSIONS,
            [
                "core:window:allow-start-dragging",
                "core:window:allow-internal-toggle-maximize",
                "core:window:allow-set-theme",
                "allow-claim-update-ownership",
                "allow-check-update",
                "allow-install-update",
                "allow-set-update-channel",
                "allow-repair-payload",
                "allow-daemon-connectivity",
                "allow-begin-cloud-sign-in",
                "allow-runtime-probe-report",
                "allow-cloud-move",
                "allow-move-server",
                "process:allow-restart",
            ]
        );

        let built = native_window_capability(
            "transfer-window-controls-test",
            Some("https://new.example:55555/*".to_string()),
        )
        .build();
        // `CapabilityFile` itself is NOT `Serialize` (only the `Capability` it
        // wraps is), so the inner value is unwrapped before serializing. This
        // used to call `to_value` on the file and had not compiled since the
        // tauri bump that changed it — invisible because nothing ran this module
        // until POD-1906 gave it a lane.
        let tauri::utils::acl::capability::CapabilityFile::Capability(capability) = built else {
            panic!("a CapabilityBuilder must build to exactly one capability")
        };
        let capability = serde_json::to_value(capability).expect("capability should serialize");
        assert_eq!(capability["windows"], serde_json::json!(["main"]));
        assert_eq!(
            capability["remote"]["urls"],
            serde_json::json!(["https://new.example:55555/*"])
        );
        assert!(capability["permissions"]
            .as_array()
            .expect("permissions should be an array")
            .iter()
            .any(|permission| permission == "core:window:allow-internal-toggle-maximize"));
    }

    const TEST_DESKTOP_VERSION: &str = "0.1.0-edge.9";

    /// The loopback origin a local test shell serves its UI from.
    const TEST_SERVED_ORIGIN: &str = "http://127.0.0.1:18787";

    fn test_native_desktop_hook(launch_mode: &str, machine_id: Option<&str>) -> String {
        native_desktop_hook(
            launch_mode,
            machine_id,
            TEST_DESKTOP_VERSION,
            matches!(launch_mode, "all-in-one" | "server").then_some(TEST_SERVED_ORIGIN),
        )
    }

    #[test]
    fn native_hook_exposes_only_window_actions() {
        let hook = test_native_desktop_hook("all-in-one", None);
        assert!(hook.contains(&format!("platform: \"{DESKTOP_PLATFORM}\"")));
        assert!(hook.contains(&format!("currentVersion: \"{TEST_DESKTOP_VERSION}\"")));
        assert!(hook.contains("? \"all-in-one\" : 'daemon'"));
        assert!(hook.contains("plugin:window|minimize"));
        assert!(hook.contains("plugin:window|toggle_maximize"));
        assert!(hook.contains("plugin:window|close"));
        assert!(!hook.contains("plugin:process|restart"));
        // Hosting is inherent outside client mode — no toggle exposed.
        assert!(!hook.contains("enableHosting"));
        assert!(!hook.contains("machineId"));
    }

    #[test]
    fn native_hook_exposes_update_commands_in_every_launch_mode() {
        for mode in ["all-in-one", "server", "daemon", "client"] {
            let hook = test_native_desktop_hook(mode, None);
            assert!(hook.contains("claimUpdateOwnership"));
            assert!(hook.contains("checkUpdate: (channel)"));
            assert!(hook.contains("installUpdate: (channel, expectedVersion)"));
            assert!(hook.contains("invoke('install_update', { channel, expectedVersion })"));
            assert!(hook.contains("setUpdateChannel: (channel, endpoint)"));
            assert!(hook.contains("invoke('set_update_channel', { channel, endpoint })"));
            assert!(hook.contains("repairPayload: () =>"));
            assert!(hook.contains("invoke('repair_payload')"));
            assert!(hook.contains("daemonConnectivity"));
            assert!(hook.contains("invoke('daemon_connectivity')"));
        }
    }

    #[test]
    fn terminal_server_refusal_is_the_only_exit_the_shell_does_not_respawn() {
        assert!(!should_respawn_backend(Some(DAEMON_BLOCKED_EXIT_CODE)));
        for code in [None, Some(0), Some(1), Some(10)] {
            assert!(should_respawn_backend(code));
        }
    }

    #[test]
    fn daemon_connectivity_exposes_only_operator_safe_status_fields() {
        let parsed = parse_daemon_connectivity(
            r#"{"state":"unauthorized","serverUrl":"wss://podium.example","authorizationReason":"peerHelloRejected: invalid or expired code","updatedAt":"2026-08-26T10:00:00.000Z","token":"must-not-escape"}"#,
        )
        .expect("valid connectivity status");
        assert_eq!(parsed.state, "unauthorized");
        assert_eq!(parsed.server_url.as_deref(), Some("wss://podium.example"));
        assert!(serde_json::to_string(&parsed)
            .expect("status serializes")
            .contains("invalid or expired code"));
        assert!(!serde_json::to_string(&parsed)
            .expect("status serializes")
            .contains("must-not-escape"));
        assert!(parse_daemon_connectivity(
            r#"{"state":"invented","updatedAt":"2026-08-26T10:00:00.000Z"}"#
        )
        .is_none());
    }

    #[test]
    fn native_hook_opens_a_url_in_the_os_browser_in_every_launch_mode() {
        // The link shim skips same-origin URLs, so "Open in browser" on one of the server's
        // own files reaches the OS only through this method. Present in every mode — the page
        // decides when it needs it (it is same-origin with the server in the remote modes),
        // and it feature-detects, so a mode-dependent bridge would only create dead ends.
        for mode in ["all-in-one", "server", "daemon", "client"] {
            let hook = test_native_desktop_hook(mode, None);
            assert!(hook.contains("openExternal: (url) =>"));
            assert!(hook.contains("invoke('plugin:opener|open_url', { url })"));
        }
    }

    #[test]
    fn native_hook_syncs_native_appearance_in_every_launch_mode() {
        // The macOS vibrancy layer renders with the window's NSAppearance, not the
        // page's data-theme state; the page reports its resolved theme through this
        // method (null = follow the system). Present in every mode — feature-detected.
        for mode in ["all-in-one", "server", "daemon", "client"] {
            let hook = test_native_desktop_hook(mode, None);
            assert!(hook.contains("setTheme: (theme) =>"));
            assert!(
                hook.contains("invoke('plugin:window|set_theme', { label: 'main', value: theme })")
            );
        }
    }

    #[test]
    fn native_hook_offers_following_the_server_only_in_remote_modes() {
        for mode in ["daemon", "supervisor", "client"] {
            let hook = test_native_desktop_hook(mode, None);
            assert!(hook.contains("serverIdentity: window.__PODIUM_SERVER_IDENTITY__ ?? null"));
            assert!(!hook.contains("saveServerIdentity"));
            assert!(hook.contains("invoke('move_server', { origin, transferId: transferId ?? null, claimToken: claimToken ?? null })"));
        }
        for mode in ["all-in-one", "server"] {
            let hook = test_native_desktop_hook(mode, None);
            assert!(!hook.contains("moveServer"));
            assert!(!hook.contains("saveServerIdentity"));
        }
        assert!(NATIVE_WINDOW_PERMISSIONS.contains(&"allow-move-server"));
        assert!(!NATIVE_WINDOW_PERMISSIONS.contains(&"allow-save-server-identity"));
    }

    #[test]
    fn native_hook_exposes_hosting_toggle_only_in_client_mode() {
        let client = test_native_desktop_hook("client", None);
        assert!(client.contains("launchMode: \"client\""));
        assert!(client.contains("enableHosting: (pairCode) =>"));
        assert!(client.contains("invoke('enable_hosting', { pairCode })"));
        assert!(client.contains("clientRegistrationStatus"));
        assert!(client.contains("registerClient"));
        for mode in ["daemon", "server", "all-in-one"] {
            assert!(!test_native_desktop_hook(mode, None).contains("enableHosting"));
        }
    }

    #[test]
    fn local_native_hook_keeps_served_local_local_and_reports_daemon_after_remote_retarget() {
        // The served-local origin is THIS shell's own UI: the update dialog must render the
        // single all-in-one row, not the two-row desktop-remote shape. A page transferred to a
        // remote server is the case 'daemon' exists for.
        for mode in ["all-in-one", "server"] {
            let hook = test_native_desktop_hook(mode, None);
            assert!(hook.contains("window.location.protocol === 'tauri:'"));
            assert!(
                hook.contains(&format!(
                    "window.location.origin === \"{TEST_SERVED_ORIGIN}\""
                )),
                "the served-local origin must be part of the classification: {hook}"
            );
            assert!(hook.contains(&format!("? \"{mode}\" : 'daemon'")));
        }
        assert!(test_native_desktop_hook("daemon", None).contains("launchMode: \"daemon\""));
    }

    #[test]
    fn local_native_hook_without_a_served_origin_still_classifies_the_baked_page() {
        // Belt and braces: a local shell that somehow has no served origin must emit a
        // comparison no page can match, never a bare `undefined` that throws on load.
        let hook = native_desktop_hook("all-in-one", None, TEST_DESKTOP_VERSION, None);
        assert!(hook.contains("window.location.origin === null"));
        assert!(hook.contains("window.location.protocol === 'tauri:'"));
    }

    #[test]
    fn native_hook_embeds_the_paired_machine_id_when_known() {
        // machineId lets the web UI mark "this machine" in the machines list.
        let hook = test_native_desktop_hook("client", Some("m-abc"));
        assert!(hook.contains("machineId: \"m-abc\""));
    }

    #[test]
    fn remote_capability_is_limited_to_the_configured_origin() {
        assert_eq!(
            remote_capability_pattern("https://podium.example:55555/workspace?view=active"),
            Ok("https://podium.example:55555/*".to_string())
        );
        assert!(remote_capability_pattern("not a URL").is_err());
    }

    #[test]
    fn remote_capability_is_granted_to_the_app_host_under_split_hosting() {
        // PDM-34: the page lives on the app host, so the grant has to name the app host.
        // Derived through the same helper the navigation uses, so the two cannot disagree
        // and leave the native bridge granted to an origin nothing is loaded from.
        let origin = bootstrap::remote_window_origin_url(
            "wss://api.meetpodium.com",
            Some("https://app.meetpodium.com"),
        );
        assert_eq!(
            remote_capability_pattern(&origin),
            Ok("https://app.meetpodium.com/*".to_string())
        );
        // And with no app host it is still the API origin, exactly as before.
        let same_origin = bootstrap::remote_window_origin_url("wss://api.meetpodium.com", None);
        assert_eq!(
            remote_capability_pattern(&same_origin),
            Ok("https://api.meetpodium.com/*".to_string())
        );
    }

    /// POD-3764. The shell is a launcher and a crash owner, never a supervisor. A committed
    /// server transfer retargets the window and nothing else: the machine's new daemon-only
    /// topology belongs to the parent's own service assignment, read from the transferred
    /// config and supervisor state. So after a transfer the shell must keep starting the very
    /// same `podium parent --takeover` command it started at launch — a shell that substituted
    /// a daemon-shaped command of its own would be a second source of topology, and would
    /// permanently drop the port and web directories a returning server role needs.
    #[cfg(unix)]
    #[test]
    fn a_committed_transfer_keeps_starting_the_launcher_the_shell_launched() {
        fn exiting_child() -> std::io::Result<std::process::Child> {
            Command::new("/bin/sh").args(["-c", "exit 0"]).spawn()
        }

        let child_state = Arc::new(Mutex::new(Some(
            exiting_child().expect("the test shell spawns"),
        )));
        let shutting_down = Arc::new(AtomicBool::new(false));
        let spawns = Arc::new(Mutex::new(0_usize));
        let retargets = Arc::new(Mutex::new(Vec::<String>::new()));
        let classifications = Arc::new(Mutex::new(0_usize));

        let spawn_shutting_down = shutting_down.clone();
        let spawn_count = spawns.clone();
        let seen_retargets = retargets.clone();
        let classified = classifications.clone();
        spawn_respawn_monitor(
            child_state.clone(),
            shutting_down.clone(),
            Arc::new(DesktopSuccessorState::default()),
            None,
            move || {
                let mut count = spawn_count.lock().unwrap();
                *count += 1;
                // Two respawns prove the loop keeps going through this one command; park a
                // live child and stand the monitor down rather than supervising forever.
                if *count >= 2 {
                    spawn_shutting_down.store(true, Ordering::Release);
                    return Command::new("/bin/sh").args(["-c", "sleep 30"]).spawn();
                }
                exiting_child()
            },
            move |server_url| {
                seen_retargets.lock().unwrap().push(server_url.to_string());
                Ok(())
            },
            |_| unreachable!("no exit in this test is a blocked server transport"),
            move || {
                let mut count = classified.lock().unwrap();
                *count += 1;
                bootstrap::BackendExitDecision::Retarget {
                    transfer_id: "transfer-1".to_string(),
                    server_url: "https://new.example".to_string(),
                }
            },
            "test".to_string(),
        );

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while std::time::Instant::now() < deadline && *spawns.lock().unwrap() < 2 {
            std::thread::sleep(std::time::Duration::from_millis(25));
        }

        assert_eq!(
            *spawns.lock().unwrap(),
            2,
            "the shell must keep respawning its own launcher after a committed transfer"
        );
        assert_eq!(
            *retargets.lock().unwrap(),
            vec!["https://new.example".to_string()],
            "the window is retargeted once, by the commit that proved the transfer"
        );
        assert_eq!(
            *classifications.lock().unwrap(),
            1,
            "a retargeted shell treats every later exit as an ordinary crash"
        );
        let parked = child_state.lock().ok().and_then(|mut slot| slot.take());
        if let Some(mut child) = parked {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    #[test]
    fn remote_capability_pattern_uses_the_loaded_http_origin_for_ws_urls() {
        // config.serverUrl is commonly ws(s)://; the window loads the http(s) mapping
        // of it, so the capability must be granted to THAT origin.
        assert_eq!(
            remote_capability_pattern("wss://relay.example:55555"),
            Ok("https://relay.example:55555/*".to_string())
        );
        assert_eq!(
            remote_capability_pattern("ws://127.42.0.9:18787"),
            Ok("http://127.42.0.9:18787/*".to_string())
        );
        assert!(remote_capability_pattern("ws://relay.example:18787").is_err());
    }
}
