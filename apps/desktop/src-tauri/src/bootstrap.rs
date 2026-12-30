use std::net::{IpAddr, TcpListener};
use std::path::{Path, PathBuf};
use tauri::webview::cookie::{Cookie, SameSite};
use tauri::{Url, WebviewUrl};

const SERVER_TRANSFER_JOURNAL: &str = ".server-transfer/journal.json";

/// Default local server port for the `default` instance — must match `@podium/runtime`
/// `defaultInstancePorts('default').server`.
pub const DEFAULT_LOCAL_PORT: u16 = 18787;

/// The compatibility instance id, which keeps every historical port.
pub const DEFAULT_INSTANCE_ID: &str = "default";

/// Bind an ephemeral loopback port and return it (best-effort; falls back to [`DEFAULT_LOCAL_PORT`]).
///
/// Prefer [`resolve_local_port`] for the all-in-one / local-server webview origin: SW cache,
/// cookies, and IndexedDB are origin-keyed, so the port must be stable across restarts.
/// Kept for callers that intentionally want an ephemeral listen (tests, one-off probes).
///
/// NOTE: The port is not reserved between this call and when the backend binds it (TOCTOU).
pub fn pick_free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .ok()
        .and_then(|l| l.local_addr().ok())
        .map(|a| a.port())
        .unwrap_or(DEFAULT_LOCAL_PORT)
}

/// Is this a valid Podium instance id? Mirrors `@podium/runtime` `INSTANCE_ID_PATTERN`
/// (`^[a-z][a-z0-9-]{0,31}$`).
fn is_valid_instance_id(id: &str) -> bool {
    let mut chars = id.chars();
    if !matches!(chars.next(), Some(c) if c.is_ascii_lowercase()) {
        return false;
    }
    id.len() <= 32 && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// This shell's instance identity: `PODIUM_INSTANCE`, else `default`.
///
/// `@podium/runtime` `validateInstanceId` THROWS on a malformed id; a desktop shell has to
/// open a window anyway, so a malformed value degrades to the default instance here. The
/// sidecar we spawn inherits this same environment variable, so both sides agree on which
/// instance they are — which is what makes [`resolve_local_port`] agree with `resolvePort`.
pub fn resolve_instance_id() -> String {
    let raw = std::env::var("PODIUM_INSTANCE").unwrap_or_default();
    let id = raw.trim();
    if is_valid_instance_id(id) {
        id.to_string()
    } else {
        DEFAULT_INSTANCE_ID.to_string()
    }
}

/// FNV-1a (32-bit) over the id's UTF-8 bytes — byte-for-byte the hash `@podium/runtime`
/// `defaultInstancePorts` uses, so the two runtimes derive the SAME port for an instance.
fn fnv1a(value: &str) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for byte in value.as_bytes() {
        hash ^= u32::from(*byte);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

/// Default server port for an instance — mirrors `defaultInstancePorts(id).server`:
/// `default` keeps [`DEFAULT_LOCAL_PORT`]; named instances take one of 8,000 non-overlapping
/// triplets in 20000..43999.
pub fn default_instance_server_port(instance_id: &str) -> u16 {
    if instance_id == DEFAULT_INSTANCE_ID {
        return DEFAULT_LOCAL_PORT;
    }
    // 20000 + 7999*3 = 43997, so the cast cannot truncate.
    (20_000 + (fnv1a(instance_id) % 8_000) * 3) as u16
}

/// Stable local server port for the desktop webview origin.
///
/// Precedence matches `@podium/runtime` `resolvePort`: `PODIUM_PORT` → `config.port` →
/// `defaultInstancePorts(PODIUM_INSTANCE).server`. The last step is why this is
/// instance-aware rather than a bare [`DEFAULT_LOCAL_PORT`]: two desktop shells launched
/// under different `PODIUM_INSTANCE` values must NOT resolve the same loopback origin, or the
/// second one's window would load the first one's server — with the window controls, opener,
/// `sql:allow-execute` and update-bridge grants this shell hands its own origin. Documented
/// in the updater-convergence spec §2.1.
pub fn resolve_local_port(config: &DesktopConfig) -> u16 {
    if let Ok(raw) = std::env::var("PODIUM_PORT") {
        if let Ok(port) = raw.parse::<u16>() {
            if port > 0 {
                return port;
            }
        }
    }
    match config.port {
        Some(port) if port > 0 => port,
        _ => default_instance_server_port(&resolve_instance_id()),
    }
}

/// Loopback http origin the all-in-one / local-server webview loads when the sidecar is up.
pub fn local_served_http_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

/// Desktop release channel persisted in the shared Podium config or stamped into the build.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateChannel {
    Dev,
    Stable,
    Edge,
}

impl UpdateChannel {
    pub fn from_config(value: Option<&str>) -> Option<Self> {
        match value {
            Some("dev") => Some(Self::Dev),
            Some("stable") => Some(Self::Stable),
            Some("edge") => Some(Self::Edge),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Dev => "dev",
            Self::Stable => "stable",
            Self::Edge => "edge",
        }
    }
}

/// The release workflow sets this for every shipped desktop artifact. Local builds are not
/// promoted from a channel, so they retain the historical stable fallback (and cannot update in
/// debug mode anyway).
///
/// A `dev` build stamps itself dev and therefore keeps updating from dev afterwards: this is
/// the fact that makes a test shell a test shell for the rest of its life rather than only on
/// the day it was installed. Without it a build promoted to dev would ask the edge feed for
/// its next version and quietly rejoin the channel real installs follow.
pub fn build_update_channel() -> UpdateChannel {
    match option_env!("PODIUM_DESKTOP_RELEASE_CHANNEL") {
        Some("dev") => UpdateChannel::Dev,
        Some("edge") => UpdateChannel::Edge,
        Some("stable") | None => UpdateChannel::Stable,
        Some(value) => panic!("invalid PODIUM_DESKTOP_RELEASE_CHANNEL: {value}"),
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostedOrigins {
    pub api: String,
    pub app: String,
    pub sign_in: String,
}

pub static HOSTED_ORIGINS: std::sync::LazyLock<HostedOrigins> = std::sync::LazyLock::new(|| {
    serde_json::from_str(env!("PODIUM_HOSTED_ORIGINS")).expect("build-time hosted origins")
});

pub fn hosted_server(server: &str) -> bool {
    validated_webview_http_url(server)
        .is_ok_and(|url| url.origin().ascii_serialization() == HOSTED_ORIGINS.api)
}

/// The desktop-relevant slice of ~/.podium/config.json. Other fields are ignored.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct DesktopConfig {
    pub mode: Option<String>,
    pub start_cloud_sign_in: bool,
    pub server_url: Option<String>,
    /// WHERE THE UI FOR `server_url` LIVES, when it is not that server (PDM-34).
    ///
    /// Written by the local server at connect/join time from the remote's advertised
    /// `appUrl`; absent for every install whose server serves its own UI, which is the
    /// case this shell has always handled and still handles identically.
    pub ui_url: Option<String>,
    /// Stable local listen port (`resolvePort` / webview origin). See [`resolve_local_port`].
    pub port: Option<u16>,
    /// A valid user choice from config.json. Absence and unknown values deliberately remain
    /// distinguishable so the updater can fall back to the channel stamped into this build.
    pub update_channel: Option<UpdateChannel>,
    /// Manifest endpoint supplied by the attached source server for the dev channel.
    pub update_feed_endpoint: Option<String>,
    /// The installation this shell's server is (POD-5921): the same `installationId` and
    /// `installationPublicKey` the daemon join writes. Both or neither — see
    /// [`ServerIdentity::from_parts`]. With it, a remote window follows its server to a new
    /// address; without it, everything behaves exactly as before.
    pub server_identity: Option<ServerIdentity>,
}

/// The installation identity a client stores next to its server address (POD-5921).
#[derive(Debug, Clone, PartialEq)]
pub struct ServerIdentity {
    pub installation_id: String,
    pub installation_public_key: String,
}

fn is_base64url(value: &str) -> bool {
    value
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

impl ServerIdentity {
    /// `pdm_` + 43 base64url, and `ed25519:` + 43 base64url — the shapes the server mints.
    pub fn from_parts(id: Option<&str>, key: Option<&str>) -> Option<Self> {
        let id = id?;
        let key = key?;
        let id_ok = id.len() == 47 && id.starts_with("pdm_") && is_base64url(&id[4..]);
        let key_ok = key.len() == 51 && key.starts_with("ed25519:") && is_base64url(&key[8..]);
        (id_ok && key_ok).then(|| Self {
            installation_id: id.to_string(),
            installation_public_key: key.to_string(),
        })
    }
}

#[path = "launch.rs"]
mod launch;
pub use launch::{resolve_launch, LaunchAction};

/// What a desktop supervisor should do when its locally-hosted backend exits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BackendExitDecision {
    Respawn,
    Retarget {
        transfer_id: String,
        server_url: String,
    },
    Hold {
        reason: String,
    },
    BlockedServerTransport {
        reason: String,
    },
}

/// The server's journal of its move away. Its `formatVersion` is deliberately not read
/// (POD-9222): the payload that writes the journal updates apart from this shell, so a pinned
/// number makes an installed shell deaf to the next one. The state, the transfer id and the
/// address, which must match the config, say all this shell acts on; the shared vectors
/// (`server-transfer-journal.vectors.json`) hold their shape.
struct TransferMarker {
    transfer_id: String,
    public_url: String,
    state: String,
}

fn parse_transfer_marker(raw: &str) -> Result<TransferMarker, String> {
    let value: serde_json::Value = serde_json::from_str(raw).map_err(|error| error.to_string())?;
    let state = value
        .get("state")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "server-transfer marker has no state".to_string())?;
    // POD-1749's stable journal nests transfer identity under `record`. Accept the earlier
    // flat prototype during integration so desktop continuity does not depend on landing order.
    let record = value.get("record").unwrap_or(&value);
    let transfer_id = record
        .get("transferId")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "server-transfer marker has no transfer id".to_string())?;
    let public_url = record
        .get("publicUrl")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "server-transfer marker has no public URL".to_string())?;
    Ok(TransferMarker {
        transfer_id: transfer_id.to_string(),
        public_url: public_url.to_string(),
        state: state.to_string(),
    })
}

fn is_local_host(action: &LaunchAction) -> bool {
    matches!(
        action,
        LaunchAction::LocalAllInOne | LaunchAction::LocalServerOnly
    )
}

/// Read `$PODIUM_STATE_DIR/config.json` else `~/.podium/config.json`, extracting `mode`,
/// `serverUrl`, `port`, and `updateChannel`. A missing or corrupt file yields an empty config; the
/// updater resolves the missing channel against the build stamp rather than inventing a persisted
/// choice.
pub fn read_config() -> DesktopConfig {
    let path = state_dir().join("config.json");
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(_) => return DesktopConfig::default(),
    };
    let json: serde_json::Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(_) => return DesktopConfig::default(),
    };
    DesktopConfig {
        start_cloud_sign_in: json["desktopCloudSignIn"] == true,
        mode: json
            .get("mode")
            .and_then(|v| v.as_str())
            .map(str::to_string),
        server_url: json
            .get("serverUrl")
            .and_then(|v| v.as_str())
            .map(str::to_string),
        // Empty is not a UI origin, and treating it as one would send the window
        // to an unparseable URL instead of to the server that does work.
        ui_url: json
            .get("uiUrl")
            .and_then(|v| v.as_str())
            .filter(|v| !v.is_empty())
            .map(str::to_string),
        port: json.get("port").and_then(|v| v.as_u64()).and_then(|n| {
            u16::try_from(n).ok().filter(|p| *p > 0)
        }),
        // Missing or unrecognized values are not user choices, so the channel
        // stamped into the installed build remains authoritative.
        update_channel: UpdateChannel::from_config(
            json.get("updateChannel").and_then(|v| v.as_str()),
        ),
        update_feed_endpoint: json
            .get("updateFeedEndpoint")
            .and_then(|v| v.as_str())
            .filter(|v| !v.is_empty())
            .map(str::to_string),
        server_identity: ServerIdentity::from_parts(
            json.get("installationId").and_then(|v| v.as_str()),
            json.get("installationPublicKey").and_then(|v| v.as_str()),
        ),
    }
}

/// Read-modify-write config.json, preserving every field this shell does not own, through a
/// write-then-rename so a crash cannot leave a truncated file.
static CONFIG_WRITE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Shared with runtime/config-write-lock.ts. A rollback-only SQLite transaction
/// serializes read/modify/publish across processes and releases on process death.
/// The scoped thread permits callers both inside and outside Tauri's async runtime.
fn with_config_write_lock(
    path: &Path,
    write: impl FnOnce() -> Result<(), String> + Send,
) -> Result<(), String> {
    use sqlx::sqlite::{SqliteConnectOptions, SqliteConnection};
    use sqlx::{Connection, Executor};
    let _local = CONFIG_WRITE_LOCK
        .lock()
        .map_err(|_| "config writer unavailable")?;
    std::fs::create_dir_all(path.parent().ok_or("config has no parent")?)
        .map_err(|error| error.to_string())?;
    let lock = PathBuf::from(format!("{}.write-lock.sqlite", path.display()));
    std::thread::scope(|scope| {
        scope
            .spawn(|| {
                tauri::async_runtime::block_on(async {
                    let options = SqliteConnectOptions::new()
                        .filename(lock)
                        .create_if_missing(true)
                        .busy_timeout(std::time::Duration::from_secs(5));
                    let mut connection = SqliteConnection::connect_with(&options)
                        .await
                        .map_err(|_| "cannot open config writer coordination")?;
                    connection
                        .execute("BEGIN IMMEDIATE")
                        .await
                        .map_err(|_| "config writer is busy or unavailable")?;
                    let result = write();
                    let released = connection.execute("ROLLBACK").await;
                    let closed = connection.close().await;
                    result?;
                    released.map_err(|_| "cannot release config writer coordination")?;
                    closed.map_err(|_| "cannot close config writer coordination")?;
                    Ok(())
                })
            })
            .join()
            .map_err(|_| "config writer failed".to_string())?
    })
}

// Before the channel seed creates config.json, a new installation has
// no launch action. Closing the chooser must leave it in that state.
pub fn needs_server_choice() -> bool {
    !state_dir().join("config.json").exists()
}

pub fn choose_server(cloud: bool) -> Result<(), String> {
    let path = state_dir().join("config.json");
    with_config_write_lock(&path, || {
        if path.try_exists().map_err(|e| e.to_string())? {
            return Err("A server was already configured. Restart Podium.".into());
        }
        let profile = if cloud {
            let origins = &*HOSTED_ORIGINS;
            serde_json::json!({
                "mode": "client",
                "serverUrl": origins.api.replacen("https://", "wss://", 1),
                "uiUrl": origins.app,
                "desktopCloudSignIn": true,
            })
        } else {
            // Let the existing local setup decide the deployment mode.
            serde_json::json!({})
        };
        write_locked_config(&path, &profile)
    })
}

/// Consume the request once across the restart, before the supervisor reads
/// the profile. A failed or cancelled handoff remains retryable on the login page.
pub fn take_cloud_sign_in(config: &DesktopConfig) -> Result<bool, String> {
    if !config.start_cloud_sign_in {
        return Ok(false);
    }
    update_config_json(|obj| {
        obj.remove("desktopCloudSignIn");
        Ok(())
    })?;
    Ok(config.server_url.as_deref().is_some_and(hosted_server))
}

fn update_config_json(
    edit: impl FnOnce(&mut serde_json::Map<String, serde_json::Value>) -> Result<(), String> + Send,
) -> Result<(), String> {
    let path = state_dir().join("config.json");
    with_config_write_lock(&path, || {
        let text = std::fs::read_to_string(&path)
            .map_err(|e| format!("cannot read {}: {e}", path.display()))?;
        let mut json: serde_json::Value =
            serde_json::from_str(&text).map_err(|e| format!("config.json is not valid JSON: {e}"))?;
        let obj = json
            .as_object_mut()
            .ok_or_else(|| "config.json is not a JSON object".to_string())?;
        edit(obj)?;
        write_locked_config(&path, &json)
    })
}

fn write_locked_config(path: &Path, json: &serde_json::Value) -> Result<(), String> {
    let out = serde_json::to_string_pretty(json).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&tmp)
        .map_err(|e| format!("cannot write config: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
    }
    file.write_all(format!("{out}\n").as_bytes())
        .map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| format!("cannot replace config.json: {e}"))?;
    #[cfg(unix)]
    std::fs::File::open(state_dir())
        .and_then(|dir| dir.sync_all())
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Native-only identity writer for trusted local registration. Never exposed as page IPC.
pub fn write_server_identity(installation_id: &str, installation_public_key: &str) -> Result<(), String> {
    let identity = ServerIdentity::from_parts(Some(installation_id), Some(installation_public_key))
        .ok_or_else(|| "not an installation identity".to_string())?;
    update_config_json(|obj| {
        obj.insert(
            "installationId".to_string(),
            serde_json::Value::String(identity.installation_id),
        );
        obj.insert(
            "installationPublicKey".to_string(),
            serde_json::Value::String(identity.installation_public_key),
        );
        Ok(())
    })
}

/// The origin a window may FOLLOW its server to (POD-5921): https only, a bare origin, no
/// userinfo. Plaintext is refused outright — following never moves a session onto it, not even
/// to loopback, which a server that moved is never on.
pub fn validate_move_origin(origin: &str) -> Result<Url, String> {
    let url = Url::parse(origin).map_err(|error| format!("invalid server address: {error}"))?;
    if url.scheme() != "https" {
        return Err(format!("refusing to follow the server to a non-https address ({})", url.scheme()));
    }
    if url.host_str().filter(|host| !host.is_empty()).is_none() {
        return Err("the new server address has no host".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("the new server address carries credentials".to_string());
    }
    Url::parse(&url.origin().ascii_serialization()).map_err(|error| error.to_string())
}

/// The relay URL the config stores for an https origin: the same `wss://host` spelling
/// `podium set-server` writes.
pub fn server_url_for_origin(origin: &Url) -> String {
    let serialized = origin.origin().ascii_serialization();
    match serialized.strip_prefix("https://") {
        Some(rest) => format!("wss://{rest}"),
        None => serialized,
    }
}

#[path = "cloud_move.rs"]
pub mod cloud_move;
#[path = "server_move.rs"]
mod server_move;
pub use server_move::{learn_configured_server_identity, move_server};

/// Where the window goes after a move: the new origin's root, or — when a transfer frame carried
/// a one-time claim — the claim page, which turns it into a session there. The token rides in the
/// fragment, never in a logged request URL.
pub fn move_target_url(origin: &Url, claim_token: Option<&str>) -> Url {
    let mut target = origin.clone();
    match claim_token.filter(|token| !token.is_empty()) {
        Some(token) => {
            target.set_path("/auth/server-transfer-claim");
            let fragment = format!("token={}&next=%2F&deviceKind=desktop", form_component(token));
            target.set_fragment(Some(&fragment));
        }
        None => target.set_path("/"),
    }
    target
}

/// `application/x-www-form-urlencoded` for one value: unreserved characters stay, everything
/// else is percent-encoded, so the page's `URLSearchParams` reads back exactly what was sent.
fn form_component(value: &str) -> String {
    value
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// What a remote-mode window loads at cold start (POD-5921).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum RemoteColdStart {
    /// The server answered: load it, exactly as before.
    Remote,
    /// The server did not answer and the shell knows its installation: load the bundled app,
    /// which looks for the server and moves the window when it finds it.
    Baked,
}

/// A dead remote origin used to leave the engine's error page (or a tunnel provider's) in the
/// window. Only a shell that can prove where its server went falls back to the bundled app; one
/// without an identity keeps today's behaviour exactly.
pub fn remote_cold_start(server_answered: bool, has_identity: bool) -> RemoteColdStart {
    if !server_answered && has_identity {
        RemoteColdStart::Baked
    } else {
        RemoteColdStart::Remote
    }
}

/// Injected next to the server address in remote modes: the stored installation identity, so
/// the page can follow its server (POD-5921). Read-only for the page; it saves a new one
/// through the native probe of the configured server.
pub fn server_identity_injection_script(identity: &ServerIdentity) -> String {
    let value = serde_json::json!({
        "installationId": identity.installation_id,
        "installationPublicKey": identity.installation_public_key,
    });
    format!("window.__PODIUM_SERVER_IDENTITY__ = {value};")
}

/// The bundled-app injection for a remote window whose server did not answer at cold start.
/// Only on the bundled origin: after the page moves the window to the server it found, this
/// script runs again there and must not pin that page to the dead address.
pub fn remote_unreachable_injection_script(server_url: &str) -> String {
    format!(
        "if (window.location.protocol === 'tauri:' || window.location.hostname === 'tauri.localhost') {{ {}\nwindow.__PODIUM_REMOTE_UNREACHABLE__ = true; }}",
        remote_injection_script(server_url)
    )
}

/// Config-file base dir: `$PODIUM_STATE_DIR` else `~/.podium` (same resolution as `read_config`).
/// `pub` because the native log sink writes under the SAME state dir the server
/// family logs to — one resolution rule, not two that can drift apart.
pub fn state_dir() -> PathBuf {
    state_dir_from_parts(
        std::env::var_os("PODIUM_STATE_DIR").map(PathBuf::from),
        std::env::var_os("HOME").map(PathBuf::from),
        std::env::var_os("USERPROFILE").map(PathBuf::from),
        std::env::var_os("HOMEDRIVE"),
        std::env::var_os("HOMEPATH"),
        std::env::temp_dir(),
        cfg!(target_os = "windows"),
    )
}

fn state_dir_from_parts(
    configured: Option<PathBuf>,
    home: Option<PathBuf>,
    user_profile: Option<PathBuf>,
    home_drive: Option<std::ffi::OsString>,
    home_path: Option<std::ffi::OsString>,
    temp_dir: PathBuf,
    windows: bool,
) -> PathBuf {
    let nonempty = |path: PathBuf| (!path.as_os_str().is_empty()).then_some(path);
    if let Some(configured) = configured.and_then(nonempty) {
        return configured;
    }

    let windows_home = || {
        user_profile.and_then(nonempty).or_else(|| {
            let mut combined = home_drive?;
            if combined.is_empty() {
                return None;
            }
            let suffix = home_path?;
            if suffix.is_empty() {
                return None;
            }
            combined.push(suffix);
            nonempty(PathBuf::from(combined))
        })
    };
    let base = if windows {
        windows_home().or_else(|| home.and_then(nonempty))
    } else {
        home.and_then(nonempty)
    }
    .unwrap_or(temp_dir);
    base.join(".podium")
}

fn is_loopback_server(url: &Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let ip_literal = host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(host);
    host == "localhost"
        || ip_literal
            .parse::<IpAddr>()
            .is_ok_and(|address| address.is_loopback())
}

/// Enforce the desktop shell's transport boundary before it loads a server-controlled page or
/// grants native capabilities to that page. Plain HTTP and WebSocket transport stay available for
/// local development, but only on localhost, 127.0.0.0/8, or ::1. Every other server needs TLS.
pub fn validate_server_transport(server_url: &str) -> Result<Url, String> {
    let url = Url::parse(server_url).map_err(|error| format!("invalid server URL: {error}"))?;
    let host = url
        .host_str()
        .filter(|host| !host.is_empty())
        .ok_or_else(|| "server URL has no host".to_string())?;
    match url.scheme() {
        "https" | "wss" => Ok(url),
        "http" | "ws" if is_loopback_server(&url) => Ok(url),
        "http" | "ws" => Err(format!(
            "Podium blocked an insecure connection to {host}. Desktop connections to non-loopback servers require HTTPS or WSS."
        )),
        scheme => Err(format!(
            "Podium Desktop does not support the {scheme} server URL scheme. Use HTTPS or WSS, or HTTP or WS for a loopback server."
        )),
    }
}

/// Parse the page URL the desktop webview will load after applying the transport policy. Relay
/// ws(s) schemes map to the matching http(s) origin because the server serves both protocols.
pub fn validated_webview_http_url(server_url: &str) -> Result<Url, String> {
    let server = validate_server_transport(server_url)?;
    Url::parse(&webview_http_url(server.as_str())).map_err(|error| error.to_string())
}

/// Apply the transport policy to every document the desktop webview reports, including redirects,
/// script-driven navigation, and subframes. The two Tauri document forms are signed bundled
/// content. WebKit's hostless `about:blank` and `about:srcdoc` documents are local iframe content,
/// not configured servers.
pub fn validate_desktop_navigation(url: &Url) -> Result<(), String> {
    let is_bundled_document = (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
        || (url.scheme() == "http" && url.host_str() == Some("tauri.localhost"));
    let is_hostless_iframe_document = url.scheme() == "about"
        && url.host_str().is_none()
        && matches!(url.path(), "blank" | "srcdoc");
    // A `blob:` document is content the page itself holds: an artifact shows a generated report or
    // hands out a file it made this way. It names no server, so there is no transport to judge.
    if is_bundled_document || is_hostless_iframe_document || url.scheme() == "blob" {
        return Ok(());
    }
    validate_server_transport(url.as_str()).map(|_| ())
}

/// The shared identity cookie for the server connection's scheme.
pub fn device_sign_in_cookie_name(scheme: &str) -> &'static str {
    if scheme == "https" {
        "__Secure-podium.session_token"
    } else {
        "podium.session_token"
    }
}

/// Build the one session cookie copied across a committed desktop origin transition. The value
/// stays in memory; omitting expiry/max-age keeps it a session cookie, while the validated target
/// host, root path, and transport flags prevent it from escaping to an unrelated origin.
pub fn session_cookie_for_target(value: &str, server_url: &str) -> Result<Cookie<'static>, String> {
    let target = validated_webview_http_url(server_url)?;
    let host = target
        .host_str()
        .filter(|host| !host.is_empty())
        .ok_or_else(|| "remote server URL has no host".to_string())?;
    Ok(
        Cookie::build((device_sign_in_cookie_name(target.scheme()), value.to_string()))
            .domain(host.to_string())
            .path("/")
            .secure(target.scheme() == "https")
            .http_only(true)
            .same_site(SameSite::Lax)
            .build(),
    )
}

/// Pure classifier for a supervised local-backend exit. A role-preserving crash respawns with
/// the existing backoff. A host-to-daemon change retargets the shell only when the source's
/// durable committed journal names the same endpoint; every incomplete or mismatched transition
/// holds instead of looping or guessing.
pub fn classify_backend_exit(
    initial_action: &LaunchAction,
    current_config: &DesktopConfig,
    journal_json: Option<&str>,
) -> BackendExitDecision {
    if !is_local_host(initial_action) {
        return BackendExitDecision::Respawn;
    }

    let current_action = resolve_launch(
        current_config.mode.as_deref(),
        current_config.server_url.as_deref(),
        current_config.ui_url.as_deref(),
    );
    let same_host_role = matches!(
        (initial_action, &current_action),
        (LaunchAction::LocalAllInOne, LaunchAction::LocalAllInOne)
            | (LaunchAction::LocalServerOnly, LaunchAction::LocalServerOnly)
    );
    if same_host_role {
        let Some(journal_json) = journal_json else {
            return BackendExitDecision::Respawn;
        };
        let marker = match parse_transfer_marker(journal_json) {
            Ok(marker) => marker,
            Err(error) => {
                return BackendExitDecision::Hold {
                    reason: format!("server-transfer marker is unreadable: {error}"),
                }
            }
        };
        return match marker.state.as_str() {
            "preparing" | "staged" | "validated" | "fence-pending" | "aborted" => {
                BackendExitDecision::Respawn
            }
            "source-fenced" | "committing" | "commit-uncertain" | "committed" => {
                BackendExitDecision::Hold {
                    reason: format!(
                        "server-transfer marker blocks writable local restart ({})",
                        marker.state
                    ),
                }
            }
            _ => BackendExitDecision::Hold {
                reason: format!(
                    "server-transfer marker has an unknown state ({})",
                    marker.state
                ),
            },
        };
    }

    let LaunchAction::LocalDaemon { server_url, .. } = current_action else {
        return BackendExitDecision::Hold {
            reason: format!(
                "desktop backend role changed without a daemon target: {current_action:?}"
            ),
        };
    };
    let Some(journal_json) = journal_json else {
        return BackendExitDecision::Hold {
            reason: "daemon config has no durable server-transfer marker".to_string(),
        };
    };
    let marker = match parse_transfer_marker(journal_json) {
        Ok(marker) => marker,
        Err(error) => {
            return BackendExitDecision::Hold {
                reason: format!("server-transfer marker is unreadable: {error}"),
            }
        }
    };
    if marker.state != "committed" || marker.transfer_id.is_empty() {
        return BackendExitDecision::Hold {
            reason: format!(
                "server-transfer marker is not a committed transfer ({})",
                marker.state
            ),
        };
    }
    let config_url = match validated_webview_http_url(&server_url) {
        Ok(url) => url,
        Err(reason) => return BackendExitDecision::BlockedServerTransport { reason },
    };
    let journal_url = match validated_webview_http_url(&marker.public_url) {
        Ok(url) => url,
        Err(reason) => return BackendExitDecision::BlockedServerTransport { reason },
    };
    if config_url != journal_url {
        return BackendExitDecision::Hold {
            reason: format!(
                "server-transfer marker endpoint mismatch (config {config_url}, marker {journal_url})"
            ),
        };
    }
    BackendExitDecision::Retarget {
        transfer_id: marker.transfer_id,
        server_url,
    }
}

pub fn backend_exit_decision(initial_action: &LaunchAction) -> BackendExitDecision {
    let config = read_config();
    let journal_path = state_dir().join(SERVER_TRANSFER_JOURNAL);
    let journal = std::fs::read_to_string(&journal_path).ok();
    classify_backend_exit(initial_action, &config, journal.as_deref())
}

/// Where this computer's server went, once its move is finished. The backend's parent outlives a
/// move, because it keeps the daemon running: a shell that asks only when the backend exits never
/// learns of a move that went well (POD-9222).
pub fn finished_move_target() -> Option<String> {
    match backend_exit_decision(&LaunchAction::LocalAllInOne) {
        BackendExitDecision::Retarget { server_url, .. } => Some(server_url),
        _ => None,
    }
}

/// This device's supervisor-owned machine identity, if any — lets
/// the web UI mark "this machine" in the
/// machines list and skip the standalone hosting card for already-paired devices.
pub fn read_supervisor_machine_id() -> Option<String> {
    let canonical = state_dir().join("machine.json");
    if canonical.exists() {
        let json: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(canonical).ok()?).ok()?;
        return (json.get("version")?.as_u64()? == 1)
            .then(|| {
                json.get("machineId")?
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .map(str::to_string)
            })
            .flatten();
    }
    for name in ["supervisor.json", "daemon.json"] {
        let Ok(text) = std::fs::read_to_string(state_dir().join(name)) else {
            continue;
        };
        let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };
        if let Some(machine_id) = json.get("machineId").and_then(|value| value.as_str()) {
            return Some(machine_id.to_string());
        }
    }
    None
}

/// Flip a client-mode config to daemon mode with the given pairing code — the
/// whole write surface of the in-app "host sessions on this device" toggle. Deliberately
/// NARROW: the webview content that can invoke this is served by the remote hub, so the only
/// transition allowed is client → daemon against the serverUrl the user already configured
/// (never a parameter), and every other config field is preserved verbatim.
fn validate_pair_code(pair_code: &str) -> Result<(), String> {
    if pair_code.is_empty()
        || pair_code.len() > 32
        || !pair_code
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err("invalid pairing code".to_string());
    }
    Ok(())
}

fn save_pair_code(obj: &mut serde_json::Map<String, serde_json::Value>, pair_code: &str) {
    obj.insert(
        "pairCode".to_string(),
        serde_json::Value::String(pair_code.to_string()),
    );
}

pub fn write_hosting_config(pair_code: &str) -> Result<(), String> {
    validate_pair_code(pair_code)?;
    update_config_json(|obj| {
        if obj.get("mode").and_then(|v| v.as_str()) != Some("client") {
            return Err("hosting can only be enabled from client mode".to_string());
        }
        if !obj
            .get("serverUrl")
            .and_then(|v| v.as_str())
            .is_some_and(|url| !url.is_empty())
        {
            return Err("config has no serverUrl to pair against".to_string());
        }
        obj.insert(
            "mode".to_string(),
            serde_json::Value::String("daemon".to_string()),
        );
        save_pair_code(obj, pair_code);
        Ok(())
    })
}

/// Minimal public registration answer. No credential or raw state crosses IPC.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct ClientRegistrationRequest {
    target: String,
    #[serde(rename = "machineId")]
    machine_id: String,
    #[serde(rename = "publicKey", skip_serializing_if = "Option::is_none")]
    public_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "state", rename_all = "kebab-case")]
pub enum ClientRegistrationStatus {
    NotApplicable,
    Starting,
    Pending,
    Enrolled,
    Needed {
        target: String,
        #[serde(rename = "machineId")]
        machine_id: String,
        #[serde(rename = "publicKey", skip_serializing_if = "Option::is_none")]
        public_key: Option<String>,
    },
    Rejected {
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        retry: Option<ClientRegistrationRequest>,
    },
    Unavailable { message: String },
}

fn registration_unavailable(message: &str) -> ClientRegistrationStatus {
    ClientRegistrationStatus::Unavailable {
        message: message.to_string(),
    }
}

fn registration_endpoint(raw: &str) -> Result<String, String> {
    let url = validated_webview_http_url(raw)?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "registration target must not contain credentials, query or fragment".to_string(),
        );
    }
    Ok(url.as_str().trim_end_matches('/').to_string())
}

fn inspect_client_registration(
    obj: &serde_json::Map<String, serde_json::Value>,
    caller_url: &str,
) -> Result<ClientRegistrationStatus, String> {
    use serde_json::Value;
    if obj.get("mode").and_then(Value::as_str) != Some("client") {
        return Ok(ClientRegistrationStatus::NotApplicable);
    }
    let server = obj
        .get("serverUrl")
        .and_then(Value::as_str)
        .ok_or("client has no configured server")?;
    let endpoint = registration_endpoint(server)?;
    let ui = remote_window_origin_url(server, obj.get("uiUrl").and_then(Value::as_str));
    if Url::parse(caller_url).map_err(|e| e.to_string())?.origin()
        != Url::parse(&ui).map_err(|e| e.to_string())?.origin()
    {
        return Err("client registration is limited to the configured frontend".to_string());
    }
    let dir = state_dir();
    let raw = match std::fs::read_to_string(dir.join("machine.json")) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(ClientRegistrationStatus::Starting),
        Err(_) => return Ok(registration_unavailable("Cannot read this installation's supervisor state. Reopen the app or inspect its local logs.")),
    };
    let machine: Value = match serde_json::from_str(&raw) {
        Ok(Value::Object(value)) => Value::Object(value),
        _ => return Ok(registration_unavailable("This installation's supervisor state is invalid. Inspect its local logs before pairing again.")),
    };
    let unavailable = || {
        registration_unavailable("This installation has incomplete or mismatched registration state. Inspect its local logs before pairing again.")
    };
    let Some(machine_id) = machine
        .get("machineId")
        .and_then(Value::as_str)
        .filter(|id| !id.trim().is_empty())
    else {
        return Ok(unavailable());
    };
    if machine["version"] != 1 || !machine["importedFiles"].is_object() {
        return Ok(unavailable());
    }
    let supervisor = &machine["supervisor"];
    if supervisor["machineId"].as_str() != Some(machine_id) {
        return Ok(unavailable());
    }
    let role = &machine["role"];
    // The authenticated remote document may mount before the relaunched CLI
    // adopts the first local bootstrap's newly saved client config. Wait for
    // runtime policy to settle it; this answer never authorizes a handoff.
    if role["coordinator"] == "local"
        && matches!(role["mode"].as_str(), Some("all-in-one" | "server"))
    {
        return Ok(ClientRegistrationStatus::Starting);
    }
    if role["mode"] != "client" || role["coordinator"].as_str().is_none() {
        return Ok(unavailable());
    }
    if let Some(installation) = obj.get("installationId").and_then(Value::as_str) {
        if role["coordinator"] != "remote" && role["coordinator"] != installation {
            return Ok(unavailable());
        }
    }
    for field in ["token", "enrolledPublicKey"] {
        if supervisor.get(field).is_some_and(|value| value.as_str().is_none_or(|value| value.is_empty())) {
            return Ok(unavailable());
        }
    }
    if let Some(setup) = supervisor.get("setupEnrollment") {
        if setup["machineId"].as_str() != Some(machine_id)
            || !["requestId", "publicKey"].iter().all(|field| setup[field].as_str().is_some_and(|value| !value.is_empty()))
            || !["agentExecution", "preauthorized"].iter().all(|field| setup[field].is_boolean()) {
            return Ok(unavailable());
        }
    }
    if supervisor.get("assignment").is_some_and(|assignment| !assignment["server"].is_boolean() || !assignment["agentExecution"].is_boolean()) {
        return Ok(unavailable());
    }
    let registration = &supervisor["registration"];
    if supervisor.get("registration").is_some() && (!registration.is_object()
        || !matches!(registration["state"].as_str(), Some("unregistered" | "pairing" | "enrolled" | "rejected"))
        || registration.get("pendingPairCode").is_some_and(|code| code.as_str().is_none_or(|code| code.is_empty()))) {
        return Ok(unavailable());
    }
    if registration.is_object()
        && registration["serverUrl"]
            .as_str()
            .and_then(|url| registration_endpoint(url).ok())
            .as_deref()
            != Some(endpoint.as_str())
    {
        return Ok(unavailable());
    }
    let connectivity = &machine["connectivity"];
    if let Some(url) = connectivity["serverUrl"].as_str() {
        if registration_endpoint(url).ok().as_deref() != Some(endpoint.as_str()) {
            return Ok(unavailable());
        }
    }
    if supervisor.get("setupEnrollment").is_some() {
        return Ok(ClientRegistrationStatus::Pending);
    }
    if supervisor["assignment"]["server"] != false
        || supervisor["assignment"]["agentExecution"] != false
    {
        return Ok(unavailable());
    }
    // Runtime owns key validation, normal authentication and legacy import. Neither
    // an old missing marker nor a connectivity observation authorizes enrollment.
    // A recovery request only permits the page to ask the authenticated server.
    let recovery = registration.get("recovery");
    if connectivity["state"] == "blocked"
        && connectivity["blockedReason"] != "Error: machine supervisor has no credential; pair it first"
    {
        return Ok(unavailable());
    }
    if registration["state"] == "enrolled" && connectivity["state"] != "unauthorized" {
        let has_token = supervisor["token"].as_str().is_some_and(|token| !token.is_empty());
        let has_key = supervisor["enrolledPublicKey"].as_str().is_some_and(|key| !key.is_empty());
        if (!has_token && !has_key) || (has_key && !dir.join("machine.key").is_file()) {
            return Ok(unavailable());
        }
        return Ok(ClientRegistrationStatus::Enrolled);
    }
    if registration["state"] == "pairing" {
        return Ok(ClientRegistrationStatus::Pending);
    }
    let Some(recovery) = recovery else {
        if registration["state"] == "rejected" {
            return Ok(ClientRegistrationStatus::Rejected { message: "Client registration was refused. Inspect this machine's local logs before pairing again. Automatic registration will not retry.".to_string(), retry: None });
        }
        return Ok(ClientRegistrationStatus::Starting);
    };
    if !recovery.is_object()
        || !matches!(registration["state"].as_str(), Some("unregistered" | "rejected"))
        || recovery.get("publicKey").is_some_and(|key| key.as_str().is_none_or(|key| !key.starts_with("ed25519:") || key.len() != 51))
        || recovery.get("pairCode").is_some_and(|code| code.as_str().is_none_or(|code| code.is_empty()))
    {
        return Ok(unavailable());
    }
    let public_key = recovery.get("publicKey").and_then(Value::as_str).map(str::to_string);
    if public_key.is_some() && !dir.join("machine.key").is_file() {
        return Ok(unavailable());
    }
    if public_key.is_none() && (supervisor.get("token").is_some()
        || supervisor.get("enrolledPublicKey").is_some() || dir.join("machine.key").exists()
        || machine.get("daemon").is_some() || machine.get("legacy").is_some()
        || machine["importedFiles"].as_object().is_none_or(|files| !files.is_empty()))
    {
        return Ok(unavailable());
    }
    // A saved replacement code differs from the failed/absent code captured in
    // the runtime request. It is already a durable handoff, even before restart.
    if obj.get("pairCode") != recovery.get("pairCode") {
        return Ok(ClientRegistrationStatus::Pending);
    }

    let material = serde_json::to_vec(&(
        machine_id,
        server,
        obj.get("uiUrl"),
        recovery,
        obj.get("pairCode"),
        registration.get("state"),
        registration.get("pendingPairCode"),
    ))
    .map_err(|e| e.to_string())?;
    use sha2::{Digest, Sha256};
    let target = format!("sha256:{:x}", Sha256::new()
        .chain_update(b"podium:client-registration:v1\0")
        .chain_update(material).finalize());
    if registration["state"] == "rejected"
        && registration.get("pendingPairCode").is_some()
        && registration.get("pendingPairCode") == recovery.get("pairCode")
    {
        // The supervisor already tried this saved authority. Expose its validated
        // public request only as a fresh-sign-in retry, never as automatic work.
        // Older pages also stop on Rejected. Only the server can authorize a code.
        return Ok(ClientRegistrationStatus::Rejected {
            message: "Client registration was refused. Sign in again to retry with this machine identity.".to_string(),
            retry: Some(ClientRegistrationRequest {
                target,
                machine_id: machine_id.to_string(),
                public_key,
            }),
        });
    }
    Ok(ClientRegistrationStatus::Needed { target, machine_id: machine_id.to_string(), public_key })
}

pub fn client_registration_status(caller_url: &str) -> Result<ClientRegistrationStatus, String> {
    let raw =
        std::fs::read_to_string(state_dir().join("config.json")).map_err(|e| e.to_string())?;
    let config: serde_json::Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    inspect_client_registration(
        config.as_object().ok_or("invalid client config")?,
        caller_url,
    )
}

/// The caller supplies a status receipt, never a target URL or config path. Recheck
/// eligibility and the complete configured target inside the shared write critical section.
pub fn write_client_registration(
    pair_code: &str,
    target: &str,
    caller_url: &str,
) -> Result<(), String> {
    validate_pair_code(pair_code)?;
    update_config_json(|obj| {
        match inspect_client_registration(obj, caller_url)? {
            ClientRegistrationStatus::Needed { target: current, .. } if current == target => {}
            ClientRegistrationStatus::Rejected { retry: Some(request), .. } if request.target == target => {}
            _ => {
                return Err(
                    "client registration state or configured target changed; reopen the app"
                        .to_string(),
                )
            }
        }
        save_pair_code(obj, pair_code);
        Ok(())
    })
}

/// Persist the desktop updater's production channel without disturbing config fields owned by
/// the server. Unlike the hosting transition this is valid before config.json exists: choosing a
/// channel in the app is enough to create the user's override.
pub fn write_update_channel(
    channel: UpdateChannel,
    feed_endpoint: Option<&str>,
) -> Result<(), String> {
    write_channel(channel, feed_endpoint, EndpointRequirement::Required)
}

/// Whether selecting `dev` must come with a feed endpoint.
///
/// It must when a USER picks the channel — there is a source server in front of them, and a
/// dev selection with nowhere to fetch from is a mistake worth refusing. It must not when the
/// shell is merely recording the channel it was BUILT as: nobody has chosen anything yet, and
/// the endpoint is a fact about a server this shell may not have met.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EndpointRequirement {
    Required,
    SeedWithoutOne,
}

fn write_channel(
    channel: UpdateChannel,
    feed_endpoint: Option<&str>,
    requirement: EndpointRequirement,
) -> Result<(), String> {
    let path = state_dir().join("config.json");
    with_config_write_lock(&path, || {
        let mut json = match std::fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str::<serde_json::Value>(&text)
                .map_err(|e| format!("config.json is not valid JSON: {e}"))?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                serde_json::Value::Object(serde_json::Map::new())
            }
            Err(error) => return Err(format!("cannot read {}: {error}", path.display())),
        };
        let obj = json
            .as_object_mut()
            .ok_or_else(|| "config.json is not a JSON object".to_string())?;
        obj.insert(
            "updateChannel".to_string(),
            serde_json::Value::String(channel.as_str().to_string()),
        );
        if channel == UpdateChannel::Dev {
            let given = feed_endpoint.map(str::trim).filter(|e| !e.is_empty());
            let endpoint = match (given, requirement) {
                (Some(endpoint), _) => Some(endpoint),
                // A dev-built shell records `dev` and no endpoint, and the updater reports itself
                // unavailable until an attached source server supplies one. The alternative is
                // worse in both directions: failing here stops the shell from launching at all,
                // and seeding some other channel would leave a test build quietly updating from
                // the feed real installs follow.
                (None, EndpointRequirement::SeedWithoutOne) => None,
                (None, EndpointRequirement::Required) => {
                    return Err("the dev desktop channel needs a feed endpoint".to_string())
                }
            };
            if let Some(endpoint) = endpoint {
                let url =
                    Url::parse(endpoint).map_err(|e| format!("invalid dev update endpoint: {e}"))?;
                if url.scheme() != "https" {
                    return Err("the dev update endpoint must use https".to_string());
                }
                obj.insert(
                    "updateFeedEndpoint".to_string(),
                    serde_json::Value::String(endpoint.to_string()),
                );
            } else {
                // A build-channel seed is not entitled to retain an endpoint whose producer is
                // unknown. In particular, older dev shells accepted loopback HTTP here; pairing a
                // fresh `dev` channel with that stale value arms a release build that Tauri refuses.
                obj.remove("updateFeedEndpoint");
            }
        } else {
            obj.remove("updateFeedEndpoint");
        }
        let out = serde_json::to_string_pretty(&json).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(state_dir())
            .map_err(|e| format!("cannot create {}: {e}", state_dir().display()))?;
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, format!("{out}\n"))
            .map_err(|e| format!("cannot write {}: {e}", tmp.display()))?;
        std::fs::rename(&tmp, &path).map_err(|e| format!("cannot replace config.json: {e}"))
    })
}

/// Give the bundled server the same initial channel as the native updater.
///
/// A release channel is compiled into the desktop shell, but the bundled server resolves its
/// fleet channel from the shared config. Persist the build default before that server starts so
/// first-run onboarding and machine join commands cannot silently fall back to stable. Once a
/// user has chosen a channel, their persisted choice remains authoritative.
pub fn initialize_update_channel(
    configured: Option<UpdateChannel>,
    build: UpdateChannel,
) -> Result<UpdateChannel, String> {
    if let Some(channel) = configured {
        return Ok(channel);
    }
    // Seeding must never be able to stop the shell launching: `main.rs` propagates this error
    // out of Tauri's setup. A dev-built shell has no feed endpoint on first run — the server
    // it will attach to is what supplies one — so recording `dev` without one is the whole
    // difference between a dev shell that boots and one that cannot start.
    write_channel(build, None, EndpointRequirement::SeedWithoutOne)?;
    Ok(build)
}

/// The mode the PAGE is told (`window.__PODIUM_DESKTOP__.launchMode`): what this device was
/// set up as, `all-in-one | server | daemon | client` (POD-5973).
///
/// Every install runs the supervisor since POD-3431, so the supervisor never names the label.
/// `LocalSupervisor` is the device that runs nothing else — its server is elsewhere and it
/// runs no agents — which the page calls `client`: that is what continues first-run setup
/// after connecting to a VPS and what offers hosting agents here. Labelling it
/// after the supervisor told every VPS-connected page `supervisor`, a value it never handled.
pub fn page_launch_mode(action: &LaunchAction) -> &'static str {
    match action {
        LaunchAction::LocalAllInOne => "all-in-one",
        LaunchAction::LocalServerOnly => "server",
        LaunchAction::LocalDaemon { .. } => "daemon",
        LaunchAction::LocalSupervisor { .. } => "client",
    }
}

/// The script injected before page load so the **baked** (tauri-scheme) fallback UI talks to
/// the local backend (Phase 2 serverConfig reads window.__PODIUM_SERVER__ first).
///
/// Served-local loads (`http://127.0.0.1:<port>`) are same-origin with the sidecar and use
/// [`local_served_injection_script`] instead — they must not pin `__PODIUM_SERVER__` to a
/// loopback URL that would override same-origin discovery after a transfer navigation.
pub fn injection_script(port: u16) -> String {
    // The script stays installed when the existing WebView moves to the transferred remote
    // origin. Apply the loopback endpoint only on Tauri's bundled origin so it cannot override
    // the remote page's same-origin server discovery after navigation.
    format!(
        "if (window.location.protocol === 'tauri:' || window.location.hostname === 'tauri.localhost') {{ {}\nwindow.__PODIUM_LOCAL_SETUP__ = true; }}",
        server_injection_script(&format!("ws://127.0.0.1:{port}"))
    )
}

/// Injection for a webview that LOADS the local server's http origin (all-in-one / server mode
/// when the sidecar is reachable). Same-origin discovery covers the relay; local-setup still
/// needs the explicit flag so SetupGate treats this shell as the host box.
///
/// Origin-guarded for the same reason [`injection_script`] is: the script stays installed
/// across navigations, including a runtime-transfer retarget to a REMOTE origin, where this
/// shell is no longer the host box and the flag must not survive.
pub fn local_served_injection_script(port: u16) -> String {
    let origin = serde_json::to_string(&local_served_http_url(port))
        .unwrap_or_else(|_| "\"\"".to_string());
    format!("if (window.location.origin === {origin}) {{ window.__PODIUM_LOCAL_SETUP__ = true; }}")
}

/// The JS condition that is true on EITHER document a local window can show — the baked
/// tauri-scheme fallback, or this shell's served-local origin — and false everywhere else,
/// notably after a runtime transfer has retargeted the window to a remote server.
fn local_document_condition(port: u16) -> String {
    let origin = serde_json::to_string(&local_served_http_url(port))
        .unwrap_or_else(|_| "\"\"".to_string());
    format!("(window.location.protocol === 'tauri:' || window.location.hostname === 'tauri.localhost' || window.location.origin === {origin})")
}

/// Tell the page which build last owned this device's local data, so the BAKED fallback can
/// refuse to run when it is too old for it.
///
/// This is the local half of the skew machinery and it exists because the other half cannot
/// work here: the page normally grades itself against a reachable server's `/version`, and the
/// baked fallback is by definition the case where no server answers. The stamp is a local
/// record — the last `/version` this shell actually read from its own server, persisted across
/// restarts — so the page can still ask "is the UI in the .app older than the data on this
/// disk?" with nothing on the network. [spec:§2.1 durability layer 3]
///
/// Origin-guarded like everything else in the local injection: a remote server's page grades
/// itself against that server, not against this box's history.
pub fn local_build_injection_script(port: u16, stamp: Option<&str>) -> String {
    match stamp {
        Some(stamp) => format!(
            "if {} {{ window.__PODIUM_LOCAL_BUILD__ = {stamp}; }}",
            local_document_condition(port)
        ),
        None => String::new(),
    }
}

/// The one injection a LOCAL (all-in-one / server) window carries, correct at EITHER document
/// this shell can show it: the served `http://127.0.0.1:<port>` origin, or the baked
/// tauri-scheme fallback. Every half is origin-guarded, so the same script stays right when
/// the window MOVES between them ([`ServedOriginWatch`]) or is retargeted to a remote server.
pub fn local_injection_script(port: u16, local_build_stamp: Option<&str>) -> String {
    format!(
        "{}\n{}\n{}",
        injection_script(port),
        local_served_injection_script(port),
        local_build_injection_script(port, local_build_stamp)
    )
}

/// Which document a local-mode window is showing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocalDocument {
    /// The connected local server's own http origin — the UI always matches the server.
    Served,
    /// The baked `frontendDist` in the .app — offline / server-down fallback.
    Baked,
}

/// Decide what a local-host window loads after the sidecar readiness probe.
///
/// Reachable → External `http://127.0.0.1:<port>` (UI always matches the server).
/// Unreachable → baked `frontendDist` (offline / boot-race fallback). The injection is the
/// same either way ([`local_injection_script`]), because the window may move between the two
/// while it runs.
pub fn local_window_target(port: u16, server_reachable: bool) -> WebviewUrl {
    if server_reachable {
        match Url::parse(&local_served_http_url(port)) {
            Ok(url) => WebviewUrl::External(url),
            Err(_) => WebviewUrl::default(),
        }
    } else {
        WebviewUrl::default()
    }
}

/// URL of the BAKED document — what `WebviewUrl::default()` resolves to at runtime, and the
/// navigation target when a served-local window has to fall back.
///
/// Tauri serves the embedded assets from `<scheme>://localhost` everywhere except Windows and
/// Android, which use `http://<scheme>.localhost` (`Manager::tauri_protocol_url`). Two config
/// facts this depends on are pinned by `tauri-conf.test.ts`: no `build.devUrl` (which would
/// replace this URL in dev) and no `useHttpsScheme` (which would make the Windows form https).
pub fn baked_document_url() -> &'static str {
    if cfg!(any(target_os = "windows", target_os = "android")) {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    }
}

/// Which of this shell's own two documents is `current`, or `None` for anything else — which
/// in practice means the window was retargeted to a remote server and is no longer ours to
/// move.
pub fn document_shown(current: &Url, port: u16) -> Option<LocalDocument> {
    if current.scheme() == "tauri" || current.host_str() == Some("tauri.localhost") {
        return Some(LocalDocument::Baked);
    }
    let served = Url::parse(&local_served_http_url(port)).ok()?;
    if current.origin() == served.origin() {
        return Some(LocalDocument::Served);
    }
    None
}

/// Consecutive failed probes before a served-local window falls back to the baked dist.
/// Deliberately several seconds' worth: the shell RESPAWNS its sidecar (see the supervision
/// monitor), so an ordinary restart — including the one an update performs — must not bounce
/// the window through the fallback and lose the page's state.
// One probe per second: retain the served document beyond the parent's 90s
// migration-bearing handover deadline, with 30s for reconnect/rollback.
pub const SERVED_FALLBACK_STREAK: u32 = 120;
pub const SERVER_BOOT_BUDGET_SECS: u64 = 120;
/// Consecutive healthy probes before a fallen-back window returns to the served origin. Lower,
/// because returning is the convergent direction: the served UI is the one that matches the
/// server.
pub const SERVED_RETURN_STREAK: u32 = 2;

/// Tracks the local server's liveness for a window that is already open, and decides when the
/// window should MOVE between the served origin and the baked fallback.
///
/// The boot probe alone is not enough: it answers "was the sidecar up when we opened the
/// window", and killing the server afterwards would otherwise leave the webview parked on a
/// dead origin showing the ENGINE's network error page instead of our reconnect UX.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ServedOriginWatch {
    fail_streak: u32,
    ok_streak: u32,
}

/// How often, in failed probes, a window whose server is gone asks whether the server moved. A
/// signed-in page follows its server within a second or two and keeps its place; this is for the
/// window nobody is signed in to, so it comes later than that.
pub const MOVED_SERVER_PROBES: u32 = 5;

impl ServedOriginWatch {
    /// Whether this failed probe is one at which to look for a finished move.
    pub fn ask_for_move(&self) -> bool {
        self.fail_streak > 0 && self.fail_streak % MOVED_SERVER_PROBES == 0
    }

    /// Feed one probe result for the document currently shown. Returns the document to
    /// navigate to, or `None` to stay put.
    pub fn observe(&mut self, showing: LocalDocument, healthy: bool) -> Option<LocalDocument> {
        if healthy {
            self.fail_streak = 0;
            self.ok_streak = self.ok_streak.saturating_add(1);
        } else {
            self.ok_streak = 0;
            self.fail_streak = self.fail_streak.saturating_add(1);
        }
        let target = match showing {
            LocalDocument::Served if self.fail_streak >= SERVED_FALLBACK_STREAK => {
                LocalDocument::Baked
            }
            LocalDocument::Baked if self.ok_streak >= SERVED_RETURN_STREAK => LocalDocument::Served,
            _ => return None,
        };
        // The navigation is about to change what "showing" means; start the next streak from
        // scratch so one stale count cannot immediately bounce the window back.
        *self = Self::default();
        Some(target)
    }
}

/// Like `injection_script` but for an arbitrary (remote) server URL — used in client/daemon modes.
pub fn server_injection_script(server_url: &str) -> String {
    // serde_json::to_string yields a correctly-escaped JS string literal.
    let lit = serde_json::to_string(server_url).unwrap_or_else(|_| "\"\"".to_string());
    format!("window.__PODIUM_SERVER__ = {lit};")
}

/// Remote-mode (client/daemon) injection: point the window at `server_url` AND tell SetupGate not
/// to expose the remote's setup mutations. The gate may still read the public readiness fact so
/// an unconfigured server directs this client back to its host; older relays without that
/// CORS-enabled endpoint keep their historical pass-through behavior.
pub fn remote_injection_script(server_url: &str) -> String {
    format!(
        "{}\nwindow.__PODIUM_SKIP_SETUP__ = true;",
        server_injection_script(server_url)
    )
}

/// JS shim injected into EVERY window (local and remote modes): route external http(s)
/// URLs — `window.open('_blank')` calls and clicks on external anchors — to the OS
/// browser via the opener plugin. The webview itself (WKWebView on macOS especially)
/// silently drops those, so without this shim agent login links and other external
/// links never open anything. Central here so no web-app caller needs Tauri awareness;
/// the raw plugin invoke avoids adding a Tauri JS dependency to apps/web (same pattern
/// as the __PODIUM_RESTART__ hook). `window.open` returns a stub WindowProxy-alike so
/// callers that probe the return value (e.g. `opened.opener = null`) keep working.
///
/// EXTERNAL IS NOT "CROSS-ORIGIN" (POD-1606). This used to compare against
/// `window.location.origin` alone, which in all-in-one mode is `tauri://localhost`
/// while the server the app talks to is `http://127.0.0.1:<port>` — so a link to the
/// reader's OWN Podium was cross-origin and left the app for Safari. In client mode the
/// window already sits on the server origin, so the identical URL stayed in-app: same
/// link, opposite behaviour, decided by how the app happened to launch. The shim now
/// also counts the injected `__PODIUM_SERVER__` endpoint as ours, read lazily so a
/// window that navigates to a transferred remote origin keeps agreeing with the page.
///
/// A link this shim declines is one the WEB APP must answer — the markdown pipeline and
/// the offer renderer navigate known-Podium links in-page (apps/web/src/lib/markdown.ts,
/// features/chat/OfferText.tsx) — and a caller that wants the OS browser for one of OUR
/// urls asks for it explicitly through `openInSystemBrowser`, which is the mirror of
/// this test (apps/web/src/lib/nativeDesktop.ts).
pub fn opener_shim_script() -> &'static str {
    r#";(() => {
  const t = window.__TAURI_INTERNALS__;
  if (!t || typeof t.invoke !== 'function') return;
  const httpOrigin = (raw) => {
    try {
      const u = new URL(raw);
      const p = u.protocol === 'ws:' ? 'http:' : u.protocol === 'wss:' ? 'https:' : u.protocol;
      if ((p !== 'http:' && p !== 'https:') || !u.hostname) return null;
      return p + '//' + u.hostname + (u.port ? ':' + u.port : '');
    } catch { return null; }
  };
  const activeOrigin = () => {
    const server = window.__PODIUM_SERVER__;
    if (typeof server === 'string') return httpOrigin(server);
    return httpOrigin(window.location.href);
  };
  const isOurs = (origin) => {
    if (origin === null) return false;
    return activeOrigin() === origin;
  };
  const cleanedHref = (raw) => String(raw).replace(/[\t\n\r]/g, '').trim();
  const handoffHref = (href, parsed) => {
    if (/^[\\/][\\/]/.test(href)) {
      const query = href.indexOf('?');
      const fragment = href.indexOf('#');
      const detailAt = query === -1 ? fragment : fragment === -1 ? query : Math.min(query, fragment);
      const address = detailAt === -1 ? href : href.slice(0, detailAt);
      const detail = detailAt === -1 ? '' : href.slice(detailAt);
      return parsed.protocol + address.replace(/\\/g, '/') + detail;
    }
    return parsed.href;
  };
  const externalHref = (raw) => {
    const href = cleanedHref(raw);
    try {
      const base = activeOrigin() || window.location.href;
      const u = new URL(href, base);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      const outgoing = handoffHref(href, u);
      // An authority-relative address is external by definition in the shared
      // resolver, even when it happens to repeat the active server's host.
      // Treating that spelling as ours leaves its target=_blank to WKWebView,
      // which drops both clicks and window.open.
      if (/^[\\/][\\/]/.test(href)) return outgoing;
      // Userinfo is how a link disguises its real host. The protocol resolver
      // refuses it outright, and the two halves have to answer alike: if this
      // one called it ours it would decline, the page would have stamped
      // target=_blank, and WKWebView would drop the click on the floor.
      if (u.username || u.password) return outgoing;
      // `server` is BOOT configuration, never detail for the active replica.
      // The web resolver declines it so the destination can reboot against the
      // selected server; this capture-phase half must therefore hand it out
      // rather than swallowing the blank-target fallback as one of "ours".
      if (u.searchParams.has('server')) return outgoing;
      return isOurs(httpOrigin(u.href)) ? null : outgoing;
    } catch {
      return /^https?:\/\//i.test(href) ? href : null;
    }
  };
  const openExternal = (href) => { t.invoke('plugin:opener|open_url', { url: href }).catch(() => {}); };
  const nativeOpen = window.open.bind(window);
  window.open = (url, target, features) => {
    const href = url == null ? null : externalHref(String(url));
    if (href === null) return nativeOpen(url, target, features);
    openExternal(href);
    return { closed: true, opener: null, close() {}, focus() {} };
  };
  document.addEventListener('click', (e) => {
    if (e.defaultPrevented) return;
    const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a) return;
    const href = externalHref(a.getAttribute('href') || a.href);
    if (href === null) return;
    e.preventDefault();
    openExternal(href);
  }, true);
})();"#
}

/// THE NATIVE CRASH HAND-OFF: panics recorded by the Rust shell on a PREVIOUS
/// run, posted to `logs.crash` by the webview on this one.
///
/// WHY THE NEXT LAUNCH AND NOT THE PANIC ITSELF. A panicking process cannot make
/// an authenticated HTTP call — release builds abort immediately after the hook,
/// and the session cookie lives in the webview's cookie store, not in Rust. So
/// the hook writes the record to disk (`logging`'s pending queue) and the next
/// launch carries it across. This is what every native crash reporter does, and
/// it is why a crash event's `ts` can be older than the launch that filed it.
///
/// The records are EMBEDDED in the script rather than fetched over an IPC
/// command: embedding needs no new capability grant, and the payload is bounded
/// at ten records by the queue that produced it.
///
/// A FAILED POST IS DROPPED, NOT RETRIED. The record is already durable in
/// `desktop-native.ndjson` on the same disk; what is lost is the server-side
/// crash EVENT, and a retry loop against a server that is down would replay a
/// week of panics into an incident that has passed.
pub fn native_crash_report_script(
    pending: &[serde_json::Value],
    machine_id: Option<&str>,
) -> String {
    if pending.is_empty() {
        return String::new();
    }
    // `serde_json` makes the payload safe as a JS literal — quotes, backslashes
    // and control characters are escaped. It does NOT make it safe as HTML, and
    // a panic message is attacker-influenced text in the sense that matters here
    // (any library can panic with any string). `</` → `<\/` closes that gap for
    // good: `\/` is a legal JSON escape that parses back to the same character,
    // so a payload containing a closing script tag cannot terminate a script
    // element if this text is ever placed in one.
    let escape = |json: String| json.replace("</", "<\\/");
    let records = escape(serde_json::to_string(pending).unwrap_or_else(|_| "[]".to_string()));
    let machine = machine_id
        .and_then(|id| serde_json::to_string(id).ok())
        .map(escape)
        .unwrap_or_else(|| "null".to_string());
    format!(
        r#";(() => {{
  const pending = {records};
  const machineId = {machine};
  const httpOrigin = () => {{
    const raw = window.__PODIUM_SERVER__;
    if (raw) {{
      try {{
        const u = new URL(raw);
        if (u.protocol === 'ws:') u.protocol = 'http:';
        else if (u.protocol === 'wss:') u.protocol = 'https:';
        return u.origin;
      }} catch {{}}
    }}
    return window.location.protocol.startsWith('http') ? window.location.origin : null;
  }};
  const post = (origin, record, credentials) => fetch(origin + '/trpc/logs.crash', {{
    method: 'POST',
    credentials,
    headers: {{ 'content-type': 'application/json' }},
    body: JSON.stringify({{
      origin: {{ role: record.role, v: record.v, machineId: machineId ?? undefined }},
      err: record.err,
      // The record IS the snapshot: the native side keeps no ring buffer, and a
      // crash event with an empty snapshot reads as "we lost the context" rather
      // than "there was one line of context and here it is".
      snapshot: [record],
      context: {{ source: 'native-panic', occurredAt: record.ts }},
    }}),
  }});
  const send = () => {{
    const origin = httpOrigin();
    if (!origin) return;
    for (const record of pending) {{
      if (!record || !record.err) continue;
      // Credentialed first — that is the case where a password is configured and
      // the page shares the server's origin. The retry without credentials covers
      // the all-in-one shape, where the page is tauri:// and the server answers
      // cross-origin with a wildcard CORS header that a credentialed fetch
      // refuses; there, no password is configured and the guard lets it through.
      post(origin, record, 'include').catch(() => post(origin, record, 'omit')).catch(() => {{}});
    }}
  }};
  // After load: the cookie and __PODIUM_SERVER__ both have to exist, and a crash
  // report has no reason to compete with first paint.
  if (document.readyState === 'complete') setTimeout(send, 0);
  else window.addEventListener('load', () => setTimeout(send, 0), {{ once: true }});
}})();"#
    )
}

/// Map a ws(s):// relay URL to the http(s):// URL the window should LOAD (ws→http, wss→https);
/// an http/https URL passes through unchanged.
pub fn webview_http_url(server_url: &str) -> String {
    if let Some(rest) = server_url.strip_prefix("wss://") {
        format!("https://{rest}")
    } else if let Some(rest) = server_url.strip_prefix("ws://") {
        format!("http://{rest}")
    } else {
        server_url.to_string()
    }
}

/// Decide what a remote-mode (client/daemon) window loads. The relay page is same-origin with its
/// HTTP API and WebSocket. Validation happens first so an insecure non-loopback page never loads
/// and never reaches the native capability grant path.
///
/// SPLIT HOSTING (PDM-34): when the server told us its UI lives elsewhere, `ui_url` wins and the
/// window loads the app host instead. The page is then NOT same-origin with the API — but it is
/// same-SITE, which is what the 1006 failure and the session cookie both actually turn on, and the
/// app host stamps `window.__PODIUM_SERVER__` into its own shell, so no injection is needed here
/// either. The app host goes through the SAME transport policy as the server: a `ui_url` that will
/// not parse, or that the policy refuses, is IGNORED rather than fatal — the validated server URL
/// still works, and a window on it beats no window at all. Split hosting is never a reason to load
/// a page the policy would refuse.
pub fn remote_window_target(
    server_url: &str,
    ui_url: Option<&str>,
) -> Result<(WebviewUrl, String), String> {
    let url = remote_ui_url(server_url, ui_url)?;
    Ok((WebviewUrl::External(url), String::new()))
}

fn remote_ui_url(server_url: &str, ui_url: Option<&str>) -> Result<Url, String> {
    let server = validated_webview_http_url(server_url)?;
    let ui = ui_url.filter(|url| !url.is_empty())
        .and_then(|url| validated_webview_http_url(url).ok());
    // Keep workspace paths, but never let a server-advertised UI origin
    // change the hosted window or its native capability grant.
    if server.origin().ascii_serialization() == HOSTED_ORIGINS.api {
        let mut target = Url::parse(&HOSTED_ORIGINS.app).expect("build-time app origin");
        if let Some(ui) = ui {
            target.set_path(ui.path());
            target.set_query(ui.query());
            target.set_fragment(ui.fragment());
        }
        return Ok(target);
    }
    Ok(ui.unwrap_or(server))
}

/// The same resolved URL backs both navigation and the native capability grant.
pub fn remote_window_origin_url(server_url: &str, ui_url: Option<&str>) -> String {
    remote_ui_url(server_url, ui_url)
        .map(|url| url.to_string())
        .unwrap_or_else(|_| webview_http_url(server_url))
}

/// One HTTP/1.0 GET against the loopback backend. Returns the status line's code and the
/// response body. Deliberately hand-rolled: the shell has no HTTP client dependency, and the
/// two things it ever asks a loopback server for are `/version` and `/health`.
pub fn local_http_get(
    port: u16,
    path: &str,
    timeout: std::time::Duration,
) -> std::io::Result<(u16, String)> {
    use std::io::{Read, Write};
    use std::net::TcpStream;

    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, timeout)?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    stream.write_all(format!("GET {path} HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n").as_bytes())?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw)?;
    let response = String::from_utf8_lossy(&raw).into_owned();
    let status = response
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .unwrap_or(0);
    let body = response
        .split_once("\r\n\r\n")
        .map(|(_, body)| body.to_string())
        .unwrap_or_default();
    Ok((status, body))
}

/// The JSON object inside a response body, tolerating HTTP chunk framing — a payload this
/// small arrives as a single chunk, so the object itself is intact between the framing lines.
fn json_object_slice(body: &str) -> Option<&str> {
    let start = body.find('{')?;
    let end = body.rfind('}')?;
    (end > start).then(|| &body[start..=end])
}

/// Does this `/version` body come from a Podium server belonging to `expected_instance`?
///
/// Shape first (`wireVersion` + `wireSchemaDigest` are this server's own protocol identity),
/// then instance: a DIFFERENT Podium instance holding the port is just as wrong as a stranger,
/// because its data is not the data this shell's daemon writes. A body with no `instanceId` is
/// accepted on shape alone — that is an older Podium, not an impostor.
pub fn is_podium_version_payload(body: &str, expected_instance: &str) -> bool {
    let Some(slice) = json_object_slice(body) else {
        return false;
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(slice) else {
        return false;
    };
    let Some(object) = value.as_object() else {
        return false;
    };
    if !object.contains_key("wireVersion") || !object.contains_key("wireSchemaDigest") {
        return false;
    }
    match object.get("instanceId").and_then(|id| id.as_str()) {
        Some(id) => id == expected_instance,
        None => true,
    }
}

/// Is OUR local server — this instance's — the thing listening on `port` right now?
///
/// A bare TCP connect is NOT enough, and that is a security boundary rather than a nicety:
/// this answer decides whether the shell LOADS a page from `http://127.0.0.1:<port>`, and
/// `main.rs` grants that origin window controls, the opener, `sql:default` +
/// `sql:allow-execute` and the update bridge (claim/check/install). The port is fixed and
/// unprivileged, so any local process can be listening on it first; the origin has to
/// identify itself as ours before the window is pointed at it.
pub fn probe_local_server(port: u16) -> bool {
    probe_local_server_as(port, &resolve_instance_id())
}

/// [`probe_local_server`] with the instance identity passed in (tests, and callers that
/// already resolved it).
pub fn probe_local_server_as(port: u16, expected_instance: &str) -> bool {
    match local_http_get(port, "/version", std::time::Duration::from_millis(1500)) {
        Ok((200, body)) => is_podium_version_payload(&body, expected_instance),
        _ => false,
    }
}

/// Cheap LIVENESS ping: is something still serving on `port` (`/health` → plaintext `ok`)?
///
/// Deliberately NOT an identity check, and deliberately never the answer to "may the window
/// load this origin" — [`probe_local_server`] owns that question, and every navigation goes
/// through it. This one is for the watchdog's once-a-second "is our server still up", where
/// `/version` would mean spawning `git` on a source host every poll (POD-2048).
pub fn local_server_alive(port: u16) -> bool {
    match local_http_get(port, "/health", std::time::Duration::from_millis(1500)) {
        // `contains` rather than an equality: a 200 is already the liveness fact, and the body
        // may arrive inside HTTP chunk framing.
        Ok((200, body)) => body.contains("ok"),
        _ => false,
    }
}

/// Where the last-seen local build stamp is kept, so it survives a restart into the offline
/// case that needs it.
fn local_build_stamp_path() -> PathBuf {
    state_dir().join("desktop-local-build.json")
}

/// The build-identity subset of a `/version` body, as a compact JSON object.
///
/// Deliberately only the fields `classifySkew` reads plus `appVersion` for the message the
/// user sees: the stamp is injected verbatim into a page, so it carries what the decision
/// needs and nothing else.
pub fn local_build_stamp_from_version(body: &str) -> Option<String> {
    let slice = json_object_slice(body)?;
    let value: serde_json::Value = serde_json::from_str(slice).ok()?;
    let object = value.as_object()?;
    let mut stamp = serde_json::Map::new();
    for field in [
        "wireVersion",
        "minSupportedVersion",
        "wireSchemaDigest",
        "appVersion",
    ] {
        if let Some(value) = object.get(field) {
            stamp.insert(field.to_string(), value.clone());
        }
    }
    // Without a wire version there is nothing to compare, and a stamp that cannot decide
    // anything is worse than none: it would look like an answer.
    stamp.get("wireVersion")?;
    serde_json::to_string(&serde_json::Value::Object(stamp)).ok()
}

/// The stamp written by an earlier run, if any. Best-effort in every direction — a missing or
/// unreadable stamp means the guard has nothing to say, which is the safe answer.
pub fn read_local_build_stamp() -> Option<String> {
    let text = std::fs::read_to_string(local_build_stamp_path()).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    value.as_object()?.get("wireVersion")?;
    serde_json::to_string(&value).ok()
}

/// Persist the stamp for the next boot. Best-effort: this is a guard's input, never a gate on
/// opening the window.
pub fn write_local_build_stamp(stamp: &str) {
    let path = local_build_stamp_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Err(error) = std::fs::write(&path, stamp) {
        log::warn!("could not record the local build stamp: {error}");
    }
}

/// Read the local server's `/version`, record the build stamp it carries, and return it.
/// Falls back to the persisted stamp when the read fails, so a flaky probe never erases what
/// an earlier run established.
pub fn record_local_build_stamp(port: u16) -> Option<String> {
    let fresh = local_http_get(port, "/version", std::time::Duration::from_millis(1500))
        .ok()
        .filter(|(status, _)| *status == 200)
        .and_then(|(_, body)| local_build_stamp_from_version(&body));
    match fresh {
        Some(stamp) => {
            write_local_build_stamp(&stamp);
            Some(stamp)
        }
        None => read_local_build_stamp(),
    }
}

/// Block until this instance's Podium server answers on `port`, or the budget runs out.
/// Returns true if it did.
pub fn wait_for_local_server(port: u16, attempts: u32, delay_ms: u64) -> bool {
    let instance = resolve_instance_id();
    for _ in 0..attempts {
        if probe_local_server_as(port, &instance) {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(delay_ms));
    }
    false
}

/// The mutable desktop payload install. Tauri's app-data directory is Application
/// Support on macOS and the platform data directory elsewhere; tests and managed
/// installations may pin the same location explicitly.
pub fn payload_home(app_data_dir: &Path) -> PathBuf {
    std::env::var("PODIUM_PAYLOAD_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| app_data_dir.join("payload"))
}

fn copy_payload_tree(src: &Path, dst: &Path) -> std::io::Result<()> {
    use std::fs;
    fs::create_dir(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_payload_tree(&from, &to)?;
        } else {
            fs::copy(from, to)?;
        }
    }
    Ok(())
}

/// Strip the download quarantine from the copied seed. The signed app is assessed
/// by Gatekeeper; the mutable payload is subsequently authenticated by the feed's
/// signature and must not inherit the app download's translocation marker.
fn strip_payload_quarantine(path: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        let status = std::process::Command::new("/usr/bin/xattr")
            .args(["-dr", "com.apple.quarantine"])
            .arg(path)
            .status()?;
        if !status.success() {
            return Err(std::io::Error::other(format!(
                "xattr exited with {status} while clearing the payload quarantine"
            )));
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = path;
    Ok(())
}

/// Seed the external payload exactly once. Presence of the directory is the only
/// decision: no version, health, or content judgment can overwrite an install that
/// the fleet updater owns. Cold-start replacement is a separate shared-runtime
/// entry point under an exclusive installation lease. Copying into a sibling and renaming keeps a crash from
/// turning a partial seed into a permanently-present payload directory.
pub fn seed_payload_if_absent(seed: &Path, install: &Path) -> std::io::Result<bool> {
    if install.exists() {
        return Ok(false);
    }
    let parent = install
        .parent()
        .ok_or_else(|| std::io::Error::other("payload install has no parent"))?;
    std::fs::create_dir_all(parent)?;
    let staging = parent.join(format!(".payload-seed-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&staging);
    if let Err(error) = copy_payload_tree(seed, &staging)
        .and_then(|_| ensure_executable(&payload_entrypoint(&staging)))
        .and_then(|_| strip_payload_quarantine(&staging))
        .and_then(|_| std::fs::rename(&staging, install))
    {
        let _ = std::fs::remove_dir_all(&staging);
        if install.exists() {
            return Ok(false);
        }
        return Err(error);
    }
    Ok(true)
}

/// The program the shell starts from a payload install. On Unix that is the `podium` sh
/// launcher, which exports PODIUM_HOME and the web dirs and then execs `podium-cli`.
/// Windows has no sh, and `Command` cannot run the `podium.cmd` launcher (nor should a
/// cmd.exe sit between the shell and the process it supervises), so the shell runs the
/// compiled CLI itself and sets what the launcher would (`payload_launcher_env`).
pub fn payload_entrypoint(install: &Path) -> PathBuf {
    if cfg!(windows) {
        install.join("podium-cli.exe")
    } else {
        install.join("podium")
    }
}

/// What `podium.cmd` exports before running `podium-cli.exe`; empty on Unix, where the
/// `podium` launcher itself does it. A variable the shell's own environment already sets
/// wins, as it does in the launcher.
pub fn payload_launcher_env(install: &Path) -> Vec<(&'static str, PathBuf)> {
    if !cfg!(windows) {
        return Vec::new();
    }
    let mut env = vec![("PODIUM_HOME", install.to_path_buf())];
    for (key, dir) in [("PODIUM_WEB_DIR", "web"), ("PODIUM_MOBILE_WEB_DIR", "mobile")] {
        if std::env::var_os(key).is_none() {
            env.push((key, install.join(dir)));
        }
    }
    env
}

/// Ensure a payload entrypoint is executable without ever copying or refreshing it.
/// Seeding, eligible cold-start delivery and fleet grants own payload writes.
pub fn ensure_executable(path: &Path) -> std::io::Result<PathBuf> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(path)?.permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(path, perms)?;
    }
    // No mode bits to set on Windows, but a missing entrypoint must fail here, by name,
    // not later as a bare "cannot find the file specified" from the spawn.
    #[cfg(not(unix))]
    std::fs::metadata(path)?;
    Ok(path.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::updater::resolve_update_channel;
    use std::sync::Mutex;

    // Serializes tests that mutate the PODIUM_STATE_DIR env var (env is process-global).
    static ENV_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn pick_free_port_is_nonzero() {
        assert!(pick_free_port() > 0);
    }

    /// The ports `@podium/runtime` `defaultInstancePorts(id).server` derives for these ids.
    /// Computed from the TypeScript, pinned here: the two runtimes MUST agree, because the
    /// shell resolves the origin it loads and the sidecar resolves the port it binds.
    const TS_INSTANCE_SERVER_PORTS: &[(&str, u16)] =
        &[("default", 18787), ("work", 37952), ("edge", 25364), ("a", 26660)];

    #[test]
    fn instance_default_ports_match_the_typescript_derivation() {
        for (id, expected) in TS_INSTANCE_SERVER_PORTS {
            assert_eq!(default_instance_server_port(id), *expected, "instance {id}");
        }
    }

    #[test]
    fn resolve_instance_id_falls_back_to_default_for_anything_malformed() {
        let _guard = ENV_LOCK.lock().unwrap();
        let prev = std::env::var_os("PODIUM_INSTANCE");
        for (raw, expected) in [
            ("", "default"),
            ("  ", "default"),
            ("work", "work"),
            ("  work  ", "work"),
            ("Work", "default"),
            ("9work", "default"),
            ("work_two", "default"),
            (
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", // 33 chars — one over the limit
                "default",
            ),
        ] {
            std::env::set_var("PODIUM_INSTANCE", raw);
            assert_eq!(resolve_instance_id(), expected, "PODIUM_INSTANCE={raw:?}");
        }
        match prev {
            Some(value) => std::env::set_var("PODIUM_INSTANCE", value),
            None => std::env::remove_var("PODIUM_INSTANCE"),
        }
    }

    #[test]
    fn resolve_local_port_is_instance_aware_so_two_shells_cannot_share_an_origin() {
        let _guard = ENV_LOCK.lock().unwrap();
        let prev_port = std::env::var_os("PODIUM_PORT");
        let prev_instance = std::env::var_os("PODIUM_INSTANCE");
        std::env::remove_var("PODIUM_PORT");
        std::env::remove_var("PODIUM_INSTANCE");
        assert_eq!(resolve_local_port(&DesktopConfig::default()), DEFAULT_LOCAL_PORT);
        std::env::set_var("PODIUM_INSTANCE", "work");
        assert_eq!(resolve_local_port(&DesktopConfig::default()), 37952);
        // An explicit port still wins over the per-instance default.
        assert_eq!(
            resolve_local_port(&DesktopConfig {
                port: Some(19191),
                ..DesktopConfig::default()
            }),
            19191
        );
        match prev_instance {
            Some(value) => std::env::set_var("PODIUM_INSTANCE", value),
            None => std::env::remove_var("PODIUM_INSTANCE"),
        }
        match prev_port {
            Some(value) => std::env::set_var("PODIUM_PORT", value),
            None => std::env::remove_var("PODIUM_PORT"),
        }
    }

    #[test]
    fn resolve_local_port_matches_runtime_precedence() {
        let _guard = ENV_LOCK.lock().unwrap();
        let prev = std::env::var_os("PODIUM_PORT");
        let prev_instance = std::env::var_os("PODIUM_INSTANCE");
        std::env::remove_var("PODIUM_PORT");
        std::env::remove_var("PODIUM_INSTANCE");
        assert_eq!(resolve_local_port(&DesktopConfig::default()), DEFAULT_LOCAL_PORT);
        assert_eq!(
            resolve_local_port(&DesktopConfig {
                port: Some(19191),
                ..DesktopConfig::default()
            }),
            19191
        );
        std::env::set_var("PODIUM_PORT", "20202");
        assert_eq!(
            resolve_local_port(&DesktopConfig {
                port: Some(19191),
                ..DesktopConfig::default()
            }),
            20202
        );
        std::env::set_var("PODIUM_PORT", "nope");
        assert_eq!(
            resolve_local_port(&DesktopConfig {
                port: Some(19191),
                ..DesktopConfig::default()
            }),
            19191
        );
        match prev {
            Some(value) => std::env::set_var("PODIUM_PORT", value),
            None => std::env::remove_var("PODIUM_PORT"),
        }
        match prev_instance {
            Some(value) => std::env::set_var("PODIUM_INSTANCE", value),
            None => std::env::remove_var("PODIUM_INSTANCE"),
        }
    }

    #[test]
    fn windows_state_dir_uses_the_native_profile_without_home() {
        let resolved = state_dir_from_parts(
            None,
            None,
            Some(PathBuf::from(r"C:\Users\Ada")),
            None,
            None,
            PathBuf::from(r"C:\Temp"),
            true,
        );
        assert_eq!(resolved, PathBuf::from(r"C:\Users\Ada").join(".podium"));
    }

    #[test]
    fn windows_state_dir_prefers_userprofile_to_a_posix_shell_home() {
        let resolved = state_dir_from_parts(
            None,
            Some(PathBuf::from("/c/Users/wrong")),
            Some(PathBuf::from(r"C:\Users\Ada")),
            None,
            None,
            PathBuf::from(r"C:\Temp"),
            true,
        );
        assert_eq!(resolved, PathBuf::from(r"C:\Users\Ada").join(".podium"));
    }


    #[test]
    fn injection_script_embeds_the_port() {
        let s = injection_script(18799);
        assert!(s.contains("ws://127.0.0.1:18799"));
        assert!(s.contains("__PODIUM_SERVER__"));
        assert!(s.contains("window.location.protocol === 'tauri:'"));
        assert!(s.contains("__PODIUM_LOCAL_SETUP__ = true"));
    }

    #[test]
    fn local_window_target_loads_loopback_when_reachable() {
        let url = local_window_target(18787, true);
        assert!(matches!(url, WebviewUrl::External(u) if u.as_str() == "http://127.0.0.1:18787/"));
    }

    #[test]
    fn local_window_target_falls_back_to_baked_when_unreachable() {
        assert!(!matches!(
            local_window_target(18787, false),
            WebviewUrl::External(_)
        ));
    }

    #[test]
    fn local_served_injection_guards_the_local_setup_flag_by_origin() {
        // The script survives a retarget to a remote origin, so the flag must not.
        let script = local_served_injection_script(18787);
        assert!(script.contains("window.location.origin === \"http://127.0.0.1:18787\""));
        assert!(script.contains("__PODIUM_LOCAL_SETUP__ = true"));
    }

    #[test]
    fn local_injection_script_is_correct_at_both_documents_a_local_window_can_show() {
        // One script, installed once, guarding each half by the origin it belongs to — the
        // window MOVES between the served origin and the baked dist while it runs.
        let script = local_injection_script(18787, None);
        assert!(script.contains("window.location.protocol === 'tauri:'"));
        assert!(script.contains("ws://127.0.0.1:18787"));
        assert!(script.contains("window.location.origin === \"http://127.0.0.1:18787\""));
        assert_eq!(script.matches("__PODIUM_LOCAL_SETUP__ = true").count(), 2);
        // No stamp recorded yet — the guard gets nothing rather than a value that cannot
        // decide anything.
        assert!(!script.contains("__PODIUM_LOCAL_BUILD__"));
    }

    #[test]
    fn local_build_injection_hands_the_page_the_stamp_on_local_documents_only() {
        let stamp = "{\"wireVersion\":7,\"wireSchemaDigest\":\"abc\"}";
        let script = local_build_injection_script(18787, Some(stamp));
        assert!(script.contains(&format!("window.__PODIUM_LOCAL_BUILD__ = {stamp};")));
        assert!(script.contains("window.location.protocol === 'tauri:'"));
        assert!(script.contains("window.location.origin === \"http://127.0.0.1:18787\""));
        assert_eq!(local_build_injection_script(18787, None), "");
    }

    #[test]
    fn local_build_stamp_keeps_the_fields_the_skew_decision_reads() {
        let body = "{\"wireVersion\":7,\"minSupportedVersion\":5,\"wireSchemaDigest\":\"abc\",\"appVersion\":\"0.1.1\",\"instanceId\":\"default\",\"feedScoping\":\"device-scoped\"}";
        let stamp = local_build_stamp_from_version(body).expect("a /version body yields a stamp");
        let value: serde_json::Value = serde_json::from_str(&stamp).expect("stamp is JSON");
        let object = value.as_object().expect("stamp is an object");
        assert_eq!(object.len(), 4, "only the decision's fields travel: {stamp}");
        assert_eq!(object["wireVersion"], serde_json::json!(7));
        assert_eq!(object["minSupportedVersion"], serde_json::json!(5));
        assert_eq!(object["wireSchemaDigest"], serde_json::json!("abc"));
        assert_eq!(object["appVersion"], serde_json::json!("0.1.1"));
        // A stamp that cannot decide anything would look like an answer, so there is none.
        assert_eq!(
            local_build_stamp_from_version("{\"appVersion\":\"0.1.1\"}"),
            None
        );
        assert_eq!(local_build_stamp_from_version("not json"), None);
    }

    #[test]
    fn local_build_stamp_round_trips_through_the_state_dir() {
        with_state_dir("local-build-stamp", None, || {
            assert_eq!(read_local_build_stamp(), None);
            write_local_build_stamp("{\"wireVersion\":7,\"wireSchemaDigest\":\"abc\"}");
            let stamp = read_local_build_stamp().expect("the stamp survives the write");
            assert!(stamp.contains("\"wireVersion\":7"));
            // Garbage on disk reads as "nothing recorded", never as a decision.
            write_local_build_stamp("{\"appVersion\":\"0.1.1\"}");
            assert_eq!(read_local_build_stamp(), None);
        });
    }

    #[test]
    fn document_shown_names_our_two_documents_and_nothing_else() {
        let baked = Url::parse(baked_document_url()).expect("baked URL parses");
        assert_eq!(document_shown(&baked, 18787), Some(LocalDocument::Baked));
        assert_eq!(
            document_shown(&Url::parse("http://tauri.localhost/workspace").unwrap(), 18787),
            Some(LocalDocument::Baked)
        );
        assert_eq!(
            document_shown(&Url::parse("http://127.0.0.1:18787/workspace").unwrap(), 18787),
            Some(LocalDocument::Served)
        );
        // A different port is a different origin — and a REMOTE origin is not ours to move.
        assert_eq!(
            document_shown(&Url::parse("http://127.0.0.1:19999/").unwrap(), 18787),
            None
        );
        assert_eq!(
            document_shown(&Url::parse("https://podium.example/").unwrap(), 18787),
            None
        );
    }

    #[test]
    fn served_watch_asks_for_a_finished_move_long_before_it_falls_back() {
        for showing in [LocalDocument::Served, LocalDocument::Baked] {
            let mut watch = ServedOriginWatch::default();
            assert!(!watch.ask_for_move());
            let asked: Vec<u32> = (1..=2 * MOVED_SERVER_PROBES)
                .filter(|_| {
                    assert_eq!(watch.observe(showing, false), None);
                    watch.ask_for_move()
                })
                .collect();
            assert_eq!(asked, [MOVED_SERVER_PROBES, 2 * MOVED_SERVER_PROBES]);
            watch.observe(showing, true);
            assert!(!watch.ask_for_move(), "a server that answers has not moved");
        }
    }

    #[test]
    fn served_watch_falls_back_only_after_a_sustained_outage() {
        let mut watch = ServedOriginWatch::default();
        for _ in 0..(SERVED_FALLBACK_STREAK - 1) {
            assert_eq!(watch.observe(LocalDocument::Served, false), None);
        }
        assert_eq!(
            watch.observe(LocalDocument::Served, true),
            None,
            "one healthy probe clears the streak"
        );
        for _ in 0..(SERVED_FALLBACK_STREAK - 1) {
            assert_eq!(watch.observe(LocalDocument::Served, false), None);
        }
        assert_eq!(
            watch.observe(LocalDocument::Served, false),
            Some(LocalDocument::Baked)
        );
    }

    #[test]
    fn served_watch_returns_to_the_server_once_it_is_back() {
        let mut watch = ServedOriginWatch::default();
        for _ in 0..(SERVED_RETURN_STREAK - 1) {
            assert_eq!(watch.observe(LocalDocument::Baked, true), None);
        }
        assert_eq!(
            watch.observe(LocalDocument::Baked, true),
            Some(LocalDocument::Served)
        );
        // The streak resets with the navigation, so the very next probe cannot bounce it.
        assert_eq!(watch.observe(LocalDocument::Served, false), None);
    }

    #[test]
    fn server_injection_script_embeds_remote_url() {
        let s = server_injection_script("wss://relay.example:443");
        assert!(s.contains("wss://relay.example:443"));
        assert!(s.contains("__PODIUM_SERVER__"));
    }

    #[test]
    fn remote_injection_script_sets_server_and_skip_setup() {
        let s = remote_injection_script("https://relay.example:55555");
        assert!(s.contains("https://relay.example:55555"));
        assert!(s.contains("__PODIUM_SERVER__"));
        assert!(s.contains("__PODIUM_SKIP_SETUP__ = true"));
    }

    #[test]
    fn opener_shim_routes_external_urls_via_opener_plugin() {
        let s = opener_shim_script();
        assert!(s.contains("plugin:opener|open_url"));
        assert!(s.contains("window.open ="));
        assert!(s.contains("addEventListener('click'"));
        // Must be a no-op wherever the Tauri IPC bridge is absent (plain browsers/PWA).
        assert!(s.contains("__TAURI_INTERNALS__"));
    }

    #[test]
    fn no_pending_crashes_injects_no_script_at_all() {
        // Not "an empty IIFE": the common case is zero panics, and every launch
        // paying for a script that does nothing is a cost with no reader.
        assert_eq!(native_crash_report_script(&[], Some("machine-1")), "");
    }

    #[test]
    fn the_crash_script_posts_each_record_to_logs_crash() {
        let record = serde_json::json!({
            "ts": "2026-08-11T14:03:22.847Z",
            "level": "error",
            "ns": "desktop:panic",
            "msg": "native shell panicked",
            "role": "desktop-native",
            "v": "0.1.0",
            "err": { "name": "RustPanic", "message": "boom", "stack": "RustPanic: boom" },
        });
        let script = native_crash_report_script(&[record], Some("machine-1"));
        assert!(script.contains("/trpc/logs.crash"));
        assert!(script.contains("\"machine-1\""));
        assert!(script.contains("RustPanic"));
        // ws→http: in the all-in-one shape the page is tauri:// and the server
        // is only reachable through the injected __PODIUM_SERVER__ relay URL.
        assert!(script.contains("u.protocol = 'http:'"));
        assert!(script.contains("__PODIUM_SERVER__"));
        // Credentialed first, then the uncredentialed retry for the wildcard-CORS
        // all-in-one case; without the fallback a local install files nothing.
        assert!(script.contains("'include'"));
        assert!(script.contains("'omit'"));
    }

    #[test]
    fn a_crash_message_with_a_quote_cannot_break_out_of_the_script() {
        let record = serde_json::json!({
            "err": { "name": "RustPanic", "message": "</script><script>alert('x')//\" \n" },
            "role": "desktop-native",
        });
        let script = native_crash_report_script(&[record], None);
        // serde_json escapes the payload, so the injected text carries no raw
        // closing tag and no unescaped newline inside the string literal.
        assert!(!script.contains("</script>"));
        assert!(script.contains("machineId = null"));
    }

    #[test]
    fn webview_http_url_maps_ws_schemes_to_http() {
        assert_eq!(webview_http_url("wss://h:55555"), "https://h:55555");
        assert_eq!(webview_http_url("ws://h:18787"), "http://h:18787");
        assert_eq!(webview_http_url("https://h:55555"), "https://h:55555");
        assert_eq!(webview_http_url("http://h:1"), "http://h:1");
    }

    #[test]
    fn desktop_transport_allows_plaintext_localhost() {
        assert!(validate_server_transport("http://localhost:18787").is_ok());
        assert!(validate_server_transport("ws://localhost:18787").is_ok());
    }

    #[test]
    fn desktop_transport_allows_the_whole_ipv4_loopback_block() {
        assert!(validate_server_transport("http://127.0.0.1:18787").is_ok());
        assert!(validate_server_transport("ws://127.255.42.9:18787").is_ok());
    }

    #[test]
    fn desktop_transport_allows_ipv6_loopback() {
        assert!(validate_server_transport("http://[::1]:18787").is_ok());
        assert!(validate_server_transport("ws://[::1]:18787").is_ok());
    }

    #[test]
    fn desktop_transport_rejects_plaintext_private_lan_servers() {
        for url in ["http://192.168.1.20:18787", "ws://10.0.0.8:18787"] {
            let error = validate_server_transport(url).expect_err(url);
            assert!(error.contains("require HTTPS or WSS"), "{error}");
        }
    }

    #[test]
    fn desktop_transport_rejects_plaintext_public_servers() {
        for url in ["http://podium.example", "ws://203.0.113.8:18787"] {
            let error = validate_server_transport(url).expect_err(url);
            assert!(error.contains("require HTTPS or WSS"), "{error}");
        }
    }

    #[test]
    fn desktop_transport_accepts_secure_remote_servers() {
        assert!(validate_server_transport("https://podium.example").is_ok());
        assert!(validate_server_transport("wss://relay.example:55555").is_ok());
    }

    #[test]
    fn desktop_navigation_preserves_bundled_and_secure_documents() {
        for raw in [
            "tauri://localhost/",
            "http://tauri.localhost/",
            "https://podium.example/workspace",
            "http://[::1]:18787/",
        ] {
            let url = Url::parse(raw).expect(raw);
            assert!(validate_desktop_navigation(&url).is_ok(), "{raw}");
        }
    }

    #[test]
    fn desktop_navigation_allows_hostless_iframe_documents() {
        for raw in [
            "about:blank",
            "about:srcdoc",
            "about:srcdoc#preview",
            "blob:null/3c1a6d0e",
            "blob:https://app.podium.do/3c1a6d0e",
        ] {
            let url = Url::parse(raw).expect(raw);
            assert_eq!(url.host_str(), None, "{raw}");
            assert!(validate_desktop_navigation(&url).is_ok(), "{raw}");
        }
    }

    #[test]
    fn desktop_navigation_rejects_other_hostless_documents() {
        for raw in [
            "about:config",
            "data:text/html,preview",
            "file:///tmp/preview.html",
        ] {
            let url = Url::parse(raw).expect(raw);
            let error = validate_desktop_navigation(&url).expect_err(raw);
            assert_eq!(error, "server URL has no host", "{raw}");
        }
    }

    #[test]
    fn desktop_navigation_rejects_plaintext_redirects_and_location_changes() {
        for raw in [
            "http://192.168.1.20/redirected",
            "http://podium.example/script-target",
        ] {
            let url = Url::parse(raw).expect(raw);
            let error = validate_desktop_navigation(&url).expect_err(raw);
            assert!(error.contains("require HTTPS or WSS"), "{error}");
        }
    }

    #[test]
    fn cloud_first_run_skips_local_server_and_consumes_intent_once() {
        with_state_dir("cloud-first-run", None, || {
            assert!(needs_server_choice());
            choose_server(true).unwrap();
            assert!(!needs_server_choice());
            assert!(choose_server(false).is_err());
            let cfg = read_config();
            assert!(matches!(
                resolve_launch(cfg.mode.as_deref(), cfg.server_url.as_deref(), cfg.ui_url.as_deref()),
                LaunchAction::LocalSupervisor { .. }
            ));
            assert!(take_cloud_sign_in(&cfg).unwrap());
            assert!(!take_cloud_sign_in(&read_config()).unwrap());
            assert_eq!(cfg.ui_url.as_deref(), Some(HOSTED_ORIGINS.app.as_str()));
        });
    }

    #[test]
    fn own_server_first_run_keeps_local_setup() {
        with_state_dir("own-first-run", None, || {
            choose_server(false).unwrap();
            assert!(!needs_server_choice());
            assert!(choose_server(true).is_err());
            let cfg = read_config();
            assert_eq!(resolve_launch(cfg.mode.as_deref(), cfg.server_url.as_deref(), cfg.ui_url.as_deref()),
                LaunchAction::LocalAllInOne);
            assert!(!take_cloud_sign_in(&cfg).unwrap());
        });
    }

    #[test]
    fn hosted_navigation_and_capability_both_use_the_current_app_origin() {
        let api = HOSTED_ORIGINS.api.replacen("https://", "wss://", 1);
        for configured in [None, Some("https://unrelated.example/w/anna?tab=one#issue")] {
            let (target, _) = remote_window_target(&api, configured).unwrap();
            let WebviewUrl::External(target) = target else { panic!("expected remote page") };
            assert_eq!(target.origin().ascii_serialization(), HOSTED_ORIGINS.app);
            assert_eq!(remote_window_origin_url(&api, configured), target.as_str());
            if configured.is_some() {
                assert_eq!(target.path(), "/w/anna");
                assert_eq!(target.query(), Some("tab=one"));
                assert_eq!(target.fragment(), Some("issue"));
            }
        }
        let (target, _) = remote_window_target("https://self.example", Some("https://app.podium.do")).unwrap();
        let WebviewUrl::External(target) = target else { panic!("expected remote page") };
        assert_eq!(target.host_str(), Some("app.podium.do"));
    }

    #[test]
    fn remote_window_target_loads_the_secure_relay_url_directly() {
        let (url, injection) = remote_window_target("https://relay.example:55555", None)
            .expect("secure remote transport is allowed");
        // Same-origin load: an external relay URL, and NO injected server global.
        assert!(
            matches!(url, WebviewUrl::External(u) if u.as_str() == "https://relay.example:55555/")
        );
        assert_eq!(injection, "");
    }

    #[test]
    fn remote_window_target_rejects_an_invalid_or_insecure_url() {
        assert!(remote_window_target("not a url", None).is_err());
        assert!(remote_window_target("http://podium.example", None).is_err());
    }

    #[test]
    fn page_launch_mode_keeps_a_client_config_a_client_for_the_page() {
        // Every install runs the supervisor (POD-3431), so it never names the label. A desktop
        // whose server is elsewhere and which runs no agents is a client to the page, whether
        // its config says client or supervisor (POD-5973).
        for mode in ["client", "supervisor"] {
            let remote_only = resolve_launch(Some(mode), Some("wss://vps.example"), None);
            assert_eq!(page_launch_mode(&remote_only), "client", "config mode {mode}");
        }
        let daemon = resolve_launch(Some("daemon"), Some("wss://vps.example"), None);
        assert_eq!(page_launch_mode(&daemon), "daemon");
        let local = resolve_launch(Some("all-in-one"), None, None);
        assert_eq!(page_launch_mode(&local), "all-in-one");
        assert_eq!(page_launch_mode(&resolve_launch(None, None, None)), "all-in-one");
        let server = resolve_launch(Some("server"), None, None);
        assert_eq!(page_launch_mode(&server), "server");
    }

    #[test]
    fn resolve_launch_client_with_url_owns_a_supervisor() {
        assert_eq!(
            resolve_launch(Some("client"), Some("ws://h:1"), None),
            LaunchAction::LocalSupervisor {
                server_url: "ws://h:1".to_string(),
                ui_url: None,
            }
        );
    }

    #[test]
    fn resolve_launch_daemon_with_url_is_local_daemon() {
        assert_eq!(
            resolve_launch(Some("daemon"), Some("ws://h:1"), None),
            LaunchAction::LocalDaemon {
                server_url: "ws://h:1".to_string(),
                ui_url: None,
            }
        );
    }

    #[test]
    fn resolve_launch_supervisor_with_url_is_zero_child_parent() {
        assert_eq!(
            resolve_launch(Some("supervisor"), Some("ws://h:1"), None),
            LaunchAction::LocalSupervisor {
                server_url: "ws://h:1".to_string(),
                ui_url: None,
            }
        );
    }

    #[test]
    fn resolve_launch_all_in_one_is_local() {
        assert_eq!(
            resolve_launch(Some("all-in-one"), None, None),
            LaunchAction::LocalAllInOne
        );
    }

    #[test]
    fn resolve_launch_server_mode_is_server_only() {
        // #176: a hub-only box must NOT get a local daemon + agents.
        assert_eq!(
            resolve_launch(Some("server"), None, None),
            LaunchAction::LocalServerOnly
        );
        // A stray serverUrl in config doesn't change it — the server runs locally.
        assert_eq!(
            resolve_launch(Some("server"), Some("ws://h:1"), None),
            LaunchAction::LocalServerOnly
        );
    }

    #[test]
    fn resolve_launch_unset_is_local() {
        assert_eq!(resolve_launch(None, None, None), LaunchAction::LocalAllInOne);
    }

    #[test]
    fn resolve_launch_client_without_url_falls_back_to_local() {
        // No serverUrl → can't connect remotely; behave as all-in-one rather than break.
        assert_eq!(
            resolve_launch(Some("client"), None, None),
            LaunchAction::LocalAllInOne
        );
        assert_eq!(
            resolve_launch(Some("daemon"), Some(""), None),
            LaunchAction::LocalAllInOne
        );
    }

    /// PDM-34: under split hosting the UI is a different origin from the API, and the
    /// window has to follow the UI while everything else keeps following the server.
    #[test]
    fn resolve_launch_carries_the_ui_url_on_both_remote_modes() {
        assert_eq!(
            resolve_launch(
                Some("client"),
                Some("wss://api.meetpodium.com"),
                Some("https://app.meetpodium.com")
            ),
            LaunchAction::LocalSupervisor {
                server_url: "wss://api.meetpodium.com".to_string(),
                ui_url: Some("https://app.meetpodium.com".to_string()),
            }
        );
        assert_eq!(
            resolve_launch(
                Some("daemon"),
                Some("wss://api.meetpodium.com"),
                Some("https://app.meetpodium.com")
            ),
            LaunchAction::LocalDaemon {
                server_url: "wss://api.meetpodium.com".to_string(),
                ui_url: Some("https://app.meetpodium.com".to_string()),
            }
        );
    }

    #[test]
    fn resolve_launch_treats_an_empty_ui_url_as_absent() {
        assert_eq!(
            resolve_launch(Some("client"), Some("wss://api.example"), Some("")),
            LaunchAction::LocalSupervisor {
                server_url: "wss://api.example".to_string(),
                ui_url: None,
            }
        );
    }

    #[test]
    fn resolve_launch_ui_url_alone_is_not_a_mode() {
        // It changes what a remote window LOADS; it never decides that this box is remote.
        assert_eq!(
            resolve_launch(Some("client"), None, Some("https://app.meetpodium.com")),
            LaunchAction::LocalAllInOne
        );
        assert_eq!(
            resolve_launch(Some("server"), Some("wss://h:1"), Some("https://app.example")),
            LaunchAction::LocalServerOnly
        );
    }

    #[test]
    fn remote_window_target_loads_the_app_host_when_the_server_advertised_one() {
        let (url, injection) = remote_window_target(
            "wss://api.meetpodium.com",
            Some("https://app.meetpodium.com"),
        )
        .expect("secure remote transport is allowed");
        assert!(
            matches!(url, WebviewUrl::External(u) if u.as_str() == "https://app.meetpodium.com/")
        );
        // Still none: the app host stamps __PODIUM_SERVER__ into its own shell.
        assert_eq!(injection, "");
    }

    #[test]
    fn remote_window_target_ignores_an_unusable_ui_url_and_keeps_the_server() {
        // A window on the server URL beats no window at all. `http://app.example` is the
        // security case: split hosting must not become a way past the transport policy.
        for bad in ["not a url", "file:///etc/passwd", "", "http://app.example"] {
            let (url, injection) = remote_window_target("https://relay.example:55555", Some(bad))
                .expect("the server URL is still secure");
            let loaded = match url {
                WebviewUrl::External(u) => u.to_string(),
                other => panic!("expected an external URL, got {other:?}"),
            };
            assert_eq!(
                loaded, "https://relay.example:55555/",
                "ui_url {bad:?} should have been ignored"
            );
            assert_eq!(injection, "");
        }
    }

    #[test]
    fn remote_window_origin_url_is_the_origin_the_window_actually_loads() {
        // The IPC capability grants are derived from this; if it disagreed with
        // remote_window_target the native bridge would be granted to nobody.
        assert_eq!(
            remote_window_origin_url(
                "wss://api.meetpodium.com",
                Some("https://app.meetpodium.com")
            ),
            "https://app.meetpodium.com/"
        );
        assert_eq!(
            remote_window_origin_url("wss://relay.example:55555", None),
            "https://relay.example:55555/"
        );
        assert_eq!(
            remote_window_origin_url("wss://relay.example:55555", Some("not a url")),
            "https://relay.example:55555/"
        );
        // A ui_url the transport policy refuses is not the loaded origin either.
        assert_eq!(
            remote_window_origin_url("wss://relay.example:55555", Some("http://app.example")),
            "https://relay.example:55555/"
        );
    }

    #[test]
    fn read_config_reads_the_ui_url() {
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = std::env::temp_dir().join(format!("podium-cfg-uiurl-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        let prev = std::env::var("PODIUM_STATE_DIR").ok();
        std::env::set_var("PODIUM_STATE_DIR", &tmp);

        let split_hosted = concat!(
            r#"{"mode":"daemon","serverUrl":"wss://api.meetpodium.com","#,
            r#""uiUrl":"https://app.meetpodium.com"}"#
        );
        std::fs::write(tmp.join("config.json"), split_hosted).unwrap();
        assert_eq!(
            read_config().ui_url.as_deref(),
            Some("https://app.meetpodium.com")
        );

        // A self-hosted config has no such key, and an empty one is not a value.
        std::fs::write(
            tmp.join("config.json"),
            r#"{"mode":"daemon","serverUrl":"wss://relay","uiUrl":""}"#,
        )
        .unwrap();
        assert_eq!(read_config().ui_url, None);
        std::fs::write(
            tmp.join("config.json"),
            r#"{"mode":"daemon","serverUrl":"wss://relay"}"#,
        )
        .unwrap();
        assert_eq!(read_config().ui_url, None);

        match prev {
            Some(v) => std::env::set_var("PODIUM_STATE_DIR", v),
            None => std::env::remove_var("PODIUM_STATE_DIR"),
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn transferred_session_cookie_is_scoped_and_keeps_security_flags() {
        let cookie = session_cookie_for_target("secret-test-value", "wss://new.example:55555")
            .expect("cookie target should be valid");
        assert_eq!(cookie.name(), "__Secure-podium.session_token");
        assert_eq!(cookie.value(), "secret-test-value");
        assert_eq!(cookie.domain(), Some("new.example"));
        assert_eq!(cookie.path(), Some("/"));
        assert_eq!(cookie.secure(), Some(true));
        assert_eq!(cookie.http_only(), Some(true));
        assert_eq!(cookie.same_site(), Some(SameSite::Lax));
        assert!(cookie.expires().is_none());
        assert!(cookie.max_age().is_none());

        let local = session_cookie_for_target("secret-test-value", "ws://127.0.0.1:9123")
            .expect("http target should be valid");
        assert_eq!(local.name(), "podium.session_token");
        assert_eq!(local.domain(), Some("127.0.0.1"));
        assert_eq!(local.secure(), Some(false));
    }

    #[test]
    fn transferred_session_cookie_rejects_non_http_targets() {
        assert!(session_cookie_for_target("secret-test-value", "file:///tmp/server").is_err());
        assert!(session_cookie_for_target("secret-test-value", "not a URL").is_err());
    }

    /// The journal as the server's own class writes it; the server's test keeps the file current
    /// (`apps/server/src/modules/server-transfer/journal.vectors.test.ts`).
    fn journal_vectors() -> serde_json::Value {
        serde_json::from_str(include_str!(
            "../../../../packages/protocol/src/server-transfer-journal.vectors.json"
        ))
        .unwrap()
    }

    const VECTOR_TRANSFER_ID: &str = "11111111-1111-4111-8111-111111111111";

    fn transfer_marker(state: &str, public_url: &str) -> String {
        let mut entry = journal_vectors()["machine"][state].clone();
        assert!(entry.is_object(), "the server writes no journal in state {state}");
        entry["record"]["publicUrl"] = public_url.into();
        entry.to_string()
    }

    #[test]
    fn transfer_marker_parser_accepts_the_coordinator_journal_shape() {
        let marker = parse_transfer_marker(&transfer_marker("committed", "https://new.example"))
            .expect("stable coordinator journal should parse");
        assert_eq!(marker.state, "committed");
        assert_eq!(marker.transfer_id, VECTOR_TRANSFER_ID);
        assert_eq!(marker.public_url, "https://new.example");
    }

    /// Every journal the server writes, for both kinds of move, on a computer whose config the
    /// move has already changed and on one whose config still names it the host.
    #[test]
    fn every_journal_the_server_writes_has_a_decision() {
        for (target, states) in journal_vectors().as_object().unwrap() {
            for (name, entry) in states.as_object().unwrap() {
                let state = entry["state"].as_str().unwrap();
                let public_url = entry["record"]["publicUrl"].as_str().unwrap();
                let server_url = public_url.replacen("https://", "wss://", 1);
                let journal = entry.to_string();
                let moved = classify_backend_exit(
                    &LaunchAction::LocalAllInOne,
                    &DesktopConfig {
                        mode: Some("daemon".to_string()),
                        server_url: Some(server_url.clone()),
                        ..DesktopConfig::default()
                    },
                    Some(&journal),
                );
                if state == "committed" {
                    assert_eq!(
                        moved,
                        BackendExitDecision::Retarget {
                            transfer_id: VECTOR_TRANSFER_ID.to_string(),
                            server_url,
                        },
                        "{target}: {name}"
                    );
                } else {
                    assert!(
                        matches!(moved, BackendExitDecision::Hold { .. }),
                        "{target}: {name}: {moved:?}"
                    );
                }
                let still_host = classify_backend_exit(
                    &LaunchAction::LocalAllInOne,
                    &DesktopConfig::default(),
                    Some(&journal),
                );
                let writable = matches!(
                    state,
                    "preparing" | "staged" | "validated" | "fence-pending" | "aborted"
                );
                assert_eq!(
                    still_host == BackendExitDecision::Respawn,
                    writable,
                    "{target}: {name}: {still_host:?}"
                );
            }
        }
    }

    #[test]
    fn backend_exit_reader_observes_a_durable_scratch_transition() {
        with_state_dir(
            "server-transfer",
            Some(r#"{"mode":"daemon","serverUrl":"wss://new.example:55555"}"#),
            || {
                let state_dir = PathBuf::from(std::env::var("PODIUM_STATE_DIR").unwrap());
                let journal_dir = state_dir.join(".server-transfer");
                std::fs::create_dir_all(&journal_dir).unwrap();
                std::fs::write(
                    journal_dir.join("journal.json"),
                    transfer_marker("committed", "https://new.example:55555"),
                )
                .unwrap();
                assert_eq!(
                    backend_exit_decision(&LaunchAction::LocalAllInOne),
                    BackendExitDecision::Retarget {
                        transfer_id: VECTOR_TRANSFER_ID.to_string(),
                        server_url: "wss://new.example:55555".to_string(),
                    }
                );
            },
        );
    }

    /// The address is known while the backend still runs, and only once the move is finished.
    #[test]
    fn a_finished_move_names_its_target_without_a_backend_exit() {
        for (name, config, state, expected) in [
            (
                "moved",
                r#"{"mode":"daemon","serverUrl":"wss://new.example"}"#,
                "committed",
                Some("wss://new.example".to_string()),
            ),
            (
                "moving",
                r#"{"mode":"daemon","serverUrl":"wss://new.example"}"#,
                "committing",
                None,
            ),
            ("still-host", r#"{"mode":"all-in-one"}"#, "aborted", None),
        ] {
            with_state_dir(&format!("finished-move-{name}"), Some(config), || {
                assert_eq!(finished_move_target(), None, "{name}: no journal");
                let dir = PathBuf::from(std::env::var("PODIUM_STATE_DIR").unwrap())
                    .join(".server-transfer");
                std::fs::create_dir_all(&dir).unwrap();
                std::fs::write(
                    dir.join("journal.json"),
                    transfer_marker(state, "https://new.example"),
                )
                .unwrap();
                assert_eq!(finished_move_target(), expected, "{name}");
            });
        }
    }

    #[test]
    fn unchanged_local_role_respawns_after_an_ordinary_crash() {
        for (initial, config) in [
            (LaunchAction::LocalAllInOne, DesktopConfig::default()),
            (
                LaunchAction::LocalServerOnly,
                DesktopConfig {
                    mode: Some("server".to_string()),
                    ..DesktopConfig::default()
                },
            ),
        ] {
            assert_eq!(
                classify_backend_exit(&initial, &config, None),
                BackendExitDecision::Respawn
            );
        }
    }

    #[test]
    fn unchanged_local_role_holds_when_a_durable_transfer_fence_blocks_server_boot() {
        let config = DesktopConfig::default();
        for state in [
            "source-fenced",
            "committing",
            "commit-uncertain",
            "committed",
        ] {
            assert!(matches!(
                classify_backend_exit(
                    &LaunchAction::LocalAllInOne,
                    &config,
                    Some(&transfer_marker(state, "https://new.example")),
                ),
                BackendExitDecision::Hold { .. }
            ));
        }
    }

    #[test]
    fn unchanged_local_role_respawns_for_safe_transfer_markers() {
        let config = DesktopConfig::default();
        for state in ["preparing", "staged", "validated", "fence-pending", "aborted"] {
            assert_eq!(
                classify_backend_exit(
                    &LaunchAction::LocalAllInOne,
                    &config,
                    Some(&transfer_marker(state, "https://new.example")),
                ),
                BackendExitDecision::Respawn
            );
        }
    }

    #[test]
    fn committed_host_to_daemon_transition_retargets_the_app() {
        let config = DesktopConfig {
            mode: Some("daemon".to_string()),
            server_url: Some("wss://new.example:55555".to_string()),
            ..DesktopConfig::default()
        };
        assert_eq!(
            classify_backend_exit(
                &LaunchAction::LocalAllInOne,
                &config,
                Some(&transfer_marker("committed", "https://new.example:55555")),
            ),
            BackendExitDecision::Retarget {
                transfer_id: VECTOR_TRANSFER_ID.to_string(),
                server_url: "wss://new.example:55555".to_string(),
            }
        );
    }

    #[test]
    fn incomplete_or_mismatched_transition_holds_without_a_restart_loop() {
        let config = DesktopConfig {
            mode: Some("daemon".to_string()),
            server_url: Some("wss://new.example".to_string()),
            ..DesktopConfig::default()
        };
        for marker in [
            None,
            Some(transfer_marker("committing", "https://new.example")),
            Some(transfer_marker("committed", "https://other.example")),
        ] {
            assert!(matches!(
                classify_backend_exit(&LaunchAction::LocalAllInOne, &config, marker.as_deref(),),
                BackendExitDecision::Hold { .. }
            ));
        }
        assert!(matches!(
            classify_backend_exit(
                &LaunchAction::LocalAllInOne,
                &config,
                Some(&transfer_marker("committed", "file:///not-http")),
            ),
            BackendExitDecision::BlockedServerTransport { .. }
        ));
    }

    #[test]
    fn committed_insecure_lan_transition_is_blocked_before_retarget() {
        let config = DesktopConfig {
            mode: Some("daemon".to_string()),
            server_url: Some("ws://192.168.1.20:18787".to_string()),
            ..DesktopConfig::default()
        };
        let decision = classify_backend_exit(
            &LaunchAction::LocalAllInOne,
            &config,
            Some(&transfer_marker(
                "committed",
                "http://192.168.1.20:18787",
            )),
        );
        assert!(matches!(
            decision,
            BackendExitDecision::BlockedServerTransport { reason }
                if reason.contains("require HTTPS or WSS")
        ));
    }

    #[test]
    fn restarted_daemon_crash_only_respawns_and_cannot_restart_again() {
        let initial = LaunchAction::LocalDaemon {
            server_url: "wss://new.example".to_string(),
            ui_url: None,
        };
        let config = DesktopConfig {
            mode: Some("daemon".to_string()),
            server_url: Some("wss://new.example".to_string()),
            ..DesktopConfig::default()
        };
        assert_eq!(
            classify_backend_exit(
                &initial,
                &config,
                Some(&transfer_marker("committed", "https://new.example")),
            ),
            BackendExitDecision::Respawn
        );
    }

    #[test]
    fn read_config_missing_file_is_empty() {
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = std::env::temp_dir().join(format!("podium-cfg-missing-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        // Point PODIUM_STATE_DIR at an empty dir (no config.json).
        let prev = std::env::var("PODIUM_STATE_DIR").ok();
        std::env::set_var("PODIUM_STATE_DIR", &tmp);
        let cfg = read_config();
        assert_eq!(cfg, DesktopConfig::default());
        match prev {
            Some(v) => std::env::set_var("PODIUM_STATE_DIR", v),
            None => std::env::remove_var("PODIUM_STATE_DIR"),
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn read_config_parses_mode_and_server_url() {
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = std::env::temp_dir().join(format!("podium-cfg-parse-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(
            tmp.join("config.json"),
            r#"{"mode":"daemon","serverUrl":"ws://h:9","updateChannel":"edge","pairCode":"X"}"#,
        )
        .unwrap();
        let prev = std::env::var("PODIUM_STATE_DIR").ok();
        std::env::set_var("PODIUM_STATE_DIR", &tmp);
        let cfg = read_config();
        assert_eq!(cfg.mode.as_deref(), Some("daemon"));
        assert_eq!(cfg.server_url.as_deref(), Some("ws://h:9"));
        assert_eq!(cfg.update_channel, Some(UpdateChannel::Edge));
        match prev {
            Some(v) => std::env::set_var("PODIUM_STATE_DIR", v),
            None => std::env::remove_var("PODIUM_STATE_DIR"),
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn unknown_config_value_falls_back_to_build_channel() {
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = std::env::temp_dir().join(format!("podium-cfg-channel-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("config.json"), r#"{"updateChannel":"nightly"}"#).unwrap();
        let prev = std::env::var("PODIUM_STATE_DIR").ok();
        std::env::set_var("PODIUM_STATE_DIR", &tmp);
        let persisted = read_config().update_channel;
        assert_eq!(persisted, None);
        assert_eq!(
            resolve_update_channel(None, persisted, UpdateChannel::Edge),
            UpdateChannel::Edge
        );
        match prev {
            Some(v) => std::env::set_var("PODIUM_STATE_DIR", v),
            None => std::env::remove_var("PODIUM_STATE_DIR"),
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }

    // Run `body` with PODIUM_STATE_DIR pointed at a fresh temp dir holding `config` (if any).
    fn with_state_dir(tag: &str, config: Option<&str>, body: impl FnOnce()) {
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = std::env::temp_dir().join(format!("podium-cfg-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        if let Some(c) = config {
            std::fs::write(tmp.join("config.json"), c).unwrap();
        }
        let prev = std::env::var("PODIUM_STATE_DIR").ok();
        std::env::set_var("PODIUM_STATE_DIR", &tmp);
        body();
        match prev {
            Some(v) => std::env::set_var("PODIUM_STATE_DIR", v),
            None => std::env::remove_var("PODIUM_STATE_DIR"),
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn stable_user_choice_persists_and_wins_over_edge_build() {
        with_state_dir(
            "channel-persist",
            Some(r#"{"mode":"client","extra":42}"#),
            || {
                write_update_channel(UpdateChannel::Stable, None).expect("channel write failed");
                let persisted = read_config().update_channel;
                assert_eq!(persisted, Some(UpdateChannel::Stable));
                assert_eq!(
                    resolve_update_channel(None, persisted, UpdateChannel::Edge),
                    UpdateChannel::Stable
                );
                let raw: serde_json::Value = serde_json::from_str(
                    &std::fs::read_to_string(state_dir().join("config.json")).unwrap(),
                )
                .unwrap();
                assert_eq!(raw["extra"], 42);
            },
        );
    }

    #[test]
    fn dev_channel_persists_its_server_manifest_endpoint() {
        with_state_dir("dev-channel", Some(r#"{"extra":42}"#), || {
            write_update_channel(
                UpdateChannel::Dev,
                Some("https://podium.test/updates/feed/dev/latest.json"),
            )
            .expect("dev channel write failed");
            let config = read_config();
            assert_eq!(config.update_channel, Some(UpdateChannel::Dev));
            assert_eq!(
                config.update_feed_endpoint.as_deref(),
                Some("https://podium.test/updates/feed/dev/latest.json")
            );
        });
    }

    /// A DEV BUILD KEEPS UPDATING FROM DEV.
    ///
    /// The channel stamped at build time is what an install falls back to for the rest of
    /// its life, so a shell promoted to dev must seed `dev` into a fresh config and stay
    /// there. If it seeded anything else, a test build would ask a real channel for its
    /// next version — which is the exact thing a dev channel exists to prevent.
    #[test]
    fn dev_build_seeds_and_keeps_the_dev_channel() {
        with_state_dir("channel-seed-dev", Some(r#"{"mode":"all-in-one","updateFeedEndpoint":"http://127.0.0.1:18787/updates/feed/dev/latest.json"}"#), || {
            // First launch of a dev-promoted shell: no channel chosen, and no feed endpoint,
            // because the source server that supplies one has not been attached yet. This
            // must SUCCEED — `main.rs` turns a failure here into a shell that cannot start.
            let channel = initialize_update_channel(None, UpdateChannel::Dev)
                .expect("a dev build must be able to seed its own channel on first launch");
            assert_eq!(channel, UpdateChannel::Dev);
            let raw: serde_json::Value = serde_json::from_str(
                &std::fs::read_to_string(state_dir().join("config.json")).unwrap(),
            )
            .unwrap();
            assert_eq!(raw["updateChannel"], "dev");
            // The seed has no producer for an endpoint yet, so it must not couple the new
            // channel to a stale value that a release updater cannot use.
            assert!(raw.get("updateFeedEndpoint").is_none());
            // And it round-trips: the next launch reads dev back rather than falling
            // through to the build default.
            let persisted = read_config().update_channel;
            assert_eq!(persisted, Some(UpdateChannel::Dev));
            assert_eq!(
                resolve_update_channel(None, persisted, UpdateChannel::Dev),
                UpdateChannel::Dev
            );
        });
    }

    /// Seeding is lenient; CHOOSING is not. A user switching to dev has a source server in
    /// front of them, so a selection with nowhere to fetch from stays a refusal — the
    /// leniency above must not have widened into the path where an endpoint is knowable.
    #[test]
    fn choosing_dev_requires_a_secure_feed_endpoint() {
        with_state_dir("channel-choose-dev", Some(r#"{"mode":"all-in-one"}"#), || {
            assert_eq!(
                write_update_channel(UpdateChannel::Dev, None),
                Err("the dev desktop channel needs a feed endpoint".to_string())
            );
            assert_eq!(
                write_update_channel(UpdateChannel::Dev, Some("ftp://nope.test/feed")),
                Err("the dev update endpoint must use https".to_string())
            );
            assert_eq!(
                write_update_channel(
                    UpdateChannel::Dev,
                    Some("http://127.0.0.1:18787/updates/feed/dev/latest.json"),
                ),
                Err("the dev update endpoint must use https".to_string())
            );
            assert_eq!(
                std::fs::read_to_string(state_dir().join("config.json")).unwrap(),
                r#"{"mode":"all-in-one"}"#,
                "a refused endpoint must not write the channel or endpoint"
            );
        });
    }

    /// `build.rs` refuses an unknown channel at COMPILE time, so a typo in the workflow
    /// fails the build instead of silently producing a stable-updating shell. That guard
    /// has to name every channel the workflow can dispatch, and nothing here can compile
    /// twice to prove it — so the two lists are pinned against each other directly.
    #[test]
    fn the_compile_time_channel_guard_admits_every_dispatchable_channel() {
        let guard = include_str!("../build.rs");
        for channel in ["stable", "edge", "dev"] {
            assert!(
                guard.contains(&format!("channel != \"{channel}\"")),
                "build.rs rejects PODIUM_DESKTOP_RELEASE_CHANNEL={channel}, \
                 so a {channel} promotion could not compile"
            );
        }
    }

    #[test]
    fn edge_build_seeds_missing_server_channel() {
        with_state_dir("channel-seed", Some(r#"{"mode":"all-in-one","extra":42}"#), || {
            let channel = initialize_update_channel(None, UpdateChannel::Edge)
                .expect("channel initialization failed");
            assert_eq!(channel, UpdateChannel::Edge);
            let raw: serde_json::Value = serde_json::from_str(
                &std::fs::read_to_string(state_dir().join("config.json")).unwrap(),
            )
            .unwrap();
            assert_eq!(raw["updateChannel"], "edge");
            assert_eq!(raw["extra"], 42);
        });
    }

    #[test]
    fn explicit_channel_is_not_rewritten_by_build_default() {
        with_state_dir(
            "channel-explicit",
            Some(r#"{"mode":"client","updateChannel":"stable","extra":42}"#),
            || {
                let before = std::fs::read_to_string(state_dir().join("config.json")).unwrap();
                let channel = initialize_update_channel(
                    Some(UpdateChannel::Stable),
                    UpdateChannel::Edge,
                )
                .expect("channel initialization failed");
                let after = std::fs::read_to_string(state_dir().join("config.json")).unwrap();
                assert_eq!(channel, UpdateChannel::Stable);
                assert_eq!(after, before);
            },
        );
    }

    #[test]
    fn read_supervisor_machine_id_reads_and_tolerates_absence() {
        with_state_dir("supervisor-id", None, || {
            assert_eq!(read_supervisor_machine_id(), None);
            std::fs::write(
                state_dir().join("daemon.json"),
                r#"{"machineId":"m-legacy","token":"old"}"#,
            )
            .unwrap();
            assert_eq!(read_supervisor_machine_id().as_deref(), Some("m-legacy"));
            std::fs::write(
                state_dir().join("supervisor.json"),
                r#"{"machineId":"m-123","token":"t"}"#,
            )
            .unwrap();
            assert_eq!(read_supervisor_machine_id().as_deref(), Some("m-123"));
        });
    }

    fn fresh_client_machine() -> serde_json::Value {
        serde_json::json!({
            "version": 1, "machineId": "same-machine", "importedFiles": {},
            "role": { "mode": "client", "coordinator": "remote" },
            "supervisor": {
                "machineId": "same-machine", "generation": 1,
                "assignment": { "server": false, "agentExecution": false },
                "registration": { "serverUrl": "wss://vps.example", "state": "unregistered", "recovery": {} }
            },
            "connectivity": { "serverUrl": "wss://vps.example", "state": "blocked", "blockedReason": "Error: machine supervisor has no credential; pair it first" }
        })
    }

    fn put_client_machine(machine: &serde_json::Value) {
        std::fs::write(state_dir().join("machine.json"), machine.to_string()).unwrap();
    }

    fn needed_client_target() -> String {
        match client_registration_status("https://vps.example/work").unwrap() {
            ClientRegistrationStatus::Needed { target, .. } => target,
            other => panic!("expected fresh client, got {other:?}"),
        }
    }

    #[test]
    fn client_handoff_is_durable_role_preserving_and_only_saved_once() {
        with_state_dir(
            "client-handoff",
            Some(r#"{"mode":"client","serverUrl":"wss://vps.example","extra":{"keep":42}}"#),
            || {
                put_client_machine(&fresh_client_machine());
                let target = needed_client_target();
                let attempts: Vec<_> = (0..2)
                    .map(|_| {
                        let target = target.clone();
                        std::thread::spawn(move || {
                            write_client_registration(
                                "ABCD-EFGH",
                                &target,
                                "https://vps.example/work",
                            )
                        })
                    })
                    .collect();
                assert_eq!(
                    attempts
                        .into_iter()
                        .map(|thread| thread.join().unwrap())
                        .filter(Result::is_ok)
                        .count(),
                    1
                );
                let config: serde_json::Value = serde_json::from_str(
                    &std::fs::read_to_string(state_dir().join("config.json")).unwrap(),
                )
                .unwrap();
                assert_eq!(config["mode"], "client");
                assert_eq!(config["pairCode"], "ABCD-EFGH");
                assert_eq!(config["extra"]["keep"], 42);
                assert_eq!(
                    client_registration_status("https://vps.example/work").unwrap(),
                    ClientRegistrationStatus::Pending
                );
                assert_eq!(
                    read_supervisor_machine_id().as_deref(),
                    Some("same-machine")
                );
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    assert_eq!(
                        std::fs::metadata(state_dir().join("config.json"))
                            .unwrap()
                            .permissions()
                            .mode()
                            & 0o777,
                        0o600
                    );
                }
            },
        );
    }

    #[test]
    fn client_registration_rechecks_scope_and_configured_target() {
        with_state_dir(
            "client-target",
            Some(r#"{"mode":"client","serverUrl":"wss://vps.example"}"#),
            || {
                put_client_machine(&fresh_client_machine());
                let target = needed_client_target();
                assert!(client_registration_status("https://other.example").is_err());
                assert!(
                    write_client_registration("ABCD-EFGH", &target, "https://other.example")
                        .is_err()
                );
                assert!(
                    write_client_registration("bad code!", &target, "https://vps.example").is_err()
                );
                write_server_identity(ID, KEY).unwrap();
                // Learning the same server's identity after authentication is not
                // a target change and must not invalidate an in-flight handoff.
                assert_eq!(needed_client_target(), target);
                update_config_json(|obj| {
                    obj.insert(
                        "serverUrl".to_string(),
                        serde_json::json!("wss://other.example"),
                    );
                    Ok(())
                })
                .unwrap();
                assert!(
                    write_client_registration("ABCD-EFGH", &target, "https://vps.example").is_err()
                );
            },
        );
    }

    #[test]
    fn client_registration_requires_runtime_request_after_normal_authentication() {
        with_state_dir(
            "client-history",
            Some(r#"{"mode":"client","serverUrl":"wss://vps.example"}"#),
            || {
                assert_eq!(
                    client_registration_status("https://vps.example").unwrap(),
                    ClientRegistrationStatus::Starting
                );
                let mut local = fresh_client_machine();
                local["role"] = serde_json::json!({ "mode": "all-in-one", "coordinator": "local" });
                put_client_machine(&local);
                assert_eq!(
                    client_registration_status("https://vps.example").unwrap(),
                    ClientRegistrationStatus::Starting
                );
                assert!(write_client_registration("ABCD-EFGH", "stale", "https://vps.example").is_err());
                for patch in [
                    serde_json::json!({ "registration": { "serverUrl": "wss://other.example", "state": "unregistered" } }),
                    serde_json::json!({ "registration": { "serverUrl": "wss://vps.example", "state": "enrolled" } }),
                    serde_json::json!({ "token": "" }),
                    serde_json::json!({ "enrolledPublicKey": false }),
                    serde_json::json!({ "assignment": { "server": false, "agentExecution": true } }),
                ] {
                    let mut machine = fresh_client_machine();
                    machine["supervisor"]
                        .as_object_mut()
                        .unwrap()
                        .extend(patch.as_object().unwrap().clone());
                    put_client_machine(&machine);
                    assert!(matches!(
                        client_registration_status("https://vps.example").unwrap(),
                        ClientRegistrationStatus::Unavailable { .. }
                    ));
                }
                let mut machine = fresh_client_machine();
                machine["importedFiles"] = serde_json::json!({ "supervisor.json": "prior-import" });
                machine["daemon"] = serde_json::json!({ "machineId": "same-machine" });
                put_client_machine(&machine);
                std::fs::write(
                    state_dir().join("machine.key"),
                    "opaque private material: native status never reads or returns it",
                )
                .unwrap();
                machine["supervisor"]["registration"]["recovery"] = serde_json::json!({ "publicKey": format!("ed25519:{}", "a".repeat(43)) });
                put_client_machine(&machine);
                // History is preserved; runtime has validated the retained credential.
                let target = needed_client_target();
                assert!(!target.contains("opaque private material"));
                machine["supervisor"].as_object_mut().unwrap().remove("registration");
                put_client_machine(&machine);
                assert!(matches!(
                    client_registration_status("https://vps.example").unwrap(),
                    ClientRegistrationStatus::Starting
                ));
                std::fs::write(state_dir().join("machine.json"), "corrupt").unwrap();
                assert!(matches!(
                    client_registration_status("https://vps.example").unwrap(),
                    ClientRegistrationStatus::Unavailable { .. }
                ));
            },
        );
    }

    #[test]
    fn client_registration_distinguishes_enrolled_rejected_pending_and_other_modes() {
        with_state_dir(
            "client-status",
            Some(r#"{"mode":"client","serverUrl":"wss://vps.example"}"#),
            || {
                let mut machine = fresh_client_machine();
                machine["supervisor"]["token"] = serde_json::json!("private-token");
                machine["supervisor"]["registration"] = serde_json::json!({ "serverUrl": "wss://vps.example", "state": "enrolled" });
                machine["connectivity"]["state"] = serde_json::json!("disconnected");
                put_client_machine(&machine);
                let status = client_registration_status("https://vps.example").unwrap();
                assert_eq!(status, ClientRegistrationStatus::Enrolled);
                assert_eq!(
                    serde_json::to_string(&status).unwrap(),
                    r#"{"state":"enrolled"}"#
                );
                machine["connectivity"]["state"] = serde_json::json!("unauthorized");
                machine["supervisor"]["registration"]["state"] = serde_json::json!("rejected");
                put_client_machine(&machine);
                assert!(matches!(
                    client_registration_status("https://vps.example").unwrap(),
                    ClientRegistrationStatus::Rejected { .. }
                ));
                machine = fresh_client_machine();
                machine["supervisor"]["setupEnrollment"] = serde_json::json!({ "machineId": "same-machine", "requestId": "setup", "publicKey": "public-key", "agentExecution": false, "preauthorized": false });
                put_client_machine(&machine);
                assert_eq!(
                    client_registration_status("https://vps.example").unwrap(),
                    ClientRegistrationStatus::Pending
                );
                for mode in ["daemon", "server", "all-in-one", "supervisor"] {
                    update_config_json(|obj| {
                        obj.insert("mode".to_string(), serde_json::json!(mode));
                        Ok(())
                    })
                    .unwrap();
                    assert_eq!(
                        client_registration_status("https://vps.example").unwrap(),
                        ClientRegistrationStatus::NotApplicable
                    );
                    assert!(
                        write_client_registration("ABCD-EFGH", "any", "https://vps.example")
                            .is_err()
                    );
                }
            },
        );
    }

    #[test]
    fn client_revoked_recovery_uses_runtime_identity_and_one_durable_handoff() {
        with_state_dir("client-recovery", Some(r#"{"mode":"client","serverUrl":"wss://vps.example","pairCode":"OLD-CODE","extra":42}"#), || {
            let mut machine = fresh_client_machine();
            let key = format!("ed25519:{}", "a".repeat(43));
            machine["supervisor"]["registration"] = serde_json::json!({ "serverUrl": "wss://vps.example", "state": "rejected", "recovery": { "publicKey": key, "pairCode": "OLD-CODE" } });
            machine["supervisor"]["enrolledPublicKey"] = serde_json::json!(key);
            machine["connectivity"]["state"] = serde_json::json!("unauthorized");
            machine["legacy"] = serde_json::json!({ "machineId": "historical-bare-id" });
            std::fs::write(state_dir().join("machine.key"), "private material never crosses IPC").unwrap();
            put_client_machine(&machine);
            let before = std::fs::read_to_string(state_dir().join("machine.json")).unwrap();
            let status = client_registration_status("https://vps.example").unwrap();
            assert!(!serde_json::to_string(&status).unwrap().contains("OLD-CODE"));
            let target = match status {
                ClientRegistrationStatus::Needed { target, machine_id, public_key } => {
                    assert_eq!(machine_id, "same-machine"); assert_eq!(public_key.as_deref(), Some(key.as_str())); target
                },
                other => panic!("expected authorized recovery request, got {other:?}"),
            };
            assert!(target.starts_with("sha256:"));
            assert_eq!(target.len(), 71);
            // The receipt still binds the prior code; only its digest crosses IPC.
            machine["supervisor"]["registration"]["recovery"]["pairCode"] = serde_json::json!("CHANGED-CODE");
            put_client_machine(&machine);
            update_config_json(|obj| { obj.insert("pairCode".into(), serde_json::json!("CHANGED-CODE")); Ok(()) }).unwrap();
            assert_ne!(needed_client_target(), target);
            assert!(write_client_registration("ABCD-EFGH", &target, "https://vps.example").is_err());
            std::fs::write(state_dir().join("machine.json"), &before).unwrap();
            update_config_json(|obj| { obj.insert("pairCode".into(), serde_json::json!("OLD-CODE")); Ok(()) }).unwrap();
            write_client_registration("ABCD-EFGH", &target, "https://vps.example").unwrap();
            assert_eq!(client_registration_status("https://vps.example").unwrap(), ClientRegistrationStatus::Pending);
            assert!(write_client_registration("JKLM-NPQR", &target, "https://vps.example").is_err());
            assert_eq!(std::fs::read_to_string(state_dir().join("machine.json")).unwrap(), before);
            assert_eq!(std::fs::read_to_string(state_dir().join("machine.key")).unwrap(), "private material never crosses IPC");
        });
    }

    #[test]
    fn client_saved_code_rejection_exposes_only_a_sign_in_retry_receipt() {
        with_state_dir(
            "client-saved-code-expiry",
            Some(
                r#"{"mode":"client","serverUrl":"wss://vps.example","pairCode":"EXPIRED-CODE","updateChannel":"edge","extra":42}"#,
            ),
            || {
                let mut machine = fresh_client_machine();
                let key = format!("ed25519:{}", "a".repeat(43));
                machine["supervisor"]["enrolledPublicKey"] = serde_json::json!(key);
                machine["supervisor"]["registration"] = serde_json::json!({
                    "serverUrl": "wss://vps.example", "state": "rejected",
                    "pendingPairCode": "EXPIRED-CODE",
                    "recovery": { "publicKey": key, "pairCode": "EXPIRED-CODE" }
                });
                machine["connectivity"]["state"] = serde_json::json!("unauthorized");
                machine["legacy"] = serde_json::json!({ "machineId": "retained-history" });
                std::fs::write(state_dir().join("machine.key"), "retained private key").unwrap();
                put_client_machine(&machine);
                let before = std::fs::read(state_dir().join("machine.json")).unwrap();
                let status = client_registration_status("https://vps.example").unwrap();
                let serialized = serde_json::to_value(&status).unwrap();
                assert_eq!(serialized["state"], "rejected");
                assert_eq!(serialized["retry"]["machineId"], "same-machine");
                assert_eq!(serialized["retry"]["publicKey"], key);
                assert!(!serialized.to_string().contains("EXPIRED-CODE"));
                assert!(!serialized.to_string().contains("retained private key"));
                let target = serialized["retry"]["target"].as_str().unwrap().to_string();
                assert!(target.starts_with("sha256:"));
                for _ in 0..3 {
                    assert_eq!(
                        client_registration_status("https://vps.example").unwrap(),
                        status
                    );
                }
                // Retry eligibility is part of the receipt, not an unbound UI flag.
                machine["supervisor"]["registration"]
                    .as_object_mut()
                    .unwrap()
                    .remove("pendingPairCode");
                put_client_machine(&machine);
                assert_ne!(needed_client_target(), target);
                assert!(
                    write_client_registration("RELOGIN-CODE", &target, "https://vps.example")
                        .is_err()
                );
                std::fs::write(state_dir().join("machine.json"), &before).unwrap();
                write_client_registration("RELOGIN-CODE", &target, "https://vps.example").unwrap();
                assert_eq!(
                    client_registration_status("https://vps.example").unwrap(),
                    ClientRegistrationStatus::Pending
                );
                assert!(
                    write_client_registration("ANOTHER-CODE", &target, "https://vps.example")
                        .is_err()
                );
                let config: serde_json::Value = serde_json::from_str(
                    &std::fs::read_to_string(state_dir().join("config.json")).unwrap(),
                )
                .unwrap();
                assert_eq!(config["pairCode"], "RELOGIN-CODE");
                assert_eq!(config["mode"], "client");
                assert_eq!(config["updateChannel"], "edge");
                assert_eq!(config["extra"], 42);
                assert_eq!(
                    std::fs::read(state_dir().join("machine.json")).unwrap(),
                    before
                );
                assert_eq!(
                    std::fs::read_to_string(state_dir().join("machine.key")).unwrap(),
                    "retained private key"
                );
            },
        );
    }

    #[test]
    fn client_handoff_preserves_concurrent_native_config_edits() {
        with_state_dir("client-config-writers", Some(r#"{"mode":"client","serverUrl":"wss://vps.example","extra":42}"#), || {
            put_client_machine(&fresh_client_machine());
            let target = needed_client_target();
            let code = std::thread::spawn(move || write_client_registration("ABCD-EFGH", &target, "https://vps.example"));
            let channel = std::thread::spawn(|| write_update_channel(UpdateChannel::Edge, None));
            code.join().unwrap().unwrap();
            channel.join().unwrap().unwrap();
            let config: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(state_dir().join("config.json")).unwrap()).unwrap();
            assert_eq!(config["mode"], "client");
            assert_eq!(config["pairCode"], "ABCD-EFGH");
            assert_eq!(config["updateChannel"], "edge");
            assert_eq!(config["extra"], 42);
        });
    }

    #[test]
    fn native_config_publication_excludes_an_independent_runtime_writer() {
        with_state_dir(
            "cross-runtime-config-writers",
            Some(r#"{"mode":"client","serverUrl":"wss://vps.example","pairCode":"OLD-CODE"}"#),
            || {
                let path = state_dir().join("config.json");
                let report = state_dir().join("writer-barrier.json");
                let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("../../../scripts/fixtures/config-competing-writer.ts");
                let mut writer = None;
                let native = update_config_json(|obj| {
                    writer = Some(
                        std::process::Command::new(
                            std::env::var("PODIUM_CONFIG_TEST_BUN").unwrap_or_else(|_| "bun".into()),
                        )
                        .arg("--conditions=@podium/source")
                        .arg(&fixture)
                        .arg(&path)
                        .arg(&report)
                        .env("PODIUM_STATE_DIR", state_dir())
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::piped())
                        .spawn()
                        .map_err(|error| error.to_string())?,
                    );
                    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
                    while !report.exists() {
                        if std::time::Instant::now() > deadline {
                            return Err("runtime writer barrier timed out".into());
                        }
                        std::thread::sleep(std::time::Duration::from_millis(5));
                    }
                    let barrier: serde_json::Value = serde_json::from_str(
                        &std::fs::read_to_string(&report).map_err(|error| error.to_string())?,
                    )
                    .map_err(|error| error.to_string())?;
                    if barrier["contended"] != true {
                        return Err("runtime writer bypassed native ownership".into());
                    }
                    obj.remove("pairCode");
                    Ok(())
                });
                // Publication has finished and SQLite ownership is released before
                // the competing real runtime can save its replacement code/policy.
                let output = writer
                    .take()
                    .expect("runtime writer launched")
                    .wait_with_output()
                    .unwrap();
                native.unwrap();
                assert!(
                    output.status.success(),
                    "{}",
                    String::from_utf8_lossy(&output.stderr)
                );
                let config: serde_json::Value =
                    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
                assert_eq!(config["pairCode"], "NEWER-CODE");
                assert_eq!(config["updateChannel"], "edge");
                assert_eq!(config["mode"], "client");
            },
        );
    }

    #[tokio::test]
    async fn config_publication_is_safe_inside_an_async_native_command() {
        with_state_dir(
            "async-config-writer",
            Some(r#"{"mode":"client","serverUrl":"wss://vps.example","pairCode":"PRESERVE-CODE"}"#),
            || {
                write_update_channel(UpdateChannel::Edge, None).unwrap();
                let config: serde_json::Value = serde_json::from_str(
                    &std::fs::read_to_string(state_dir().join("config.json")).unwrap(),
                )
                .unwrap();
                assert_eq!(config["pairCode"], "PRESERVE-CODE");
                assert_eq!(config["updateChannel"], "edge");
            },
        );
    }

    #[test]
    fn write_hosting_config_flips_client_to_daemon_preserving_fields() {
        with_state_dir(
            "host-ok",
            Some(r#"{"mode":"client","serverUrl":"wss://h:5","updateChannel":"edge","extra":42}"#),
            || {
                write_hosting_config("ABCD-EFGH").expect("write failed");
                let cfg = read_config();
                assert_eq!(cfg.mode.as_deref(), Some("daemon"));
                assert_eq!(cfg.server_url.as_deref(), Some("wss://h:5"));
                // Untouched fields survive verbatim.
                let raw: serde_json::Value = serde_json::from_str(
                    &std::fs::read_to_string(state_dir().join("config.json")).unwrap(),
                )
                .unwrap();
                assert_eq!(raw["pairCode"], "ABCD-EFGH");
                assert_eq!(raw["updateChannel"], "edge");
                assert_eq!(raw["extra"], 42);
            },
        );
    }

    #[test]
    fn write_hosting_config_refuses_non_client_modes() {
        // The remote page must not be able to mutate a daemon/server/all-in-one install.
        for cfg in [
            r#"{"mode":"daemon","serverUrl":"wss://h:5"}"#,
            r#"{"mode":"server"}"#,
            r#"{"serverUrl":"wss://h:5"}"#,
        ] {
            with_state_dir("host-mode", Some(cfg), || {
                assert!(write_hosting_config("ABCD-EFGH").is_err());
                // And the config is untouched.
                let after = std::fs::read_to_string(state_dir().join("config.json")).unwrap();
                assert_eq!(after, cfg);
            });
        }
    }

    #[test]
    fn write_hosting_config_refuses_missing_server_url_and_bad_codes() {
        with_state_dir("host-nourl", Some(r#"{"mode":"client"}"#), || {
            assert!(write_hosting_config("ABCD-EFGH").is_err());
        });
        with_state_dir(
            "host-badcode",
            Some(r#"{"mode":"client","serverUrl":"wss://h:5"}"#),
            || {
                assert!(write_hosting_config("").is_err());
                assert!(write_hosting_config(&"X".repeat(33)).is_err());
                assert!(write_hosting_config("bad code!{}").is_err());
            },
        );
        with_state_dir("host-nofile", None, || {
            assert!(write_hosting_config("ABCD-EFGH").is_err());
        });
    }

    #[test]
    fn wait_for_local_server_times_out_on_a_closed_port() {
        // A port nothing is listening on returns false quickly.
        assert!(!wait_for_local_server(1, 2, 10));
    }

    #[test]
    fn a_squatter_on_the_port_is_not_treated_as_our_server() {
        // The whole point of the identity check: something IS listening and answering 200,
        // and the shell must still refuse to load its origin — that origin would receive
        // window controls, the opener, sql:allow-execute and the update bridge.
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind a scratch port");
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            use std::io::{Read, Write};
            let Ok((mut stream, _)) = listener.accept() else {
                return;
            };
            let mut scratch = [0u8; 512];
            let _ = stream.read(&mut scratch);
            let body = "{\"hello\":\"not podium\"}";
            let _ = stream.write_all(
                format!(
                    "HTTP/1.0 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            );
        });
        assert!(!probe_local_server_as(port, "default"));
        server.join().expect("scratch listener thread");
    }

    #[test]
    fn version_payload_identity_accepts_only_this_instances_podium() {
        let podium = |instance: &str| {
            format!(
                "{{\"wireVersion\":7,\"minSupportedVersion\":5,\"wireSchemaDigest\":\"abc\",\"appVersion\":\"0.1.1\",\"instanceId\":\"{instance}\",\"feedScoping\":\"device-scoped\"}}"
            )
        };
        assert!(is_podium_version_payload(&podium("default"), "default"));
        assert!(is_podium_version_payload(&podium("work"), "work"));
        // A DIFFERENT instance's Podium is the wrong server for this shell's data.
        assert!(!is_podium_version_payload(&podium("work"), "default"));
        // Shape alone is the gate for a server too old to report its instance.
        assert!(is_podium_version_payload(
            "{\"wireVersion\":7,\"wireSchemaDigest\":\"abc\"}",
            "default"
        ));
        // Anything that is not a Podium /version answer.
        assert!(!is_podium_version_payload("{\"hello\":\"not podium\"}", "default"));
        assert!(!is_podium_version_payload("ok", "default"));
        assert!(!is_podium_version_payload("", "default"));
        // Chunk framing around a single small chunk still yields the object.
        assert!(is_podium_version_payload(
            "2a\r\n{\"wireVersion\":7,\"wireSchemaDigest\":\"abc\"}\r\n0\r\n\r\n",
            "default"
        ));
    }

    #[test]
    fn payload_home_is_inside_the_platform_application_data_dir() {
        let app_data = Path::new("/Application Support/app.podium.desktop");
        assert_eq!(payload_home(app_data), app_data.join("payload"));
    }

    #[test]
    fn seed_payload_copies_the_complete_bundle_once_and_never_overwrites() {
        use std::fs;
        let tmp = std::env::temp_dir().join(format!("podium-payload-seed-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let seed = tmp.join("resource");
        let install = tmp.join("application-support/payload");
        fs::create_dir_all(seed.join("web")).unwrap();
        fs::write(seed.join("podium"), b"#!/bin/sh\n").unwrap();
        fs::write(seed.join("podium-cli"), b"seed-binary").unwrap();
        fs::write(seed.join("VERSION"), b"0.4.2\n").unwrap();
        fs::write(seed.join("web/index.html"), b"seed-web").unwrap();

        assert!(seed_payload_if_absent(&seed, &install).unwrap());
        assert_eq!(fs::read(install.join("podium-cli")).unwrap(), b"seed-binary");
        assert_eq!(fs::read(install.join("web/index.html")).unwrap(), b"seed-web");

        fs::write(seed.join("podium-cli"), b"new-shell-seed").unwrap();
        assert!(!seed_payload_if_absent(&seed, &install).unwrap());
        assert_eq!(
            fs::read(install.join("podium-cli")).unwrap(),
            b"seed-binary",
            "a later shell must never overwrite the fleet-owned payload"
        );
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn an_existing_broken_payload_is_not_health_judged_or_reseeded() {
        use std::fs;
        let tmp = std::env::temp_dir().join(format!("podium-payload-broken-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let seed = tmp.join("resource");
        let install = tmp.join("application-support/payload");
        fs::create_dir_all(&seed).unwrap();
        fs::write(seed.join("podium"), b"seed").unwrap();
        fs::create_dir_all(&install).unwrap();

        assert!(!seed_payload_if_absent(&seed, &install).unwrap());
        assert!(fs::read_dir(&install).unwrap().next().is_none());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn ensure_executable_only_touches_the_external_entrypoint() {
        use std::fs;
        let tmp = std::env::temp_dir().join(format!("podium-payload-exec-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let executable = tmp.join("podium");
        fs::write(&executable, b"#!/bin/sh\n").unwrap();
        assert_eq!(ensure_executable(&executable).unwrap(), executable);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_ne!(fs::metadata(&executable).unwrap().permissions().mode() & 0o111, 0);
        }
        let _ = fs::remove_dir_all(&tmp);
    }

    // ── POD-5921: following a moved server ─────────────────────────────────

    const ID: &str = "pdm_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const KEY: &str = "ed25519:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

    fn with_config<T>(json: &str, f: impl FnOnce(&std::path::Path) -> T) -> T {
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let tmp = std::env::temp_dir().join(format!(
            "podium-cfg-follow-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("config.json"), json).unwrap();
        let prev = std::env::var("PODIUM_STATE_DIR").ok();
        std::env::set_var("PODIUM_STATE_DIR", &tmp);
        let out = f(&tmp);
        match prev {
            Some(v) => std::env::set_var("PODIUM_STATE_DIR", v),
            None => std::env::remove_var("PODIUM_STATE_DIR"),
        }
        let _ = std::fs::remove_dir_all(&tmp);
        out
    }

    #[test]
    fn desktop_config_reads_the_server_identity_both_or_neither() {
        let full = format!(
            r#"{{"mode":"client","serverUrl":"wss://a.example","installationId":"{ID}","installationPublicKey":"{KEY}"}}"#
        );
        let cfg = with_config(&full, |_| read_config());
        assert_eq!(
            cfg.server_identity,
            Some(ServerIdentity {
                installation_id: ID.to_string(),
                installation_public_key: KEY.to_string()
            })
        );
        let half = format!(r#"{{"mode":"client","serverUrl":"wss://a.example","installationId":"{ID}"}}"#);
        assert_eq!(with_config(&half, |_| read_config()).server_identity, None);
        let bad = format!(
            r#"{{"installationId":"{ID}","installationPublicKey":"ed25519:short"}}"#
        );
        assert_eq!(with_config(&bad, |_| read_config()).server_identity, None);
    }

    #[test]
    fn save_server_identity_writes_it_and_keeps_every_other_field() {
        let written = with_config(
            r#"{"mode":"daemon","serverUrl":"wss://a.example","pairCode":"X","installationId":"pdm_old"}"#,
            |dir| {
                write_server_identity(ID, KEY).unwrap();
                assert!(write_server_identity("pdm_nope", KEY).is_err());
                (
                    read_config(),
                    serde_json::from_str::<serde_json::Value>(
                        &std::fs::read_to_string(dir.join("config.json")).unwrap(),
                    )
                    .unwrap(),
                )
            },
        );
        let (cfg, raw) = written;
        assert_eq!(cfg.server_identity.unwrap().installation_id, ID);
        assert_eq!(raw["pairCode"], "X");
        assert_eq!(raw["serverUrl"], "wss://a.example");
    }

    #[test]
    fn move_server_refuses_anything_but_an_https_origin() {
        assert!(validate_move_origin("http://new.example").is_err());
        assert!(validate_move_origin("http://127.0.0.1:18787").is_err());
        assert!(validate_move_origin("wss://new.example").is_err());
        assert!(validate_move_origin("https://user:pw@new.example").is_err());
        assert!(validate_move_origin("not a url").is_err());
        assert_eq!(
            validate_move_origin("https://new.example/some/path?q#f").unwrap().as_str(),
            "https://new.example/"
        );
    }

    #[test]
    fn move_server_without_a_pinned_identity_keeps_the_config_unchanged() {
        with_config(
            r#"{"mode":"client","serverUrl":"wss://old.example","uiUrl":"https://ui.old.example"}"#,
            |dir| {
                let before = std::fs::read(dir.join("config.json")).unwrap();
                let mut cookies =
                    vec![session_cookie_for_target("test-session", "wss://old.example").unwrap()];
                let result = tauri::async_runtime::block_on(move_server(
                    "https://attacker.example",
                    |moved| {
                        cookies.push(session_cookie_for_target(
                            "test-session",
                            &moved.server_url,
                        )?);
                        Ok(())
                    },
                ));
                assert!(
                    result.is_err(),
                    "an unproven origin must not receive the session: {result:?}"
                );
                assert_eq!(std::fs::read(dir.join("config.json")).unwrap(), before);
                assert_eq!(cookies.len(), 1, "the cookie store must stay untouched");
            },
        );
    }

    fn move_identity() -> ServerIdentity {
        use base64::Engine;
        use ring::signature::KeyPair;
        let key = ring::signature::Ed25519KeyPair::from_seed_unchecked(&[0x11; 32]).unwrap();
        ServerIdentity {
            installation_id: ID.to_string(),
            installation_public_key: format!(
                "ed25519:{}",
                base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(key.public_key().as_ref())
            ),
        }
    }

    fn move_config(mode: &str, identity: &ServerIdentity) -> String {
        serde_json::json!({
            "mode": mode, "serverUrl": "wss://old.example", "uiUrl": "https://ui.old.example",
            "installationId": identity.installation_id,
            "installationPublicKey": identity.installation_public_key,
            "pairCode": "keep-this", "updateChannel": "edge",
        })
        .to_string()
    }

    fn signed_move_proof(nonce: [u8; 32], public_url: &str, id: &str, seed: u8) -> Vec<u8> {
        use base64::Engine;
        let key = ring::signature::Ed25519KeyPair::from_seed_unchecked(&[seed; 32]).unwrap();
        let message = [
            b"podium-locate-v1\n".as_slice(),
            nonce.as_slice(),
            public_url.as_bytes(),
        ]
        .concat();
        serde_json::to_vec(&serde_json::json!({
            "installationId": id, "publicUrl": public_url,
            "signature": base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(key.sign(&message).as_ref()),
        })).unwrap()
    }

    #[test]
    fn move_server_persists_the_new_address_in_remote_modes_only() {
        for mode in ["client", "daemon", "supervisor"] {
            with_config(&move_config(mode, &move_identity()), |dir| {
                let mut cookies =
                    vec![session_cookie_for_target("test-session", "wss://old.example").unwrap()];
                let mut grants = Vec::new();
                let mut navigation = None;
                tauri::async_runtime::block_on(server_move::move_server_with_probe(
                    "https://new.example/path?ignored",
                    |origin, nonce| {
                        std::future::ready(Ok(signed_move_proof(
                            nonce,
                            &origin.origin().ascii_serialization(),
                            ID,
                            0x11,
                        )))
                    },
                    |moved| {
                        assert_eq!(moved.source.as_str(), "https://ui.old.example/");
                        assert_eq!(
                            read_config().server_url.as_deref(),
                            Some("wss://new.example")
                        );
                        cookies.push(session_cookie_for_target(
                            "test-session",
                            &moved.server_url,
                        )?);
                        grants.push(moved.server_url);
                        navigation = Some(move_target_url(&moved.origin, Some("claim-token")));
                        Ok(())
                    },
                ))
                .unwrap();
                let cfg = read_config();
                assert_eq!(cfg.server_url.as_deref(), Some("wss://new.example"));
                assert_eq!(cfg.ui_url, None);
                assert_eq!(cfg.server_identity, Some(move_identity()));
                let raw: serde_json::Value =
                    serde_json::from_slice(&std::fs::read(dir.join("config.json")).unwrap())
                        .unwrap();
                assert_eq!(raw["pairCode"], "keep-this");
                assert_eq!(raw["updateChannel"], "edge");
                assert_eq!(cookies.len(), 2);
                assert_eq!(cookies[1].domain(), Some("new.example"));
                assert_eq!(cookies[1].http_only(), Some(true));
                assert_eq!(grants, vec!["wss://new.example".to_string()]);
                assert_eq!(navigation.unwrap().path(), "/auth/server-transfer-claim");
            });
        }
        for mode in ["all-in-one", "server", ""] {
            with_config(&move_config(mode, &move_identity()), |dir| {
                let before = std::fs::read(dir.join("config.json")).unwrap();
                let mut probed = false;
                let refused = tauri::async_runtime::block_on(server_move::move_server_with_probe(
                    "https://new.example",
                    |_, _| {
                        probed = true;
                        std::future::ready(Err("unexpected probe".to_string()))
                    },
                    |_| panic!("a local window must not move"),
                ));
                assert!(refused.is_err());
                assert!(!probed, "a local mode must not make a probe");
                assert_eq!(std::fs::read(dir.join("config.json")).unwrap(), before);
            });
        }
    }

    #[test]
    fn unproven_moves_keep_config_cookies_capabilities_and_navigation_unchanged() {
        for failure in [
            "wrong-key",
            "wrong-id",
            "relayed-origin",
            "replayed-nonce",
            "version-only",
            "malformed",
            "oversized",
            "unreachable",
        ] {
            with_config(&move_config("client", &move_identity()), |dir| {
                let before = std::fs::read(dir.join("config.json")).unwrap();
                let mut cookies =
                    vec![session_cookie_for_target("test-session", "wss://old.example").unwrap()];
                let mut grants = Vec::new();
                let mut navigation = None;
                let result = tauri::async_runtime::block_on(server_move::move_server_with_probe(
                    "https://attacker.example",
                    |origin, mut nonce| {
                        let url = origin.origin().ascii_serialization();
                        let proof = match failure {
                            "wrong-key" => signed_move_proof(nonce, &url, ID, 0x22),
                            "wrong-id" => signed_move_proof(nonce, &url, "pdm_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", 0x11),
                            "relayed-origin" => signed_move_proof(nonce, "https://old.example", ID, 0x11),
                            "replayed-nonce" => { nonce[0] ^= 1; signed_move_proof(nonce, &url, ID, 0x11) },
                            "version-only" => serde_json::to_vec(&serde_json::json!({"installationId": ID, "installationPublicKey": move_identity().installation_public_key})).unwrap(),
                            "malformed" => b"not JSON".to_vec(),
                            "oversized" => vec![b' '; 4097],
                            "unreachable" => return std::future::ready(Err("connection failed".to_string())),
                            _ => unreachable!(),
                        };
                        std::future::ready(Ok(proof))
                    },
                    |moved| {
                        cookies.push(session_cookie_for_target(
                            "test-session",
                            &moved.server_url,
                        )?);
                        grants.push(moved.server_url);
                        navigation = Some(move_target_url(&moved.origin, Some("claim-token")));
                        Ok(())
                    },
                ));
                assert!(result.is_err(), "accepted {failure}");
                assert_eq!(
                    std::fs::read(dir.join("config.json")).unwrap(),
                    before,
                    "config changed for {failure}"
                );
                assert_eq!(cookies.len(), 1, "cookies changed for {failure}");
                assert!(grants.is_empty(), "capabilities changed for {failure}");
                assert!(navigation.is_none(), "navigation changed for {failure}");
            });
        }
    }

    #[test]
    fn native_move_verifier_matches_the_shared_locate_vectors() {
        use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
        let vectors: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../packages/protocol/src/server-locate.vectors.json"
        ))
        .unwrap();
        for case in vectors["cases"].as_array().unwrap() {
            let identity = ServerIdentity::from_parts(
                case["stored"]["installationId"].as_str(),
                case["stored"]["installationPublicKey"].as_str(),
            )
            .unwrap();
            let origin = validate_move_origin(case["candidate"].as_str().unwrap()).unwrap();
            let nonce: [u8; 32] = URL_SAFE_NO_PAD
                .decode(case["nonce"].as_str().unwrap())
                .unwrap()
                .try_into()
                .unwrap();
            let result = server_move::verify_proof(
                &identity,
                &origin,
                &nonce,
                &serde_json::to_vec(&case["response"]).unwrap(),
            );
            assert_eq!(
                result.is_ok(),
                case["verdict"] == "ok",
                "{}: {result:?}",
                case["name"]
            );
        }
    }

    #[test]
    fn server_moves_use_a_fresh_native_nonce_for_every_attempt() {
        with_config(&move_config("client", &move_identity()), |_| {
            let mut nonces = Vec::new();
            for _ in 0..2 {
                tauri::async_runtime::block_on(server_move::move_server_with_probe(
                    "https://new.example",
                    |origin, nonce| {
                        nonces.push(nonce);
                        std::future::ready(Ok(signed_move_proof(
                            nonce,
                            &origin.origin().ascii_serialization(),
                            ID,
                            0x11,
                        )))
                    },
                    |_| Ok(()),
                ))
                .unwrap();
            }
            assert_ne!(nonces[0], nonces[1]);
        });
    }

    #[test]
    fn changing_the_config_during_a_proof_cannot_commit_a_stale_move() {
        for field in ["serverUrl", "uiUrl", "mode", "installationPublicKey"] {
            with_config(&move_config("client", &move_identity()), |dir| {
                let mut after_external_edit = Vec::new();
                let result = tauri::async_runtime::block_on(server_move::move_server_with_probe(
                    "https://new.example",
                    |origin, nonce| {
                        update_config_json(|obj| {
                            obj.insert(
                                field.to_string(),
                                serde_json::Value::String("changed".to_string()),
                            );
                            Ok(())
                        })
                        .unwrap();
                        after_external_edit = std::fs::read(dir.join("config.json")).unwrap();
                        std::future::ready(Ok(signed_move_proof(
                            nonce,
                            &origin.origin().ascii_serialization(),
                            ID,
                            0x11,
                        )))
                    },
                    |_| panic!("stale verification must not touch the OS"),
                ));
                assert!(result.is_err(), "accepted stale {field}");
                assert_eq!(
                    std::fs::read(dir.join("config.json")).unwrap(),
                    after_external_edit
                );
            });
        }
    }

    #[test]
    fn native_first_pin_preserves_fields_and_never_replaces_an_existing_pin() {
        with_config(
            r#"{"mode":"client","serverUrl":"wss://old.example","pairCode":"keep-this"}"#,
            |dir| {
                let before = read_config();
                server_move::pin_configured_identity(&before, &move_identity()).unwrap();
                let pinned = std::fs::read(dir.join("config.json")).unwrap();
                assert_eq!(read_config().server_identity, Some(move_identity()));
                assert!(server_move::pin_configured_identity(
                    &read_config(),
                    &ServerIdentity::from_parts(Some(ID), Some(KEY)).unwrap()
                )
                .is_err());
                assert_eq!(std::fs::read(dir.join("config.json")).unwrap(), pinned);
                assert!(
                    server_move::pin_configured_identity(&before, &move_identity()).is_err(),
                    "a stale lookup must not overwrite a newer pin"
                );
                assert_eq!(std::fs::read(dir.join("config.json")).unwrap(), pinned);
                let raw: serde_json::Value = serde_json::from_slice(&pinned).unwrap();
                assert_eq!(raw["pairCode"], "keep-this");
            },
        );
    }

    #[test]
    fn move_target_is_the_root_or_the_claim_page_with_the_token_in_the_fragment() {
        let origin = validate_move_origin("https://new.example").unwrap();
        assert_eq!(move_target_url(&origin, None).as_str(), "https://new.example/");
        let claim = move_target_url(&origin, Some("abc_DEF-123"));
        assert_eq!(claim.path(), "/auth/server-transfer-claim");
        assert_eq!(claim.query(), None);
        assert_eq!(claim.fragment(), Some("token=abc_DEF-123&next=%2F&deviceKind=desktop"));
    }

    #[test]
    fn a_dead_remote_at_cold_start_falls_back_to_the_bundled_app_only_with_an_identity() {
        assert_eq!(remote_cold_start(true, true), RemoteColdStart::Remote);
        assert_eq!(remote_cold_start(true, false), RemoteColdStart::Remote);
        assert_eq!(remote_cold_start(false, false), RemoteColdStart::Remote);
        assert_eq!(remote_cold_start(false, true), RemoteColdStart::Baked);
        let script = remote_unreachable_injection_script("wss://old.example");
        assert!(script.starts_with("if (window.location.protocol === 'tauri:'"));
        assert!(script.contains("__PODIUM_SERVER__ = \"wss://old.example\""));
        assert!(script.contains("__PODIUM_SKIP_SETUP__ = true"));
        assert!(script.contains("__PODIUM_REMOTE_UNREACHABLE__ = true"));
        let identity = ServerIdentity::from_parts(Some(ID), Some(KEY)).unwrap();
        assert_eq!(
            server_identity_injection_script(&identity),
            format!(
                r#"window.__PODIUM_SERVER_IDENTITY__ = {{"installationId":"{ID}","installationPublicKey":"{KEY}"}};"#
            )
        );
    }
}
