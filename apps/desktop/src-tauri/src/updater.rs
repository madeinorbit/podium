use crate::bootstrap::{build_update_channel, read_config, write_update_channel, UpdateChannel};
use semver::Version;
use std::cmp::Ordering as VersionOrdering;
#[cfg(any(target_os = "macos", test))]
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_updater::{RemoteRelease, Update, UpdaterExt};

/// Tauri keys managed state by concrete type. Keep page ownership distinct from
/// the shell's `Arc<AtomicBool>` shutdown signal.
#[derive(Clone, Default)]
pub struct UpdateOwnership(Arc<AtomicBool>);

impl UpdateOwnership {
    pub fn claim(&self) {
        self.0.store(true, Ordering::Release);
    }

    pub fn is_claimed(&self) -> bool {
        self.0.load(Ordering::Acquire)
    }
}

// The native adapter reads the runtime module's canonical JSON policy.
#[path = "../../../../packages/runtime/src/release-origins.rs"]
mod release_origins;

const UPDATE_PROGRESS_EVENT: &str = "podium://update-progress";
const PROGRESS_INTERVAL_MS: u64 = 2_000;
const PROGRESS_PERCENT_STEP: u8 = 5;

/// Every code this shell can actually produce (§7).
///
/// `RestartFailed` used to be here and is not, because this side cannot observe
/// a failed restart: both install paths end in `app.restart()`, which diverges —
/// the process is replaced and nothing after it runs. So the variant had one
/// construction site in the whole repo and it was inside this file's own test
/// module, which made `every_error_code_has_a_stable_safe_shape` read as
/// coverage of the taxonomy while proving the shape of a value the shipped
/// binary never creates (POD-2188).
///
/// The user-facing sentence is not lost, and never lived here. `install_update`
/// resolving at all IS the failed restart, and the page is the only thing left
/// alive to say so — it synthesises `restart-failed` in `use-update-state.ts`,
/// which is the producer §5 implies and the one the panel's handler reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum UpdateErrorCode {
    DebugBuild,
    NoPendingUpdate,
    InvalidUpdateChannel,
    UpdaterUnavailable,
    NoReleaseOnChannel,
    NetworkUnreachable,
    UpdateCheckFailed,
    DownloadFailed,
    ArtifactUnreachable,
    SignatureInvalid,
    RunningFromDiskImage,
    CrossDeviceInstall,
    ReadOnlyInstallLocation,
    InstallFailed,
    NoUpdateAvailable,
    UpdateTargetChanged,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct UpdateError {
    pub code: UpdateErrorCode,
    pub message: String,
}

impl UpdateError {
    fn new(code: UpdateErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    fn debug_build() -> Self {
        Self::new(
            UpdateErrorCode::DebugBuild,
            "Desktop updates are disabled in debug builds.",
        )
    }

    fn no_pending_update() -> Self {
        Self::new(
            UpdateErrorCode::NoPendingUpdate,
            "No checked desktop update is ready to install.",
        )
    }

    fn invalid_update_channel() -> Self {
        Self::new(
            UpdateErrorCode::InvalidUpdateChannel,
            "Podium received an unsupported desktop update channel.",
        )
    }

    fn updater_unavailable() -> Self {
        Self::new(
            UpdateErrorCode::UpdaterUnavailable,
            "Podium could not start the desktop update checker.",
        )
    }

    fn no_release_on_channel(channel: UpdateChannel) -> Self {
        Self::new(
            UpdateErrorCode::NoReleaseOnChannel,
            format!(
                "Nothing has been published on the {} channel yet.",
                channel.as_str()
            ),
        )
    }

    fn network_unreachable(channel: UpdateChannel) -> Self {
        Self::new(
            UpdateErrorCode::NetworkUnreachable,
            format!(
                "Podium could not reach the {} update channel.",
                channel.as_str()
            ),
        )
    }

    fn update_check_failed(channel: UpdateChannel) -> Self {
        Self::new(
            UpdateErrorCode::UpdateCheckFailed,
            format!(
                "Podium could not read release information from the {} channel.",
                channel.as_str()
            ),
        )
    }

    fn download_failed() -> Self {
        Self::new(
            UpdateErrorCode::DownloadFailed,
            "Podium could not download the desktop update.",
        )
    }

    fn artifact_unreachable(address: &str) -> Self {
        Self::new(
            UpdateErrorCode::ArtifactUnreachable,
            format!(
                "This machine cannot reach the artifact address published for this update: {address}"
            ),
        )
    }

    fn signature_invalid() -> Self {
        Self::new(
            UpdateErrorCode::SignatureInvalid,
            "The desktop update could not be verified.",
        )
    }

    #[cfg(any(target_os = "macos", test))]
    fn running_from_disk_image() -> Self {
        Self::new(
            UpdateErrorCode::RunningFromDiskImage,
            "Podium is running from its disk image. Move Podium to your Applications folder, open it from there, and try again.",
        )
    }

    fn cross_device_install() -> Self {
        Self::new(
            UpdateErrorCode::CrossDeviceInstall,
            "Podium cannot update from its current location because the replacement is on another volume. Move Podium to your Applications folder, open it from there, and try again.",
        )
    }

    fn read_only_install_location() -> Self {
        Self::new(
            UpdateErrorCode::ReadOnlyInstallLocation,
            "Podium cannot update from its current read-only location. Move Podium to your Applications folder, open it from there, and try again.",
        )
    }

    fn install_failed() -> Self {
        Self::new(
            UpdateErrorCode::InstallFailed,
            "Podium could not install the desktop update.",
        )
    }

    fn no_update_available() -> Self {
        Self::new(
            UpdateErrorCode::NoUpdateAvailable,
            "No desktop update is available.",
        )
    }

    fn update_target_changed(expected: &str, available: &str) -> Self {
        Self::new(
            UpdateErrorCode::UpdateTargetChanged,
            format!(
                "The update changed from {expected} to {available} while this operation was running. Check again before installing; nothing was downloaded or installed."
            ),
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum UpdatePhase {
    Downloading,
    Installing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub struct UpdateProgress {
    pub phase: UpdatePhase,
    pub received: u64,
    pub total: Option<u64>,
    pub percent: Option<u8>,
}

#[derive(Debug, Default)]
struct ProgressState {
    received: u64,
    total: Option<u64>,
    last_emitted_at_ms: Option<u64>,
    last_percent: Option<u8>,
}

/// Bound progress traffic while still surfacing meaningful jumps immediately.
/// Unknown totals have no percentage signal and therefore emit on elapsed time only.
pub fn should_emit_progress(
    last_emitted_at_ms: Option<u64>,
    last_percent: Option<u8>,
    now_ms: u64,
    percent: Option<u8>,
) -> bool {
    let Some(last_emitted_at_ms) = last_emitted_at_ms else {
        return true;
    };
    let time_elapsed = now_ms.saturating_sub(last_emitted_at_ms) >= PROGRESS_INTERVAL_MS;
    let percent_advanced = match (last_percent, percent) {
        (Some(previous), Some(current)) => {
            current.saturating_sub(previous) >= PROGRESS_PERCENT_STEP
        }
        _ => false,
    };
    time_elapsed || percent_advanced
}

pub fn progress_percent(received: u64, total: Option<u64>) -> Option<u8> {
    let total = total.filter(|total| *total > 0)?;
    Some(received.saturating_mul(100).checked_div(total)?.min(100) as u8)
}

/// Resolve one updater authority everywhere. Precedence is the explicit bridge argument, then the
/// persisted user choice, then the channel stamped into the installed build.
pub fn resolve_update_channel(
    argument: Option<UpdateChannel>,
    persisted: Option<UpdateChannel>,
    build: UpdateChannel,
) -> UpdateChannel {
    argument.or(persisted).unwrap_or(build)
}

/// The feed a channel is read from, given the server this machine belongs to. Only a source
/// server publishes a dev feed, and hosted Podium is none: a machine that moved there kept `dev`
/// and the feed address of the server it left, so its app never found an update again.
pub fn channel_for_server(channel: UpdateChannel, server_url: Option<&str>) -> UpdateChannel {
    match channel {
        UpdateChannel::Dev if server_url.is_some_and(crate::bootstrap::hosted_server) => {
            UpdateChannel::Stable
        }
        channel => channel,
    }
}

pub fn should_install_native_update(update_available: bool, confirmed: bool) -> bool {
    update_available && confirmed
}

/// Resolve the production static manifest for the persisted release channel.
pub fn endpoint_for_channel(
    channel: UpdateChannel,
    dev_endpoint: Option<&str>,
) -> Result<String, UpdateError> {
    match channel {
        UpdateChannel::Dev => dev_endpoint
            .map(str::trim)
            .filter(|endpoint| !endpoint.is_empty())
            .map(str::to_string)
            .ok_or_else(UpdateError::updater_unavailable),
        UpdateChannel::Stable | UpdateChannel::Edge => release_origins::endpoints(channel.as_str())
            .into_iter()
            .next()
            .ok_or_else(UpdateError::updater_unavailable),
    }
}

/// Convert the bridge's explicit channel name into the shell's production feed.
/// Unknown values fail closed instead of selecting an arbitrary release channel.
pub fn channel_from_name(channel: &str) -> Result<UpdateChannel, UpdateError> {
    match channel {
        "dev" => Ok(UpdateChannel::Dev),
        "stable" => Ok(UpdateChannel::Stable),
        "edge" => Ok(UpdateChannel::Edge),
        _ => {
            log::error!("unsupported desktop update channel: {channel}");
            Err(UpdateError::invalid_update_channel())
        }
    }
}

/// The structured update metadata returned to the webview. Notes are descriptive only;
/// `critical` is the policy bit and is never inferred from them.
#[derive(Debug, Clone, serde::Serialize)]
pub struct UpdateInfo {
    pub current_version: String,
    pub version: String,
    pub critical: bool,
    pub notes: Option<String>,
}

#[derive(Default)]
pub struct PendingUpdate {
    update: Mutex<Option<CheckedUpdate>>,
}

struct CheckedUpdate {
    channel: UpdateChannel,
    update: Update,
}

fn parse_updater_endpoint(endpoint: &str) -> Result<tauri::Url, UpdateError> {
    tauri::Url::parse(endpoint).map_err(|error| {
        log::error!("invalid updater endpoint: {error}");
        UpdateError::updater_unavailable()
    })
}

/// Compare native update versions with Podium's channel ordering.
///
/// Tauri's updater defaults to ordinary SemVer, where `0.1.1-dev.6` sorts
/// below `0.1.1-edge.2` alphabetically. Podium deliberately gives `dev` a
/// higher tier than `edge`, and the web updater already uses that rule. The
/// native shell must use the same ordering or a freshly published dev build
/// never reaches Restart Podium on an edge install.
fn compare_podium_versions(candidate: &Version, current: &Version) -> VersionOrdering {
    for (candidate_core, current_core) in [
        (candidate.major, current.major),
        (candidate.minor, current.minor),
        (candidate.patch, current.patch),
    ] {
        let order = candidate_core.cmp(&current_core);
        if order != VersionOrdering::Equal {
            return order;
        }
    }

    let candidate_pre = candidate.pre.as_str();
    let current_pre = current.pre.as_str();
    if candidate_pre.is_empty() || current_pre.is_empty() {
        return match (candidate_pre.is_empty(), current_pre.is_empty()) {
            (true, true) => VersionOrdering::Equal,
            (true, false) => VersionOrdering::Greater,
            (false, true) => VersionOrdering::Less,
            (false, false) => unreachable!(),
        };
    }

    let candidate_ids: Vec<&str> = candidate_pre.split('.').collect();
    let current_ids: Vec<&str> = current_pre.split('.').collect();
    for (candidate_id, current_id) in candidate_ids.iter().zip(current_ids.iter()) {
        if candidate_id == current_id {
            continue;
        }
        let candidate_numeric = candidate_id.bytes().all(|byte| byte.is_ascii_digit());
        let current_numeric = current_id.bytes().all(|byte| byte.is_ascii_digit());
        if candidate_numeric != current_numeric {
            return if candidate_numeric {
                VersionOrdering::Less
            } else {
                VersionOrdering::Greater
            };
        }
        if candidate_numeric {
            let candidate_digits = candidate_id.trim_start_matches('0');
            let current_digits = current_id.trim_start_matches('0');
            let candidate_digits = if candidate_digits.is_empty() {
                "0"
            } else {
                candidate_digits
            };
            let current_digits = if current_digits.is_empty() {
                "0"
            } else {
                current_digits
            };
            let order = candidate_digits
                .len()
                .cmp(&current_digits.len())
                .then_with(|| candidate_digits.cmp(current_digits));
            if order != VersionOrdering::Equal {
                return order;
            }
            continue;
        }

        let candidate_rank = match *candidate_id {
            "dev" => 2,
            "edge" => 1,
            _ => 0,
        };
        let current_rank = match *current_id {
            "dev" => 2,
            "edge" => 1,
            _ => 0,
        };
        let order = candidate_rank
            .cmp(&current_rank)
            .then_with(|| candidate_id.cmp(current_id));
        if order != VersionOrdering::Equal {
            return order;
        }
    }
    candidate_ids.len().cmp(&current_ids.len())
}

fn native_version_is_newer(current: Version, remote: RemoteRelease) -> bool {
    compare_podium_versions(&remote.version, &current) == VersionOrdering::Greater
}
fn updater_for_channel(
    app: &AppHandle,
    channel: UpdateChannel,
) -> Result<tauri_plugin_updater::Updater, UpdateError> {
    let config = read_config();
    let channel = channel_for_server(channel, config.server_url.as_deref());
    let endpoints = if channel == UpdateChannel::Dev {
        vec![endpoint_for_channel(
            channel,
            config.update_feed_endpoint.as_deref(),
        )?]
    } else {
        release_origins::endpoints(channel.as_str())
    };
    let endpoints = endpoints
        .iter()
        .map(|endpoint| parse_updater_endpoint(endpoint))
        .collect::<Result<Vec<_>, _>>()?;
    app.updater_builder()
        .version_comparator(native_version_is_newer)
        .timeout(Duration::from_secs(5))
        .manifest_transform(|endpoint, raw| {
            release_origins::bind_manifest(endpoint, raw).map_err(|message| {
                tauri_plugin_updater::Error::Io(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    message,
                ))
            })
        })
        .configure_client(|client| client.redirect(release_origins::redirect_policy()))
        .endpoints(endpoints)
        .and_then(|builder| builder.build())
        .map_err(|error| {
            log::error!("updater unavailable: {error}");
            UpdateError::updater_unavailable()
        })
}

/// Classify failures while asking a channel for its manifest. The updater crate reports a
/// non-successful endpoint (including the production feed's observed 404) as ReleaseNotFound;
/// transport failures remain distinct from a response that cannot be interpreted.
fn check_error(error: &tauri_plugin_updater::Error, channel: UpdateChannel) -> UpdateError {
    let public = match error {
        tauri_plugin_updater::Error::ReleaseNotFound => UpdateError::no_release_on_channel(channel),
        tauri_plugin_updater::Error::Reqwest(error) if !error.is_decode() => {
            UpdateError::network_unreachable(channel)
        }
        tauri_plugin_updater::Error::Network(_) => UpdateError::network_unreachable(channel),
        _ => UpdateError::update_check_failed(channel),
    };
    log::error!(
        "desktop update check failed for {}: {error}",
        channel.as_str()
    );
    public
}

fn public_download_address(url: &tauri::Url) -> String {
    let mut public = url.clone();
    let _ = public.set_username("");
    let _ = public.set_password(None);
    public.set_query(None);
    public.set_fragment(None);
    public.to_string()
}

fn artifact_address_is_unreachable(error: &tauri_plugin_updater::Error) -> bool {
    match error {
        tauri_plugin_updater::Error::Reqwest(error) => error.is_connect(),
        tauri_plugin_updater::Error::Network(message) => {
            let normalized = message.to_ascii_lowercase();
            normalized.contains("unable to connect")
                || normalized.contains("access the url")
                || normalized.contains("econnrefused")
                || normalized.contains("enotfound")
        }
        _ => false,
    }
}

fn classify_update_error(
    error: &tauri_plugin_updater::Error,
    download_url: Option<&tauri::Url>,
) -> UpdateError {
    match error {
        tauri_plugin_updater::Error::Minisign(_)
        | tauri_plugin_updater::Error::Base64(_)
        | tauri_plugin_updater::Error::SignatureUtf8(_) => UpdateError::signature_invalid(),
        _ if artifact_address_is_unreachable(error) && download_url.is_some() => {
            UpdateError::artifact_unreachable(&public_download_address(
                download_url.expect("guarded above"),
            ))
        }
        tauri_plugin_updater::Error::Reqwest(_) | tauri_plugin_updater::Error::Network(_) => {
            UpdateError::download_failed()
        }
        tauri_plugin_updater::Error::Io(error)
            if error.kind() == std::io::ErrorKind::CrossesDevices =>
        {
            UpdateError::cross_device_install()
        }
        tauri_plugin_updater::Error::Io(error)
            if error.kind() == std::io::ErrorKind::ReadOnlyFilesystem =>
        {
            UpdateError::read_only_install_location()
        }
        _ => UpdateError::install_failed(),
    }
}

fn update_error_diagnostic(error: &tauri_plugin_updater::Error) -> String {
    format!("desktop update failed: {error}")
}

fn update_error(
    error: &tauri_plugin_updater::Error,
    download_url: Option<&tauri::Url>,
) -> UpdateError {
    let public = classify_update_error(error, download_url);
    log::error!("{}", update_error_diagnostic(error));
    public
}

/// Refuse a location that cannot be replaced before updater I/O begins. The volume probe is
/// injected so the read-only case remains hermetic on non-macOS CI.
#[cfg(any(target_os = "macos", test))]
fn begin_install_from_location<T>(
    bundle_path: &Path,
    volume_is_read_only: impl FnOnce(&Path) -> std::io::Result<bool>,
    begin_download: impl FnOnce() -> T,
) -> Result<T, UpdateError> {
    let read_only = match volume_is_read_only(bundle_path) {
        Ok(read_only) => read_only,
        Err(error) => {
            log::warn!(
                "could not inspect desktop install volume at {}: {error}",
                bundle_path.display()
            );
            false
        }
    };
    if bundle_path.starts_with("/Volumes") || read_only {
        return Err(UpdateError::running_from_disk_image());
    }
    Ok(begin_download())
}

#[cfg(target_os = "macos")]
fn volume_is_read_only(path: &Path) -> std::io::Result<bool> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let path = CString::new(path.as_os_str().as_bytes()).map_err(|_| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "install path contains a null byte",
        )
    })?;
    let mut filesystem = std::mem::MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: path is a live C string and filesystem has enough writable memory.
    if unsafe { libc::statfs(path.as_ptr(), filesystem.as_mut_ptr()) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: statfs returned success and initialized the output structure.
    let filesystem = unsafe { filesystem.assume_init() };
    Ok(filesystem.f_flags & libc::MNT_RDONLY as u32 != 0)
}

#[cfg(target_os = "macos")]
fn begin_install_for_app<T>(
    app: &AppHandle,
    begin_download: impl FnOnce() -> T,
) -> Result<T, UpdateError> {
    let bundle_path = app.path().resource_dir().map_err(|error| {
        log::error!("could not resolve desktop bundle path before updating: {error}");
        UpdateError::install_failed()
    })?;
    begin_install_from_location(&bundle_path, volume_is_read_only, begin_download)
}

#[cfg(not(target_os = "macos"))]
fn begin_install_for_app<T>(
    _app: &AppHandle,
    begin_download: impl FnOnce() -> T,
) -> Result<T, UpdateError> {
    Ok(begin_download())
}

fn progress_after_chunk(
    state: &mut ProgressState,
    chunk: usize,
    total: Option<u64>,
    now_ms: u64,
) -> Option<UpdateProgress> {
    state.received = state.received.saturating_add(chunk as u64);
    state.total = total;
    let percent = progress_percent(state.received, total);
    if !should_emit_progress(
        state.last_emitted_at_ms,
        state.last_percent,
        now_ms,
        percent,
    ) {
        return None;
    }
    state.last_emitted_at_ms = Some(now_ms);
    state.last_percent = percent;
    Some(UpdateProgress {
        phase: UpdatePhase::Downloading,
        received: state.received,
        total,
        percent,
    })
}

// Socket operations must yield: startup recovery can be waiting on a stale endpoint
// while the shell exits or the parent spends minutes bringing its daemon online.
async fn supervisor_control(
    path: &str,
    body: Option<&serde_json::Value>,
) -> Result<serde_json::Value, UpdateError> {
    supervisor_control_at(&crate::bootstrap::state_dir().join("runtime"), path, body).await
}

async fn supervisor_control_at(
    runtime: &std::path::Path,
    path: &str,
    body: Option<&serde_json::Value>,
) -> Result<serde_json::Value, UpdateError> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    // Re-read on every attempt. A dead parent leaves its endpoint behind; its
    // successor publishes a different PID, socket and authentication token.
    let request = async {
        let endpoint: serde_json::Value = serde_json::from_slice(
            &std::fs::read(runtime.join("machine-update-control.json"))
                .map_err(|_| UpdateError::updater_unavailable())?,
        )
        .map_err(|_| UpdateError::updater_unavailable())?;
        let socket = endpoint["socketPath"]
            .as_str()
            .ok_or_else(UpdateError::updater_unavailable)?;
        let token = endpoint["token"]
            .as_str()
            .ok_or_else(UpdateError::updater_unavailable)?;
        #[cfg(unix)]
        let mut stream = tokio::net::UnixStream::connect(socket)
            .await
            .map_err(|_| UpdateError::updater_unavailable())?;
        #[cfg(windows)]
        let mut stream = tokio::net::windows::named_pipe::ClientOptions::new()
            .open(socket)
            .map_err(|_| UpdateError::updater_unavailable())?;
        let payload = body.map(|value| value.to_string()).unwrap_or_default();
        let method = if body.is_some() { "POST" } else { "GET" };
        let request = format!("{method} {path} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}", payload.len());
        stream
            .write_all(request.as_bytes())
            .await
            .map_err(|_| UpdateError::updater_unavailable())?;
        let mut response = String::new();
        stream
            .read_to_string(&mut response)
            .await
            .map_err(|_| UpdateError::updater_unavailable())?;
        let (headers, data) = response
            .split_once("\r\n\r\n")
            .ok_or_else(UpdateError::updater_unavailable)?;
        if !headers.starts_with("HTTP/1.1 2") {
            return Err(UpdateError::new(UpdateErrorCode::InstallFailed, data));
        }
        serde_json::from_str(data).map_err(|_| UpdateError::updater_unavailable())
    };
    tokio::time::timeout(Duration::from_secs(30), request)
        .await
        .unwrap_or_else(|_| Err(UpdateError::updater_unavailable()))
}

static EXECUTING: AtomicBool = AtomicBool::new(false);
struct ExecutionGuard;
impl ExecutionGuard {
    fn acquire() -> Result<Self, UpdateError> {
        EXECUTING
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| Self)
            .map_err(|_| UpdateError::install_failed())
    }
}
impl Drop for ExecutionGuard {
    fn drop(&mut self) {
        EXECUTING.store(false, Ordering::Release);
    }
}

fn pending_native_update(state: &serde_json::Value) -> bool {
    state["grant"]["target"]["native"].is_object()
        && matches!(
            state["phase"].as_str(),
            Some("accepted" | "downloading" | "prepared" | "activating" | "restarting")
        )
}

// Less than the native adapter's ten-minute command budget, but comfortably
// beyond the parent's initial 60-second boot gate (including a long daemon boot).
const RECOVERY_READINESS_BUDGET: Duration = Duration::from_secs(9 * 60);

async fn wait_for_recovery_supervisor(
    runtime: &std::path::Path,
    grant: &serde_json::Value,
    budget: Duration,
) -> Result<bool, UpdateError> {
    wait_for_recovery_status(grant, budget, || {
        supervisor_control_at(runtime, "/status", None)
    })
    .await
}

async fn wait_for_recovery_status<F, Fut>(
    grant: &serde_json::Value,
    budget: Duration,
    mut probe: F,
) -> Result<bool, UpdateError>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<serde_json::Value, UpdateError>>,
{
    tokio::time::timeout(budget, async {
        let mut backoff = Duration::from_millis(250);
        loop {
            if let Ok(state) = probe().await {
                // A canceled, completed or superseded journal is final for this
                // recovery task. It must never mint another grant for that target.
                return pending_native_update(&state) && state["grant"] == *grant;
            }
            tokio::time::sleep(backoff).await;
            backoff = (backoff * 2).min(Duration::from_secs(5));
        }
    })
    .await
    .map_err(|_| {
        UpdateError::new(
            UpdateErrorCode::UpdaterUnavailable,
            "Native update recovery timed out waiting for its supervisor.",
        )
    })
}

async fn until_shutdown<T>(
    shutting_down: &AtomicBool,
    work: impl std::future::Future<Output = T>,
) -> Option<T> {
    tokio::pin!(work);
    loop {
        if shutting_down.load(Ordering::Acquire) {
            return None;
        }
        tokio::select! {
            result = &mut work => return Some(result),
            _ = tokio::time::sleep(Duration::from_millis(100)) => {},
        }
    }
}

// This is an authorized-artifact receipt, not a success flag. Some platform
// installers terminate the old shell inside install(); only a successor whose
// actual package version matches may use it as the artifact witness.
async fn persist_native_receipt(
    runtime: &std::path::Path,
    version: &str,
) -> Result<(), UpdateError> {
    use std::io::Write;
    let state = supervisor_control("/status", None).await?;
    let receipt = serde_json::json!({ "version": version, "digest": state["prepared"]["digest"] });
    let path = runtime.join("native-installed.json");
    let pending = runtime.join("native-installed.json.pending");
    (|| -> std::io::Result<()> {
        let mut file = std::fs::File::create(&pending)?;
        file.write_all(receipt.to_string().as_bytes())?;
        file.sync_all()?;
        std::fs::rename(pending, path)?;
        #[cfg(unix)]
        std::fs::File::open(runtime)?.sync_all()?;
        Ok(())
    })()
    .map_err(|_| UpdateError::install_failed())
}

pub fn native_installed_digest() -> Option<String> {
    let value: serde_json::Value = serde_json::from_slice(
        &std::fs::read(crate::bootstrap::state_dir().join("runtime/native-installed.json")).ok()?,
    )
    .ok()?;
    if value["version"].as_str()? != crate::version::APP_VERSION {
        return None;
    }
    value["digest"].as_str().map(str::to_string)
}

async fn download_and_install_with_progress<F>(
    app: &AppHandle,
    update: &Update,
    channel: UpdateChannel,
    report: F,
) -> Result<(), UpdateError>
where
    F: Fn(UpdateProgress) + Clone,
{
    let guard = ExecutionGuard::acquire()?;
    execute_native_update(app, update, channel, report, None, guard).await
}

async fn execute_native_update<F>(
    app: &AppHandle,
    update: &Update,
    channel: UpdateChannel,
    report: F,
    recovery_grant: Option<&serde_json::Value>,
    _guard: ExecutionGuard,
) -> Result<(), UpdateError>
where
    F: Fn(UpdateProgress) + Clone,
{
    let runtime = crate::bootstrap::state_dir().join("runtime");
    let artifact = runtime.join("native-update-artifact");
    let started = Instant::now();
    let native = serde_json::json!({ "url": update.download_url.as_str(), "signature": update.signature, "version": update.version, "channel": channel.as_str() });
    let grant = recovery_grant.cloned().unwrap_or_else(|| {
        let issued_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let grant_id = format!("native-{}-{issued_at}", std::process::id());
        serde_json::json!({
            "type": "updateGrant", "grantId": grant_id, "issuedAt": issued_at,
            "target": { "version": update.version, "critical": false,
                "native": native,
                "artifacts": { "desktop": { "delivery": "feed", "platforms": {
                    "native": { "url": update.download_url.as_str(), "signature": update.signature, "digest": "native-signature-verified" }
                } } }
            }
        })
    });
    let previous = supervisor_control("/status", None).await?;
    let resuming = previous["grant"]["target"]["native"] == native
        && matches!(
            previous["phase"].as_str(),
            Some("accepted" | "downloading" | "prepared" | "activating" | "restarting")
        );
    if let Some(expected) = recovery_grant {
        if !pending_native_update(&previous) || previous["grant"] != *expected {
            return Ok(());
        }
        if !resuming {
            return Err(UpdateError::install_failed());
        }
    }
    if !resuming {
        if pending_native_update(&previous) {
            return Err(UpdateError::install_failed());
        }
        supervisor_control("/grant", Some(&grant)).await?;
    }
    let active_grant = if resuming { &previous["grant"] } else { &grant };
    let mut downloaded: Option<Vec<u8>> = None;
    loop {
        let command = supervisor_control("/native/work", None).await?;
        if command.is_null() {
            let state = supervisor_control("/status", None).await?;
            if state["grant"] != *active_grant {
                return Err(UpdateError::install_failed());
            }
            if state["phase"].as_str() == Some("current") {
                return Ok(());
            }
            if matches!(
                state["phase"].as_str(),
                Some("rejected" | "stuck" | "canceled")
            ) {
                return Err(UpdateError::new(
                    UpdateErrorCode::InstallFailed,
                    state["detail"]
                        .as_str()
                        .unwrap_or("Supervisor update failed."),
                ));
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            continue;
        }
        if command["grant"] != *active_grant {
            return Err(UpdateError::update_target_changed(
                &update.version,
                command["grant"]["target"]["version"]
                    .as_str()
                    .unwrap_or("unknown"),
            ));
        }
        let id = command["id"]
            .as_str()
            .ok_or_else(UpdateError::updater_unavailable)?;
        let outcome: Result<(), UpdateError> = match command["kind"].as_str() {
            Some("prepare") => {
                let state = Arc::new(Mutex::new(ProgressState::default()));
                let chunk_state = state.clone();
                let chunk_report = report.clone();
                let download = begin_install_for_app(app, || {
                    update.download(
                        move |chunk, total| {
                            let now_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
                            if let Some(progress) = chunk_state.lock().ok().and_then(|mut state| {
                                progress_after_chunk(&mut state, chunk, total, now_ms)
                            }) {
                                chunk_report(progress);
                            }
                        },
                        || {},
                    )
                })?;
                tokio::pin!(download);
                let mut cancellation_poll =
                    tokio::time::interval(std::time::Duration::from_millis(100));
                let mut reported_percent = None;
                let bytes = loop {
                    tokio::select! {
                        result = &mut download => break result.map_err(|error| update_error(&error, Some(&update.download_url))),
                        _ = cancellation_poll.tick() => {
                            let current = supervisor_control("/native/work", None).await?;
                            if current["id"].as_str() != Some(id) { break Err(UpdateError::new(UpdateErrorCode::InstallFailed, "Native update canceled before activation.")); }
                            let percent = state.lock().ok().and_then(|state| state.last_percent);
                            if percent != reported_percent {
                                let _ = supervisor_control("/native/progress", Some(&serde_json::json!({ "id": id, "percent": percent }))).await;
                                reported_percent = percent;
                            }
                        }
                    }
                };
                match bytes {
                    Ok(bytes) => {
                        use std::io::Write;
                        let saved = (|| -> std::io::Result<()> {
                            let mut file = std::fs::File::create(&artifact)?;
                            file.write_all(&bytes)?;
                            file.sync_all()
                        })();
                        downloaded = Some(bytes);
                        saved.map_err(|_| UpdateError::install_failed())
                    }
                    Err(error) => Err(error),
                }
            }
            Some("activate") => {
                report(UpdateProgress {
                    phase: UpdatePhase::Installing,
                    received: downloaded.as_ref().map(|b| b.len() as u64).unwrap_or(0),
                    total: None,
                    percent: None,
                });
                let bytes = downloaded
                    .take()
                    .or_else(|| std::fs::read(&artifact).ok())
                    .ok_or_else(UpdateError::no_pending_update)?;
                persist_native_receipt(&runtime, &update.version).await?;
                update
                    .install(bytes)
                    .map_err(|error| update_error(&error, Some(&update.download_url)))
            }
            Some("restart") => {
                // Do not acknowledge restart in the old shell: only its successor can
                // confirm the running version and the supervisor's durable receipt.
                app.restart();
            }
            _ => Err(UpdateError::updater_unavailable()),
        };
        let result = match &outcome {
            Ok(()) => serde_json::json!({ "id": id }),
            Err(error) => serde_json::json!({ "id": id, "error": error.message }),
        };
        supervisor_control("/native/result", Some(&result)).await?;
        outcome?;
    }
}

/// Resume only the durable exact target with the configured native verifier.
/// Rolling-feed availability and discovery ordering are not recovery authority.
pub fn start_supervisor_recovery(app: AppHandle, shutting_down: Arc<AtomicBool>) {
    let runtime = crate::bootstrap::state_dir().join("runtime");
    let state: serde_json::Value = match std::fs::read(runtime.join("machine-update.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
    {
        Some(value) if pending_native_update(&value) => value,
        _ => return,
    };
    // Reserve synchronously during setup, before either the page or native
    // fallback can install. The guard spans readiness and the command loop.
    let Ok(guard) = ExecutionGuard::acquire() else {
        return;
    };
    tauri::async_runtime::spawn(async move {
        let work = async {
            if wait_for_recovery_supervisor(&runtime, &state["grant"], RECOVERY_READINESS_BUDGET)
                .await?
            {
                resume_supervisor_update(&app, &state, guard).await?;
            }
            Ok::<(), UpdateError>(())
        };
        match until_shutdown(&shutting_down, work).await {
            Some(Err(error)) => log::error!("native supervisor recovery: {}", error.message),
            None => log::info!("native supervisor recovery stopped with shell shutdown"),
            _ => {}
        }
    });
}

async fn resume_supervisor_update(
    app: &AppHandle,
    state: &serde_json::Value,
    guard: ExecutionGuard,
) -> Result<(), UpdateError> {
    let native = &state["grant"]["target"]["native"];
    let Some(version) = native["version"].as_str() else {
        return Ok(());
    };
    if version == app.package_info().version.to_string() && native_installed_digest().is_some() {
        return Ok(());
    }
    let Some(channel_name) = native["channel"].as_str() else {
        return Ok(());
    };
    let Ok(channel) = channel_from_name(channel_name) else {
        return Ok(());
    };
    // Recovery has all release metadata in the durable grant. Building the plugin
    // directly also avoids depending on the current rolling-feed configuration.
    let Ok(updater) = app.updater_builder().build() else {
        return Ok(());
    };
    let Some(url) = native["url"].as_str() else {
        return Ok(());
    };
    let Some(signature) = native["signature"].as_str() else {
        return Ok(());
    };
    let update = match updater.update_from_release(serde_json::json!({
        "version": version,
        "url": url,
        "signature": signature,
    })) {
        Ok(update) => update,
        Err(error) => {
            log::error!("native recovery target is invalid: {error}");
            return Ok(());
        }
    };
    let progress_app = app.clone();
    execute_native_update(
        app,
        &update,
        channel,
        move |progress| emit_update_progress(&progress_app, progress),
        Some(&state["grant"]),
        guard,
    )
    .await
}

fn emit_update_progress(app: &AppHandle, progress: UpdateProgress) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if let Err(error) = window.emit(UPDATE_PROGRESS_EVENT, progress) {
        log::warn!("could not emit desktop update progress: {error}");
    }
}

pub fn native_progress_title(progress: UpdateProgress) -> String {
    match (progress.phase, progress.percent) {
        (UpdatePhase::Downloading, Some(percent)) => {
            format!("Podium — Downloading update ({percent}%)")
        }
        (UpdatePhase::Downloading, None) => {
            format!("Podium — Downloading update ({} bytes)", progress.received)
        }
        (UpdatePhase::Installing, _) => "Podium — Installing update".to_string(),
    }
}

fn set_native_progress_title(app: &AppHandle, progress: UpdateProgress) {
    if let Some(window) = app.get_webview_window("main") {
        if let Err(error) = window.set_title(&native_progress_title(progress)) {
            log::warn!("could not update desktop window title: {error}");
        }
    }
}

fn update_info(update: &Update) -> UpdateInfo {
    UpdateInfo {
        current_version: update.current_version.clone(),
        version: update.version.clone(),
        critical: is_critical_update(&update.raw_json, update.body.as_deref()),
        notes: update.body.clone(),
    }
}

fn refuse_target_drift(expected: Option<&str>, available: &str) -> Result<(), UpdateError> {
    match expected {
        Some(expected) if expected != available => {
            Err(UpdateError::update_target_changed(expected, available))
        }
        _ => Ok(()),
    }
}

/// Production auto-update is deliberately absent from debug/`tauri dev` builds.
/// Development is not a third release channel.
pub const fn production_auto_update_enabled(debug_build: bool) -> bool {
    !debug_build
}

/// How long the shell waits for its page to say "I own updates" before showing
/// the native dialog itself. Generous on purpose: in remote mode the page is
/// fetched from another host, and a short window would race a page that was about
/// to render its own dialog, showing the user two prompts for one fact.
pub const OWNERSHIP_GRACE_MS: u64 = 8_000;

/// The shell steps in only when nobody claimed the job and the grace window has
/// passed. A page that claimed ownership keeps it forever: the shell never
/// second-guesses a live page.
pub fn should_show_native_dialog(claimed: bool, elapsed_ms: u64, grace_ms: u64) -> bool {
    !claimed && elapsed_ms > grace_ms
}

// `feed_endpoint`, which templated an updater base URL into
// `<base>/update/{{target}}/{{arch}}/{{current_version}}`, was removed in
// POD-2106. It read as production configuration and was not: the shipped
// endpoint is the static GitHub asset in `tauri.conf.json`, and the only thing
// that ever wanted the templated shape — `apps/desktop/scripts/verify-update.sh`
// — writes it into a throwaway config itself, in node, without asking Rust.
// Its two tests therefore asserted a string against itself. If a pluggable base
// is ever needed again, it belongs next to a caller that has one.

/// Whether this release is FORCED, read from the manifest's structured field.
///
/// Deliberately not parsed out of the release notes. Policy that lives in prose
/// can be changed by anyone reflowing a changelog, in either direction, silently.
/// `raw_json` carries the manifest verbatim, so the flag the release process set
/// is the flag we read.
///
/// Fails toward NOT critical: a malformed or absent field must never produce a
/// non-dismissible dialog the user has no way out of.
pub fn is_critical_update(raw: &serde_json::Value, _body: Option<&str>) -> bool {
    raw.get("critical")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false)
}

/// The page calls this as soon as it mounts the shared update dialog. The shell's
/// fallback timer reads the same flag and never needs the page to perform an update.
#[tauri::command]
pub fn claim_update_ownership(ownership: State<'_, UpdateOwnership>) -> Result<(), String> {
    ownership.claim();
    Ok(())
}

/// Keep the shell's native fallback on the same production feed the user chose in the app.
#[tauri::command]
pub fn set_update_channel(channel: String, endpoint: Option<String>) -> Result<(), String> {
    let channel = channel_from_name(&channel)
        .map_err(|_| "unsupported desktop update channel".to_string())?;
    write_update_channel(channel, endpoint.as_deref())
}

/// Check a production feed and retain the signed update for a later install command.
#[tauri::command]
pub async fn check_update(
    app: AppHandle,
    channel: String,
    pending: State<'_, PendingUpdate>,
) -> Result<Option<UpdateInfo>, UpdateError> {
    {
        let mut slot = pending
            .update
            .lock()
            .map_err(|_| UpdateError::no_pending_update())?;
        *slot = None;
    }

    if !production_auto_update_enabled(cfg!(debug_assertions)) {
        return Err(UpdateError::debug_build());
    }

    begin_install_for_app(&app, || ())?;

    let channel = channel_from_name(&channel)?;
    let updater = updater_for_channel(&app, channel)?;
    let update = updater
        .check()
        .await
        .map_err(|error| check_error(&error, channel))?;

    match update {
        Some(update) => {
            let info = update_info(&update);
            let mut slot = pending
                .update
                .lock()
                .map_err(|_| UpdateError::no_pending_update())?;
            *slot = Some(CheckedUpdate { channel, update });
            Ok(Some(info))
        }
        None => Ok(None),
    }
}

/// Install the last checked update. If the page skipped the check, re-check the
/// page-supplied channel; shell config is never consulted on the bridge path.
#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    channel: Option<String>,
    expected_version: Option<String>,
    pending: State<'_, PendingUpdate>,
) -> Result<(), UpdateError> {
    if !production_auto_update_enabled(cfg!(debug_assertions)) {
        return Err(UpdateError::debug_build());
    }

    begin_install_for_app(&app, || ())?;

    let argument_channel = channel.as_deref().map(channel_from_name).transpose()?;
    let checked_update = {
        let mut slot = pending
            .update
            .lock()
            .map_err(|_| UpdateError::no_pending_update())?;
        slot.take()
    };
    let pending_channel = checked_update.as_ref().map(|checked| checked.channel);
    let channel = match (argument_channel, pending_channel) {
        (Some(argument), _) => argument,
        (None, Some(pending)) => pending,
        (None, None) => return Err(UpdateError::no_pending_update()),
    };
    let update = match checked_update {
        Some(checked) if checked.channel == channel => checked.update,
        Some(_) | None => {
            let updater = updater_for_channel(&app, channel)?;
            updater
                .check()
                .await
                .map_err(|error| check_error(&error, channel))?
                .ok_or_else(UpdateError::no_update_available)?
        }
    };
    refuse_target_drift(expected_version.as_deref(), &update.version)?;

    let progress_app = app.clone();
    download_and_install_with_progress(&app, &update, channel, move |progress| {
        emit_update_progress(&progress_app, progress);
    })
    .await?;
    // Diverges: the process is replaced, this promise is dropped unresolved
    // along with everything else, and there is no failure for this side to
    // return. A settled `installUpdate` on the page therefore MEANS the restart
    // did not happen, which is where `restart-failed` is produced (POD-2188).
    app.restart();
}

/// When the page does not claim update ownership, check the configured channel and
/// offer a minimal native install path. Network failures remain non-fatal at launch.
pub async fn check_and_prompt_update(app: AppHandle, persisted_channel: Option<UpdateChannel>) {
    if !production_auto_update_enabled(cfg!(debug_assertions)) {
        log::info!("production auto-update disabled in debug builds");
        return;
    }

    if let Err(error) = begin_install_for_app(&app, || ()) {
        log::warn!("native desktop update unavailable: {}", error.message);
        return;
    }

    let channel = resolve_update_channel(None, persisted_channel, build_update_channel());
    let updater = match updater_for_channel(&app, channel) {
        Ok(updater) => updater,
        Err(error) => {
            log::warn!("native update check unavailable: {}", error.message);
            return;
        }
    };
    let update = match updater.check().await {
        Ok(Some(update)) => update,
        Ok(None) => return,
        Err(error) => {
            log::warn!("native update check failed: {error}");
            return;
        }
    };

    let test_autoconfirm = std::env::var("PODIUM_UPDATE_TEST_AUTOCONFIRM").as_deref() == Ok("1");
    let confirmed = test_autoconfirm
        || app
            .dialog()
            .message(format!(
                "Podium {} is available — install and restart?",
                update.version
            ))
            .title("Podium Update")
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Install and restart".to_string(),
                "Not now".to_string(),
            ))
            .blocking_show();
    if !should_install_native_update(true, confirmed) {
        log::info!("native desktop update declined");
        return;
    }

    let title_app = app.clone();
    if let Err(error) =
        download_and_install_with_progress(&app, &update, channel, move |progress| {
            set_native_progress_title(&title_app, progress);
        })
        .await
    {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.set_title("Podium");
        }
        log::error!("native desktop update failed: {}", error.message);
        return;
    }
    app.restart();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn managed_update_claim_does_not_signal_shutdown() {
        let app = tauri::test::mock_builder()
            .invoke_handler(tauri::generate_handler![claim_update_ownership])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("build the Tauri test app");
        let shutting_down = Arc::new(AtomicBool::new(false));
        assert!(app.manage(shutting_down.clone()));
        // Match production registration order: shutdown first, page ownership second.
        let ownership_registered = app.manage(UpdateOwnership::default());
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("build the test webview");

        tauri::test::assert_ipc_response(
            &window,
            tauri::webview::InvokeRequest {
                cmd: "claim_update_ownership".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: if cfg!(windows) {
                    "http://tauri.localhost"
                } else {
                    "tauri://localhost"
                }
                .parse()
                .unwrap(),
                body: tauri::ipc::InvokeBody::default(),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
            Ok::<(), ()>(()),
        );

        assert!(
            !shutting_down.load(Ordering::Acquire),
            "claiming the page update dialog must not signal shell shutdown"
        );
        assert!(
            ownership_registered,
            "shutdown and update ownership must both be managed"
        );
    }

    #[test]
    fn managed_update_claim_suppresses_native_dialogs_through_the_window_clone() {
        let app = tauri::test::mock_app();
        let shutting_down = Arc::new(AtomicBool::new(false));
        let ownership = UpdateOwnership::default();
        // The window timer receives its clone before the page mounts.
        let window_ownership = ownership.clone();
        assert!(app.manage(shutting_down.clone()));
        assert!(app.manage(ownership));
        assert!(should_show_native_dialog(
            window_ownership.is_claimed(),
            OWNERSHIP_GRACE_MS + 1,
            OWNERSHIP_GRACE_MS,
        ));

        // Remounts can claim again, and both claims belong to the same UI owner.
        for _ in 0..2 {
            claim_update_ownership(app.state()).expect("claim the page update dialog");
            assert!(window_ownership.is_claimed());
            assert!(!shutting_down.load(Ordering::Acquire));
            assert!(!should_show_native_dialog(
                window_ownership.is_claimed(),
                OWNERSHIP_GRACE_MS + 1,
                OWNERSHIP_GRACE_MS,
            ));
        }
    }

    #[test]
    fn managed_shell_shutdown_does_not_claim_update_ownership() {
        let app = tauri::test::mock_app();
        let shutting_down = Arc::new(AtomicBool::new(false));
        let ownership = UpdateOwnership::default();
        assert!(app.manage(shutting_down.clone()));
        assert!(app.manage(ownership.clone()));

        // Keep the existing quit API: shutdown is still the raw shared atomic.
        app.state::<Arc<AtomicBool>>()
            .store(true, Ordering::Release);

        assert!(shutting_down.load(Ordering::Acquire));
        assert!(!ownership.is_claimed());
    }

    fn recovery_state(phase: &str) -> serde_json::Value {
        serde_json::json!({ "phase": phase, "grant": {
            "grantId": "persisted", "issuedAt": 42,
            "target": { "version": "1.2.3", "native": {
                "version": "1.2.3", "channel": "dev", "url": "https://example.test/exact",
                "signature": "persisted-signature"
            }}
        }})
    }

    #[tokio::test(start_paused = true)]
    async fn recovery_waits_beyond_initial_daemon_boot_gate() {
        let state = recovery_state("downloading");
        let start = tokio::time::Instant::now();
        let mut attempts = 0;
        let ready = wait_for_recovery_status(&state["grant"], RECOVERY_READINESS_BUDGET, || {
            attempts += 1;
            std::future::ready(if start.elapsed() < Duration::from_secs(75) {
                Err(UpdateError::updater_unavailable())
            } else {
                Ok(state.clone())
            })
        })
        .await
        .unwrap();
        assert!(ready);
        assert!(start.elapsed() >= Duration::from_secs(75));
        assert!(start.elapsed() < Duration::from_secs(80));
        assert!(attempts < 25, "readiness must back off instead of spinning");
    }

    #[tokio::test(start_paused = true)]
    async fn recovery_deadline_cancels_a_hung_status_request() {
        let state = recovery_state("prepared");
        let start = tokio::time::Instant::now();
        let result = wait_for_recovery_status(&state["grant"], RECOVERY_READINESS_BUDGET, || {
            std::future::pending::<Result<serde_json::Value, UpdateError>>()
        })
        .await;
        assert_eq!(
            result.unwrap_err().code,
            UpdateErrorCode::UpdaterUnavailable
        );
        assert_eq!(start.elapsed(), RECOVERY_READINESS_BUDGET);
    }

    #[tokio::test(start_paused = true)]
    async fn recovery_stops_for_terminal_missing_or_superseded_grants() {
        let expected = recovery_state("accepted");
        let mut states = vec![serde_json::Value::Null];
        for phase in ["current", "canceled", "rejected", "stuck"] {
            states.push(recovery_state(phase));
        }
        let mut replaced = expected.clone();
        replaced["grant"]["grantId"] = "replacement-same-target".into();
        states.push(replaced);
        let mut changed = expected.clone();
        changed["grant"]["target"]["native"]["signature"] = "different".into();
        states.push(changed);
        for state in states {
            let mut calls = 0;
            assert!(!wait_for_recovery_status(
                &expected["grant"],
                RECOVERY_READINESS_BUDGET,
                || {
                    calls += 1;
                    std::future::ready(Ok(state.clone()))
                }
            )
            .await
            .unwrap());
            assert_eq!(calls, 1);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn recovery_shutdown_releases_exclusive_installer_while_waiting() {
        let shutting_down = AtomicBool::new(false);
        let guard = ExecutionGuard::acquire().unwrap();
        assert!(
            ExecutionGuard::acquire().is_err(),
            "ordinary installer must not steal recovery"
        );
        let work = async move {
            let _guard = guard;
            std::future::pending::<()>().await;
        };
        let stop = async {
            tokio::time::sleep(Duration::from_secs(1)).await;
            shutting_down.store(true, Ordering::Release);
        };
        let (result, ()) = tokio::join!(until_shutdown(&shutting_down, work), stop);
        assert!(result.is_none());
        assert!(ExecutionGuard::acquire().is_ok());
        let mut polled = false;
        assert!(until_shutdown(&shutting_down, async {
            polled = true;
        })
        .await
        .is_none());
        assert!(!polled, "termination must not start another request");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn recovery_rereads_stale_dead_parent_endpoint() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        struct Fixture(std::path::PathBuf);
        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let root = Fixture(std::env::temp_dir().join(format!(
                "native-recovery-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            )));
        std::fs::create_dir_all(&root.0).unwrap();
        let endpoint = root.0.join("machine-update-control.json");
        let socket = root.0.join("control.sock");
        assert!(supervisor_control_at(&root.0, "/status", None)
            .await
            .is_err());
        std::fs::write(
            &endpoint,
            serde_json::json!({
                "pid": 2147483647, "socketPath": root.0.join("dead.sock"), "token": "dead-token"
            })
            .to_string(),
        )
        .unwrap();
        let state = recovery_state("prepared");
        let publish = async {
            tokio::time::sleep(Duration::from_millis(300)).await;
            let listener = tokio::net::UnixListener::bind(&socket).unwrap();
            std::fs::write(
                &endpoint,
                serde_json::json!({
                    "pid": std::process::id(), "socketPath": socket, "token": "successor-token"
                })
                .to_string(),
            )
            .unwrap();
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = vec![0; 4096];
            let read = stream.read(&mut request).await.unwrap();
            let request = std::str::from_utf8(&request[..read]).unwrap();
            assert!(request.starts_with("GET /status HTTP/1.1"));
            assert!(request.contains("Authorization: Bearer successor-token"));
            let body = state.to_string();
            stream
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
        };
        let (result, ()) = tokio::join!(
            wait_for_recovery_supervisor(&root.0, &state["grant"], Duration::from_secs(5)),
            publish
        );
        assert!(result.unwrap());
    }

    #[test]
    fn critical_is_read_from_the_structured_field() {
        let json = serde_json::json!({ "version": "0.4.2", "critical": true });
        assert!(is_critical_update(&json, Some("ordinary notes")));
    }

    #[test]
    fn absent_critical_field_means_not_critical() {
        let json = serde_json::json!({ "version": "0.4.2" });
        assert!(!is_critical_update(&json, Some("notes")));
    }

    #[test]
    fn explicit_false_means_not_critical() {
        let json = serde_json::json!({ "version": "0.4.2", "critical": false });
        assert!(!is_critical_update(&json, None));
    }

    #[test]
    fn the_prose_marker_no_longer_forces_anything() {
        // Policy must not be parseable out of a changelog. An editor reflowing prose
        // must not be able to change whether an update is forced.
        let json = serde_json::json!({ "version": "0.4.2" });
        assert!(!is_critical_update(&json, Some("CRITICAL: security fix")));
    }

    #[test]
    fn a_non_boolean_critical_is_not_critical() {
        // Fail toward NOT forcing: a malformed manifest must not produce a
        // non-dismissible dialog the user cannot escape.
        let json = serde_json::json!({ "version": "0.4.2", "critical": "yes" });
        assert!(!is_critical_update(&json, None));
    }

    #[test]
    fn a_claiming_page_owns_the_dialog() {
        assert!(!should_show_native_dialog(
            true,
            100_000,
            OWNERSHIP_GRACE_MS
        ));
    }

    #[test]
    fn an_unclaimed_shell_falls_back_after_the_grace_window() {
        // The bundle failed to load, or the page is too old to know about the bridge.
        // Without this, a broken webview means no update path at all.
        assert!(should_show_native_dialog(
            false,
            OWNERSHIP_GRACE_MS + 1,
            OWNERSHIP_GRACE_MS
        ));
    }

    #[test]
    fn the_shell_waits_out_the_grace_window_before_stepping_in() {
        // A slow page must not race the native dialog and show two prompts.
        assert!(!should_show_native_dialog(false, 10, OWNERSHIP_GRACE_MS));
    }

    #[test]
    fn a_late_claim_still_wins_at_the_boundary() {
        assert!(!should_show_native_dialog(
            true,
            OWNERSHIP_GRACE_MS,
            OWNERSHIP_GRACE_MS
        ));
    }

    #[test]
    fn the_grace_window_is_generous_enough_for_a_remote_bundle() {
        // Remote mode fetches the page from another host. Too short a window shows a
        // native dialog over a page that was about to render its own.
        assert!(OWNERSHIP_GRACE_MS >= 5_000);
    }

    #[test]
    fn bridge_channel_names_select_only_production_channels() {
        assert_eq!(channel_from_name("dev"), Ok(UpdateChannel::Dev));
        assert_eq!(channel_from_name("stable"), Ok(UpdateChannel::Stable));
        assert_eq!(channel_from_name("edge"), Ok(UpdateChannel::Edge));
    }

    #[test]
    fn unknown_bridge_channel_is_rejected() {
        assert_eq!(
            channel_from_name("development"),
            Err(UpdateError::invalid_update_channel())
        );
    }

    #[test]
    fn every_configured_channel_has_a_usable_secure_manifest() {
        assert_eq!(
            endpoint_for_channel(UpdateChannel::Stable, None),
            Ok(release_origins::endpoints("stable")[0].clone())
        );
        assert_eq!(
            endpoint_for_channel(UpdateChannel::Edge, None),
            Ok(release_origins::endpoints("edge")[0].clone())
        );
        assert_eq!(
            endpoint_for_channel(
                UpdateChannel::Dev,
                Some("https://podium.test/updates/feed/dev/latest.json")
            ),
            Ok("https://podium.test/updates/feed/dev/latest.json".to_string())
        );
        for endpoint in [
            release_origins::endpoints("stable")[0].clone(),
            release_origins::endpoints("edge")[0].clone(),
            "https://podium.test/updates/feed/dev/latest.json".to_string(),
        ] {
            let parsed = tauri::Url::parse(&endpoint).expect("configured endpoint must be a URL");
            assert_eq!(parsed.scheme(), "https");
        }
        assert_eq!(
            endpoint_for_channel(UpdateChannel::Dev, None),
            Err(UpdateError::updater_unavailable())
        );
    }

    fn native_order(candidate: &str, current: &str) -> VersionOrdering {
        compare_podium_versions(
            &Version::parse(candidate).expect("candidate must parse"),
            &Version::parse(current).expect("current must parse"),
        )
    }

    #[test]
    fn native_order_matches_podium_dev_edge_tier() {
        assert_eq!(
            native_order("0.1.1-dev.6+34141d8", "0.1.1-edge.2"),
            VersionOrdering::Greater
        );
        assert_eq!(
            native_order("0.1.1-edge.2", "0.1.1-dev.6+34141d8"),
            VersionOrdering::Less
        );
    }

    #[test]
    fn native_order_keeps_stable_above_its_prereleases() {
        assert_eq!(
            native_order("0.1.1-dev.6+34141d8", "0.1.1"),
            VersionOrdering::Less
        );
        assert_eq!(
            native_order("0.1.2-dev.1+34141d8", "0.1.1"),
            VersionOrdering::Greater
        );
    }

    #[test]
    fn native_order_compares_numeric_prerelease_identifiers_numerically() {
        assert_eq!(
            native_order("0.1.1-dev.10+34141d8", "0.1.1-dev.9+1111111"),
            VersionOrdering::Greater
        );
    }
    #[test]
    fn debug_builds_never_enable_production_auto_update() {
        assert!(!production_auto_update_enabled(true));
        assert!(production_auto_update_enabled(false));
        assert!(
            cfg!(debug_assertions),
            "cargo test should exercise the debug guard"
        );
        assert!(!production_auto_update_enabled(cfg!(debug_assertions)));
    }

    #[test]
    fn progress_emits_initially_then_at_time_or_percent_thresholds() {
        assert!(should_emit_progress(None, None, 0, Some(1)));
        assert!(!should_emit_progress(Some(100), Some(10), 2_099, Some(14)));
        assert!(should_emit_progress(Some(100), Some(10), 2_100, Some(14)));
        assert!(should_emit_progress(Some(100), Some(10), 101, Some(15)));
    }

    #[test]
    fn unknown_total_reports_bytes_without_a_percent() {
        let mut state = ProgressState::default();
        let first = progress_after_chunk(&mut state, 512, None, 0).expect("initial event");
        assert_eq!(first.received, 512);
        assert_eq!(first.total, None);
        assert_eq!(first.percent, None);
        assert_eq!(progress_after_chunk(&mut state, 256, None, 1_999), None);
        let timed = progress_after_chunk(&mut state, 256, None, 2_000).expect("timed event");
        assert_eq!(timed.received, 1_024);
        assert_eq!(timed.percent, None);
        assert_eq!(progress_percent(512, Some(0)), None);
    }

    #[test]
    fn percentage_is_bounded_when_received_exceeds_total() {
        assert_eq!(progress_percent(125, Some(100)), Some(100));
    }

    #[test]
    fn every_error_code_has_a_stable_safe_shape() {
        let errors = [
            UpdateError::debug_build(),
            UpdateError::no_pending_update(),
            UpdateError::invalid_update_channel(),
            UpdateError::updater_unavailable(),
            UpdateError::no_release_on_channel(UpdateChannel::Stable),
            UpdateError::network_unreachable(UpdateChannel::Stable),
            UpdateError::update_check_failed(UpdateChannel::Stable),
            UpdateError::download_failed(),
            UpdateError::artifact_unreachable("https://missing.example/podium.tar.gz"),
            UpdateError::signature_invalid(),
            UpdateError::running_from_disk_image(),
            UpdateError::cross_device_install(),
            UpdateError::read_only_install_location(),
            UpdateError::install_failed(),
            UpdateError::no_update_available(),
            UpdateError::update_target_changed("0.1.0-edge.16", "0.1.0-edge.17"),
        ];
        let codes = [
            "debug-build",
            "no-pending-update",
            "invalid-update-channel",
            "updater-unavailable",
            "no-release-on-channel",
            "network-unreachable",
            "update-check-failed",
            "download-failed",
            "artifact-unreachable",
            "signature-invalid",
            "running-from-disk-image",
            "cross-device-install",
            "read-only-install-location",
            "install-failed",
            "no-update-available",
            "update-target-changed",
        ];
        for (error, code) in errors.into_iter().zip(codes) {
            let json = serde_json::to_value(error).expect("error serializes");
            assert_eq!(json["code"], code);
            let message = json["message"].as_str().expect("message serializes");
            assert!(!message.to_ascii_lowercase().contains("token"));
            if code != "artifact-unreachable" {
                assert!(!message.contains('/'));
            }
        }
    }

    #[test]
    fn exact_operation_target_rejects_a_rolling_feed_that_moved() {
        assert!(refuse_target_drift(Some("0.1.0-edge.16"), "0.1.0-edge.16").is_ok());
        assert!(refuse_target_drift(None, "0.1.0-edge.17").is_ok());
        let error = refuse_target_drift(Some("0.1.0-edge.16"), "0.1.0-edge.17")
            .expect_err("feed drift must refuse");
        assert_eq!(error.code, UpdateErrorCode::UpdateTargetChanged);
        assert!(error
            .message
            .contains("nothing was downloaded or installed"));
    }

    #[test]
    fn check_failures_map_to_distinct_codes_and_messages() {
        let origin_refusal = tauri_plugin_updater::Error::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "artifact is served from outside the release feed",
        ));
        assert_eq!(
            check_error(&origin_refusal, UpdateChannel::Stable).code,
            UpdateErrorCode::UpdateCheckFailed
        );
        assert_eq!(
            check_error(
                &tauri_plugin_updater::Error::ReleaseNotFound,
                UpdateChannel::Stable
            ),
            UpdateError::new(
                UpdateErrorCode::NoReleaseOnChannel,
                "Nothing has been published on the stable channel yet."
            )
        );
        assert_eq!(
            check_error(
                &tauri_plugin_updater::Error::Network("offline".to_string()),
                UpdateChannel::Edge
            ),
            UpdateError::new(
                UpdateErrorCode::NetworkUnreachable,
                "Podium could not reach the edge update channel."
            )
        );
        let malformed = tauri_plugin_updater::Error::Serialization(
            serde_json::from_str::<serde_json::Value>("{").expect_err("malformed JSON"),
        );
        assert_eq!(
            check_error(&malformed, UpdateChannel::Stable),
            UpdateError::new(
                UpdateErrorCode::UpdateCheckFailed,
                "Podium could not read release information from the stable channel."
            )
        );
    }

    #[test]
    fn malformed_endpoint_is_an_updater_setup_failure() {
        assert_eq!(
            parse_updater_endpoint("not a URL"),
            Err(UpdateError::new(
                UpdateErrorCode::UpdaterUnavailable,
                "Podium could not start the desktop update checker."
            ))
        );
    }

    #[test]
    fn transfer_failures_remain_download_failures() {
        let download = tauri_plugin_updater::Error::Network("offline".to_string());
        assert_eq!(
            update_error(&download, None),
            UpdateError::download_failed()
        );
    }

    #[test]
    fn connection_refusal_names_the_published_address_once() {
        let refusal = tauri_plugin_updater::Error::Network(
            "Unable to connect. Is the computer able to access the url?".to_string(),
        );
        let url = tauri::Url::parse("https://missing.example/podium.tar.gz?X-Amz-Signature=secret")
            .expect("valid URL");
        let public = update_error(&refusal, Some(&url));
        assert_eq!(public.code, UpdateErrorCode::ArtifactUnreachable);
        assert!(public
            .message
            .contains("https://missing.example/podium.tar.gz"));
        assert!(!public.message.contains("secret"));
    }

    #[test]
    fn install_failures_map_to_explainable_categories() {
        let signature = tauri_plugin_updater::Error::SignatureUtf8("invalid".to_string());
        assert_eq!(
            update_error(&signature, None).code,
            UpdateErrorCode::SignatureInvalid
        );
        let install = tauri_plugin_updater::Error::PackageInstallFailed;
        assert_eq!(
            update_error(&install, None).code,
            UpdateErrorCode::InstallFailed
        );
    }

    #[test]
    fn a_read_only_bundle_refuses_before_download_with_move_guidance() {
        let mut download_started = false;
        let result = begin_install_from_location(
            Path::new("/Applications/Podium.app/Contents/Resources"),
            |_| Ok(true),
            || download_started = true,
        );

        assert_eq!(result, Err(UpdateError::running_from_disk_image()));
        assert!(!download_started, "the updater must refuse before download");
        assert_eq!(
            result.expect_err("read-only bundle must be refused").message,
            "Podium is running from its disk image. Move Podium to your Applications folder, open it from there, and try again."
        );
    }

    #[test]
    fn a_bundle_under_volumes_is_treated_as_a_disk_image() {
        let result = begin_install_from_location(
            Path::new("/Volumes/Podium/Podium.app/Contents/Resources"),
            |_| Ok(false),
            || (),
        );
        assert_eq!(result, Err(UpdateError::running_from_disk_image()));
    }

    #[cfg(unix)]
    #[test]
    fn cross_device_install_has_an_actionable_code_and_keeps_the_raw_log() {
        let error = tauri_plugin_updater::Error::Io(std::io::Error::from_raw_os_error(18));
        let public = classify_update_error(&error, None);
        let diagnostic = update_error_diagnostic(&error);

        assert_eq!(public, UpdateError::cross_device_install());
        assert_ne!(public.code, UpdateErrorCode::InstallFailed);
        assert!(public
            .message
            .contains("Move Podium to your Applications folder"));
        assert!(diagnostic.starts_with("desktop update failed: "));
        assert!(diagnostic.contains(&error.to_string()));
        assert!(diagnostic.contains("os error 18"));
    }

    #[cfg(unix)]
    #[test]
    fn read_only_install_has_an_actionable_code() {
        let error = tauri_plugin_updater::Error::Io(std::io::Error::from_raw_os_error(30));
        assert_eq!(
            classify_update_error(&error, None),
            UpdateError::read_only_install_location()
        );
    }

    #[test]
    fn an_edge_build_without_config_resolves_edge() {
        assert_eq!(
            resolve_update_channel(None, None, UpdateChannel::Edge),
            UpdateChannel::Edge
        );
    }

    #[test]
    fn explicit_bridge_argument_wins_over_persisted_choice_and_build() {
        assert_eq!(
            resolve_update_channel(
                Some(UpdateChannel::Edge),
                Some(UpdateChannel::Stable),
                UpdateChannel::Stable,
            ),
            UpdateChannel::Edge
        );
    }

    #[test]
    fn a_machine_on_hosted_podium_never_reads_the_dev_feed_of_the_server_it_left() {
        let hosted = crate::bootstrap::HOSTED_ORIGINS
            .api
            .replacen("https://", "wss://", 1);
        assert_eq!(
            channel_for_server(UpdateChannel::Dev, Some(&hosted)),
            UpdateChannel::Stable
        );
        assert_eq!(
            channel_for_server(UpdateChannel::Edge, Some(&hosted)),
            UpdateChannel::Edge
        );
        for own in [Some("wss://podium.example:55555"), None] {
            assert_eq!(channel_for_server(UpdateChannel::Dev, own), UpdateChannel::Dev);
        }
    }

    #[test]
    fn persisted_choice_wins_over_build_channel() {
        assert_eq!(
            resolve_update_channel(None, Some(UpdateChannel::Stable), UpdateChannel::Edge),
            UpdateChannel::Stable
        );
    }

    #[test]
    fn native_fallback_honors_confirm_and_decline() {
        assert!(should_install_native_update(true, true));
        assert!(!should_install_native_update(true, false));
        assert!(!should_install_native_update(false, true));
    }

    #[test]
    fn native_title_reflects_download_and_install_progress() {
        assert_eq!(
            native_progress_title(UpdateProgress {
                phase: UpdatePhase::Downloading,
                received: 50,
                total: Some(100),
                percent: Some(50),
            }),
            "Podium — Downloading update (50%)"
        );
        assert_eq!(
            native_progress_title(UpdateProgress {
                phase: UpdatePhase::Downloading,
                received: 512,
                total: None,
                percent: None,
            }),
            "Podium — Downloading update (512 bytes)"
        );
        assert_eq!(
            native_progress_title(UpdateProgress {
                phase: UpdatePhase::Installing,
                received: 100,
                total: Some(100),
                percent: Some(100),
            }),
            "Podium — Installing update"
        );
    }
}
