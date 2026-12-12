/// What the shell should do at launch, derived purely from the config.
#[derive(Debug, Clone, PartialEq)]
pub enum LaunchAction {
    /// Default: bind the stable local port, spawn the local `podium` (server+daemon), load the
    /// UI from that server (baked dist only if the sidecar is unreachable).
    LocalAllInOne,
    /// `mode=server` (hub-only box): bind the stable local port, spawn `podium server` — the
    /// SERVER role only, no local daemon/agents — and load the UI from that port (#176).
    /// The explicit `server` subcommand (rather than a bare `podium` reading config.mode) also
    /// bypasses the CLI's persistence-managed path, so a systemd/detached-configured hub still
    /// gets a real in-process server child the desktop shell can supervise.
    LocalServerOnly,
    /// Spawn the local `podium` (which reads config → daemon mode → connects to `server_url`);
    /// the window points at the remote (no local server to wait for).
    LocalDaemon {
        server_url: String,
        /// The origin the WINDOW loads, when the server does not serve the UI itself
        /// (PDM-34). `None` — every self-hosted install — keeps today's behaviour of
        /// loading the server's own URL. Only the window target and the IPC capability
        /// origin follow it; the daemon still dials `server_url`.
        ui_url: Option<String>,
    },
    /// Run only the supervisor (no server, no daemon); the window points at the remote
    /// server. A `client` config resolves here since POD-3431: every install runs the
    /// supervisor, which is what takes its updates.
    LocalSupervisor { server_url: String, ui_url: Option<String> },
}

/// PURE resolver: map (mode, serverUrl) → the launch action.
///
/// - `client` + serverUrl  → LocalSupervisor (zero-child parent, window → remote)
/// - `daemon` + serverUrl  → LocalDaemon (spawn local podium daemon, window → remote)
///
/// `ui_url` rides along on the two remote actions rather than deciding any of them: under
/// split hosting it changes only what the WINDOW loads, never what this box runs or what
/// its daemon dials. A `uiUrl` with no `serverUrl` is therefore not a mode — it falls
/// through to LocalAllInOne exactly as it does today.
/// - `supervisor` + serverUrl → LocalSupervisor (spawn zero-child parent, window → remote)
/// - `server` (with or without serverUrl) → LocalServerOnly (spawn `podium server`, no daemon,
///   window → local port). Previously this fell through to LocalAllInOne, silently running a
///   local daemon + agents on a hub-only box (#176).
/// - everything else (all-in-one / unset / missing serverUrl) → LocalAllInOne
pub fn resolve_launch(
    mode: Option<&str>,
    server_url: Option<&str>,
    ui_url: Option<&str>,
) -> LaunchAction {
    let ui_url = ui_url.filter(|url| !url.is_empty()).map(str::to_string);
    match (mode, server_url) {
        (Some("client"), Some(url)) if !url.is_empty() => LaunchAction::LocalSupervisor {
            server_url: url.to_string(),
            ui_url,
        },
        (Some("daemon"), Some(url)) if !url.is_empty() => LaunchAction::LocalDaemon {
            server_url: url.to_string(),
            ui_url,
        },
        (Some("supervisor"), Some(url)) if !url.is_empty() => LaunchAction::LocalSupervisor {
            server_url: url.to_string(),
            ui_url,
        },
        (Some("server"), _) => LaunchAction::LocalServerOnly,
        _ => LaunchAction::LocalAllInOne,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cloud_workspace_never_launches_a_server_sidecar() {
        let api = "wss://api.podium.do";
        for ui in [None, Some("https://app.podium.do/w/example")] {
            for mode in ["client", "supervisor", "daemon"] {
                let action = resolve_launch(Some(mode), Some(api), ui);
                match action {
                    LaunchAction::LocalSupervisor { server_url, .. }
                    | LaunchAction::LocalDaemon { server_url, .. } => assert_eq!(server_url, api),
                    LaunchAction::LocalServerOnly | LaunchAction::LocalAllInOne => {
                        panic!("cloud {mode} must never start a local server")
                    }
                }
            }
        }
    }
}
