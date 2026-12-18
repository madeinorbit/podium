//! A hosted move changes the installation. The page cannot prove it with the
//! old installation key. Ask the configured origin ourselves, without redirects,
//! require its HttpOnly cookie and let the native prompt make the decision.
use super::{read_config, state_dir, update_config_json, write_locked_config, HOSTED_ORIGINS};
use serde_json::Value;
use tauri::{Manager, Url};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

const REFUSED: &str = "The signed-in workspace did not confirm this move.";
const FAILED: &str = "Could not finish the move to Podium Cloud.";

fn source_of(config: &Value) -> Option<Url> {
    let server = config
        .get("desktopMoveSource")
        .or_else(|| config.get("serverUrl"))?
        .as_str()?;
    let source = super::validated_webview_http_url(server).ok()?;
    if source.scheme() != "https"
        && !(source.scheme() == "http" && super::is_loopback_server(&source))
    {
        return None;
    }
    Some(source)
}

/// A daemon can move while the app is closed. Keep its old window origin until
/// the person confirms. The daemon still reads its actual endpoint from config.
pub fn pending_desktop_source() -> Option<String> {
    let config: Value =
        serde_json::from_slice(&std::fs::read(state_dir().join("config.json")).ok()?).ok()?;
    config.get("desktopMoveSource")?;
    Some(source_of(&config)?.origin().ascii_serialization())
}

fn matches_notice(
    source: &Url,
    page: &Url,
    signed_in: bool,
    notice: &Value,
    answer: &Value,
) -> bool {
    signed_in
        && page.origin() == source.origin()
        && source.origin().ascii_serialization() != HOSTED_ORIGINS.api
        && notice["source"] == source.origin().ascii_serialization()
        && notice["movedTo"] == HOSTED_ORIGINS.api
        && answer["error"] == "workspace-moved"
        && answer["movedTo"] == notice["movedTo"]
        && answer["workspaceId"] == notice["workspaceId"]
        && answer["workspaceId"]
            .as_str()
            .is_some_and(|id| !id.is_empty())
}

async fn probe(source: &Url) -> Result<Value, String> {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    let mut response = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|_| REFUSED)?
        .get(source.join("/auth/status").map_err(|_| REFUSED)?)
        .send()
        .await
        .map_err(|_| REFUSED)?;
    if response.status() != reqwest::StatusCode::GONE {
        return Err(REFUSED.into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| REFUSED)? {
        if bytes.len() + chunk.len() > 4096 {
            return Err(REFUSED.into());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| REFUSED.into())
}

#[tauri::command]
pub async fn cloud_move(
    window: tauri::WebviewWindow,
    action: String,
    notice: Option<Value>,
    text: Option<Value>,
) -> Result<Value, String> {
    let page = window.url().map_err(|_| REFUSED)?;
    let path = state_dir().join("cloud-composer.json");
    if window.label() != "main" {
        return Err(REFUSED.into());
    }
    if page.origin().ascii_serialization() == HOSTED_ORIGINS.app {
        return match action.as_str() {
            "read" => Ok(std::fs::read(path)
                .ok()
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                .unwrap_or_default()),
            "clear" => {
                if path.exists() {
                    std::fs::remove_file(path).map_err(|_| FAILED)?;
                }
                Ok(Value::Null)
            }
            _ => Err(REFUSED.into()),
        };
    }
    if action == "finish" && read_config().start_cloud_sign_in {
        // Recreate the window with the normal Cloud capabilities and sign-in
        // handoff. No transfer claim, copied cookie or old installation pin.
        window.app_handle().request_restart();
        return Ok(Value::Null);
    }
    if action != "confirm" {
        return Err(REFUSED.into());
    }
    let config: Value = serde_json::from_slice(
        &std::fs::read(state_dir().join("config.json")).map_err(|_| REFUSED)?,
    )
    .map_err(|_| REFUSED)?;
    let source = source_of(&config).ok_or(REFUSED)?;
    let notice = notice.ok_or(REFUSED)?;
    if page.origin() != source.origin() {
        return Err(REFUSED.into());
    }
    let cookie = || {
        window
            .cookies_for_url(source.clone())
            .ok()?
            .into_iter()
            .find(|c| {
                c.name() == super::device_sign_in_cookie_name(source.scheme())
                    && c.http_only() == Some(true)
                    && !c.value().is_empty()
            })
    };
    let old = cookie().ok_or(REFUSED)?;
    let answer = probe(&source).await?;
    if !matches_notice(&source, &page, true, &notice, &answer) {
        return Err(REFUSED.into());
    }
    let confirmed = window
        .dialog()
        .message(format!(
            "This workspace moved to Podium Cloud\n\n{}\n→ {}\n\nSwitch servers and sign in again?",
            source.origin().ascii_serialization(),
            HOSTED_ORIGINS.api
        ))
        .title("Podium")
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Switch and sign in".into(),
            "Cancel".into(),
        ))
        .blocking_show();
    if !confirmed {
        return Ok(Value::Bool(false));
    }
    if window.url().map_err(|_| REFUSED)?.origin() != source.origin()
        || cookie().is_none_or(|now| now.value() != old.value())
    {
        return Err(REFUSED.into());
    }
    let target = super::validate_move_origin(&HOSTED_ORIGINS.api)?;
    update_config_json(|obj| {
        for field in [
            "mode",
            "serverUrl",
            "uiUrl",
            "desktopMoveSource",
            "workspaceId",
            "installationId",
            "installationPublicKey",
        ] {
            if obj.get(field) != config.get(field) {
                return Err(REFUSED.into());
            }
        }
        let workspace_id = answer["workspaceId"].as_str().ok_or(REFUSED)?;
        if config["desktopMoveSource"].is_string()
            && (!config["serverUrl"]
                .as_str()
                .is_some_and(super::hosted_server)
                || config["workspaceId"] != answer["workspaceId"])
        {
            return Err(REFUSED.into());
        }
        if let Some(text) = text {
            if text["workspaceId"] != answer["workspaceId"] {
                return Err(REFUSED.into());
            }
            write_locked_config(&path, &text).map_err(|_| FAILED)?;
        }
        obj.insert(
            "serverUrl".into(),
            Value::String(super::server_url_for_origin(&target)),
        );
        let mut ui = Url::parse(&HOSTED_ORIGINS.app).map_err(|_| REFUSED)?;
        ui.query_pairs_mut()
            .append_pair("workspaceId", workspace_id);
        obj.insert("uiUrl".into(), Value::String(ui.to_string()));
        obj.insert("workspaceId".into(), answer["workspaceId"].clone());
        obj.insert("desktopCloudSignIn".into(), Value::Bool(true));
        for field in [
            "desktopMoveSource",
            "installationId",
            "installationPublicKey",
        ] {
            obj.remove(field);
        }
        Ok(())
    })?;
    window.delete_cookie(old).map_err(|_| FAILED)?;
    Ok(Value::Bool(true))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cloud_move_requires_the_signed_in_origin_and_the_exact_answer() {
        let source = Url::parse("https://old.example").unwrap();
        let other = Url::parse("https://other.example").unwrap();
        let mut notice = serde_json::json!({"source":"https://old.example","movedTo":HOSTED_ORIGINS.api,"workspaceId":"ws_a"});
        let answer = serde_json::json!({"error":"workspace-moved","movedTo":HOSTED_ORIGINS.api,"workspaceId":"ws_a"});
        assert!(matches_notice(&source, &source, true, &notice, &answer));
        assert!(!matches_notice(&source, &other, true, &notice, &answer));
        assert!(!matches_notice(&source, &source, false, &notice, &answer));
        notice["movedTo"] = serde_json::json!("https://other.example");
        assert!(!matches_notice(&source, &source, true, &notice, &answer));
    }
}
