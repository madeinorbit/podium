//! The page only names a move candidate. Native code proves possession of the pinned
//! installation key before persisting it or allowing any cookie/capability/navigation effect.
use super::{read_config, update_config_json, DesktopConfig, ServerIdentity};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ring::{rand::SecureRandom, signature};
use serde_json::{Map, Value};
use std::future::Future;
use tauri::Url;

const LOCATE_PATH: &str = "/.well-known/podium/locate";
const LOCATE_PREFIX: &[u8] = b"podium-locate-v1\n";
const MAX_PROOF_BYTES: usize = 4096;
const MAX_VERSION_BYTES: usize = 32768;

pub struct CommittedServerMove {
    pub origin: Url,
    pub source: Url,
    pub server_url: String,
}

fn native_client() -> Result<reqwest::Client, String> {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    reqwest::Client::builder()
        .https_only(true)
        .timeout(std::time::Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| format!("cannot prepare server identity probe: {error}"))
}

async fn read_bounded(mut response: reqwest::Response, limit: usize) -> Result<Vec<u8>, String> {
    if response.status() != reqwest::StatusCode::OK {
        return Err(format!(
            "server identity probe returned {}",
            response.status()
        ));
    }
    if response
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err("server identity response is too large".into());
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
        if chunk.len() > limit.saturating_sub(body.len()) {
            return Err("server identity response is too large".into());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

async fn fetch_proof(
    client: reqwest::Client,
    origin: Url,
    nonce: [u8; 32],
) -> Result<Vec<u8>, String> {
    // This client has no WebView cookie jar or authentication headers. Never follow a
    // redirect: a proof must come from the exact candidate and name that same origin.
    let response = client
        .post(
            origin
                .join(LOCATE_PATH)
                .map_err(|error| error.to_string())?,
        )
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(serde_json::json!({"nonce": URL_SAFE_NO_PAD.encode(nonce)}).to_string())
        .send()
        .await
        .map_err(|error| format!("cannot prove the new server: {error}"))?;
    read_bounded(response, MAX_PROOF_BYTES).await
}

/// The same protocol and vectors as `packages/protocol/src/server-locate.ts`.
pub(super) fn verify_proof(
    identity: &ServerIdentity,
    origin: &Url,
    nonce: &[u8; 32],
    body: &[u8],
) -> Result<(), String> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Proof {
        installation_id: String,
        public_url: String,
        signature: String,
    }
    if body.len() > MAX_PROOF_BYTES {
        return Err("server identity response is too large".into());
    }
    let proof: Proof = serde_json::from_slice(body)
        .map_err(|_| "the new server did not provide an installation proof".to_string())?;
    if proof.installation_id != identity.installation_id {
        return Err("the new server belongs to a different installation".into());
    }
    if super::validate_move_origin(&proof.public_url)?.origin() != origin.origin() {
        return Err("the installation proof names a different origin".into());
    }
    let key = URL_SAFE_NO_PAD
        .decode(
            identity
                .installation_public_key
                .strip_prefix("ed25519:")
                .unwrap_or(""),
        )
        .map_err(|_| "the pinned installation key is invalid".to_string())?;
    let signed = URL_SAFE_NO_PAD
        .decode(&proof.signature)
        .map_err(|_| "the installation signature is invalid".to_string())?;
    if key.len() != 32 || signed.len() != 64 {
        return Err("the installation proof has an invalid key or signature".into());
    }
    let message = [LOCATE_PREFIX, nonce.as_slice(), proof.public_url.as_bytes()].concat();
    signature::UnparsedPublicKey::new(&signature::ED25519, key)
        .verify(&message, &signed)
        .map_err(|_| "the new server did not prove the pinned installation key".to_string())
}

fn remote_source(config: &DesktopConfig) -> Result<Url, String> {
    if !matches!(
        config.mode.as_deref(),
        Some("client" | "daemon" | "supervisor")
    ) {
        return Err("only a window on a remote server follows it".into());
    }
    let server = config
        .server_url
        .as_deref()
        .ok_or("no remote server is configured")?;
    super::validate_server_transport(server)?;
    Url::parse(&super::remote_window_origin_url(
        server,
        config.ui_url.as_deref(),
    ))
    .map_err(|error| error.to_string())
}

fn require_same_server(obj: &Map<String, Value>, before: &DesktopConfig) -> Result<(), String> {
    let identity = ServerIdentity::from_parts(
        obj.get("installationId").and_then(Value::as_str),
        obj.get("installationPublicKey").and_then(Value::as_str),
    );
    if obj.get("mode").and_then(Value::as_str) != before.mode.as_deref()
        || obj.get("serverUrl").and_then(Value::as_str) != before.server_url.as_deref()
        || obj
            .get("uiUrl")
            .and_then(Value::as_str)
            .filter(|url| !url.is_empty())
            != before.ui_url.as_deref()
        || identity != before.server_identity
    {
        return Err("the configured server changed during verification; retry the move".into());
    }
    Ok(())
}

pub async fn move_server(
    origin: &str,
    apply: impl FnOnce(CommittedServerMove) -> Result<(), String>,
) -> Result<(), String> {
    let client = native_client()?;
    move_server_with_probe(
        origin,
        |target, nonce| fetch_proof(client, target, nonce),
        apply,
    )
    .await
}

pub(super) async fn move_server_with_probe<P, F>(
    origin: &str,
    probe: P,
    apply: impl FnOnce(CommittedServerMove) -> Result<(), String>,
) -> Result<(), String>
where
    P: FnOnce(Url, [u8; 32]) -> F,
    F: Future<Output = Result<Vec<u8>, String>>,
{
    let target = super::validate_move_origin(origin)?;
    let before = read_config();
    let source = remote_source(&before)?;
    let identity = before
        .server_identity
        .as_ref()
        .ok_or("no installation identity is pinned")?;
    let mut nonce = [0; 32];
    ring::rand::SystemRandom::new()
        .fill(&mut nonce)
        .map_err(|_| "cannot generate a fresh server identity challenge".to_string())?;
    let proof = probe(target.clone(), nonce).await?;
    verify_proof(identity, &target, &nonce, &proof)?;
    let server_url = super::server_url_for_origin(&target);
    update_config_json(|obj| {
        require_same_server(obj, &before)?;
        obj.insert("serverUrl".into(), Value::String(server_url.clone()));
        obj.remove("uiUrl");
        Ok(())
    })?;
    // All OS effects, including transfer claims, share this one proof boundary.
    apply(CommittedServerMove {
        origin: target,
        source,
        server_url,
    })
}

/// Upgrade an unpinned profile from its configured HTTPS server before loading any page.
/// Existing pins are never replaced. Page arguments and WebView responses play no part.
pub async fn learn_configured_server_identity(server_url: &str) -> Result<ServerIdentity, String> {
    let before = read_config();
    remote_source(&before)?;
    if before.server_url.as_deref() != Some(server_url) {
        return Err("the configured server changed before identity lookup".into());
    }
    if let Some(identity) = before.server_identity.as_ref() {
        return Ok(identity.clone());
    }
    let origin =
        super::validate_move_origin(&super::validated_webview_http_url(server_url)?.to_string())?;
    let response = native_client()?
        .get(origin.join("/version").map_err(|error| error.to_string())?)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    let version: Value = serde_json::from_slice(&read_bounded(response, MAX_VERSION_BYTES).await?)
        .map_err(|_| "the configured server returned an invalid version".to_string())?;
    let identity = ServerIdentity::from_parts(
        version.get("installationId").and_then(Value::as_str),
        version.get("installationPublicKey").and_then(Value::as_str),
    )
    .ok_or("the configured server did not provide an installation identity")?;
    pin_configured_identity(&before, &identity)?;
    Ok(identity)
}

pub(super) fn pin_configured_identity(
    before: &DesktopConfig,
    identity: &ServerIdentity,
) -> Result<(), String> {
    remote_source(before)?;
    if before.server_identity.is_some() {
        return Err("an installation identity is already pinned".into());
    }
    update_config_json(|obj| {
        require_same_server(obj, before)?;
        obj.insert(
            "installationId".into(),
            Value::String(identity.installation_id.clone()),
        );
        obj.insert(
            "installationPublicKey".into(),
            Value::String(identity.installation_public_key.clone()),
        );
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_identity_probes_refuse_plaintext_before_sending_a_request() {
        tauri::async_runtime::block_on(async {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let origin = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
            assert!(fetch_proof(native_client().unwrap(), origin, [0; 32])
                .await
                .is_err());
            assert!(
                tokio::time::timeout(std::time::Duration::from_millis(50), listener.accept())
                    .await
                    .is_err()
            );
        });
    }
}
