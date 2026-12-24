fn main() {
    println!("cargo:rerun-if-env-changed=PODIUM_DESKTOP_RELEASE_CHANNEL");
    if let Ok(channel) = std::env::var("PODIUM_DESKTOP_RELEASE_CHANNEL") {
        if channel != "stable" && channel != "edge" && channel != "dev" {
            panic!("PODIUM_DESKTOP_RELEASE_CHANNEL must be stable, edge, or dev, got {channel}");
        }
    }

    stamp_hosted_origins();

    // App-defined commands must be declared so tauri-build generates their
    // allow-* permissions for the capability system.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "choose_server",
            "enable_hosting",
            "client_registration_status",
            "register_client",
            "begin_cloud_sign_in",
            "daemon_connectivity",
            "runtime_probe_report",
            "claim_update_ownership",
            "check_update",
            "install_update",
            "set_update_channel",
            "cloud_move",
            "move_server",
        ]),
    ))
    .expect("failed to run tauri-build");

    // tauri-build sets TAURI_ENV_TARGET_TRIPLE for codegen, even under direct cargo
    // cross-builds. Read afterwards with the same loader as generate_context!:
    // platform config and TAURI_CONFIG overrides preserve prerelease/build metadata.
    // Stamping it makes the real app version available to the FIRST log and panic
    // hook, before an app handle (or even the generated context) exists.
    let (config, _) = tauri_codegen::get_config(std::path::Path::new("tauri.conf.json"))
        .expect("failed to read desktop app config");
    let version = config
        .version
        .expect("desktop app version must be configured in tauri.conf.json");
    println!("cargo:rustc-env=PODIUM_DESKTOP_APP_VERSION={version}");
}

// Only dev-channel builds may opt into the private staging endpoints. Stamp
// validated data into the binary, never consult the launch environment.
fn stamp_hosted_origins() {
    use std::env::var;
    for key in ["PODIUM_CLOUD_STAGE", "PODIUM_STAGING_API_ORIGIN", "PODIUM_STAGING_APP_ORIGIN"] {
        println!("cargo:rerun-if-env-changed={key}");
    }
    println!("cargo:rerun-if-changed=../../../packages/client-core/src/accounts/hosted-origins.json");
    let mut origins: serde_json::Value =
        serde_json::from_str(include_str!("../../../packages/client-core/src/accounts/hosted-origins.json")).unwrap();
    let stage = var("PODIUM_CLOUD_STAGE").unwrap_or_else(|_| "production".into());
    match stage.as_str() {
        "production" => {}
        "staging" => {
            assert_eq!(var("PODIUM_DESKTOP_RELEASE_CHANNEL").as_deref(), Ok("dev"),
                "staging requires the dev release channel");
            let read = |key| {
                let value = var(key).unwrap_or_else(|_| panic!("missing {key}"));
                let url = url::Url::parse(&value).expect("invalid staging URL");
                assert!(url.scheme() == "https" && url.origin().ascii_serialization() == value
                    && origins["api"] != value && origins["app"] != value,
                    "{key} must be a staging HTTPS origin without a trailing slash");
                value
            };
            let api = read("PODIUM_STAGING_API_ORIGIN");
            let app = read("PODIUM_STAGING_APP_ORIGIN");
            origins = serde_json::json!({
                "api": api, "app": app, "signIn": format!("{app}/account/sign-in"),
            });
        }
        _ => panic!("unknown PODIUM_CLOUD_STAGE"),
    }
    println!("cargo:rustc-env=PODIUM_HOSTED_ORIGINS={origins}");
    println!("cargo:rustc-env=PODIUM_HOSTED_STAGE={stage}");
}
