//! TLS WebSocket bridge with certificate pinning (trust-on-first-use).
//!
//! The webview's own WebSocket cannot connect to a self-signed server, so the
//! connection is made here. Two commands are exposed:
//!
//! * `tls_probe`  â€“ completes a TLS handshake *without sending any data* and
//!   returns the server certificate fingerprint, so the UI can ask the user to
//!   trust it (first connect) or warn about a change.
//! * `ws_connect` â€“ opens `wss://host:port/ws`, accepting ONLY a certificate
//!   whose SHA-256 fingerprint equals the pinned one. Hostname and CA checks
//!   are replaced by the pin (like TeamSpeak / SSH), the TLS handshake
//!   signature is still verified normally.
//!
//! There is no unpinned connect path in this module.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, SignatureScheme};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::ipc::Channel;
use tauri::State;
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio_rustls::client::TlsStream;
use tokio_rustls::TlsConnector;
use tokio_tungstenite::tungstenite::Message;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_MESSAGE: usize = 64 << 10;

/// Events delivered to JavaScript over a `Channel`.
#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum WsEvent {
    Message { data: String },
    Closed { code: u16, reason: String },
}

/// Result of `ws_connect`.
#[derive(Serialize)]
pub struct Connected {
    id: u32,
    /// IP address of the server as connected to (after DNS resolution). The
    /// client offers it as an extra ICE candidate for the media port, so
    /// voice works whenever signaling does (e.g. manual port forwarding).
    peer_ip: String,
}

enum Cmd {
    Text(String),
    Close,
}

#[derive(Default)]
pub struct WsState {
    next_id: AtomicU32,
    conns: Arc<Mutex<HashMap<u32, mpsc::UnboundedSender<Cmd>>>>,
}

/// Lowercase, colon-separated hex SHA-256 of the DER certificate.
pub fn fingerprint(der: &[u8]) -> String {
    Sha256::digest(der)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<Vec<_>>()
        .join(":")
}

fn normalize_fingerprint(fp: &str) -> Result<String, String> {
    let fp = fp.trim().to_ascii_lowercase();
    let valid = fp.len() == 95
        && fp.split(':').count() == 32
        && fp.split(':').all(|p| p.len() == 2 && p.chars().all(|c| c.is_ascii_hexdigit()));
    if valid {
        Ok(fp)
    } else {
        Err("invalid certificate fingerprint".into())
    }
}

#[derive(Debug)]
struct PinVerifier {
    /// None = probe mode: record the fingerprint (the probe never sends data).
    expected: Option<String>,
    seen: Arc<Mutex<Option<String>>>,
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for PinVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let fp = fingerprint(end_entity.as_ref());
        *self.seen.lock().unwrap() = Some(fp.clone());
        match &self.expected {
            Some(expected) if *expected != fp => Err(rustls::Error::General(
                "certificate fingerprint mismatch".into(),
            )),
            _ => Ok(ServerCertVerified::assertion()),
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

fn bare_host(host: &str) -> &str {
    host.trim().trim_start_matches('[').trim_end_matches(']')
}

async fn tls_connect(
    host: &str,
    port: u16,
    expected: Option<String>,
) -> Result<(TlsStream<TcpStream>, String), String> {
    let host = bare_host(host);
    if host.is_empty() {
        return Err("empty host".into());
    }
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let seen = Arc::new(Mutex::new(None));
    let verifier = PinVerifier {
        expected,
        seen: seen.clone(),
        provider: provider.clone(),
    };
    let config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_no_client_auth();
    let server_name = ServerName::try_from(host.to_string()).map_err(|e| e.to_string())?;

    let fut = async {
        let tcp = TcpStream::connect((host, port))
            .await
            .map_err(|e| format!("connect failed: {e}"))?;
        tcp.set_nodelay(true).ok();
        TlsConnector::from(Arc::new(config))
            .connect(server_name, tcp)
            .await
            .map_err(|e| format!("TLS handshake failed: {e}"))
    };
    let stream = tokio::time::timeout(CONNECT_TIMEOUT, fut)
        .await
        .map_err(|_| "connection timed out".to_string())??;
    let fp = seen
        .lock()
        .unwrap()
        .clone()
        .ok_or("server sent no certificate")?;
    Ok((stream, fp))
}

/// Returns the server's certificate fingerprint. No application data is sent.
#[tauri::command]
pub async fn tls_probe(host: String, port: u16) -> Result<String, String> {
    let (stream, fp) = tls_connect(&host, port, None).await?;
    drop(stream);
    Ok(fp)
}

/// Opens a pinned WebSocket. Returns a connection id for `ws_send`/`ws_close`
/// and the server IP.
#[tauri::command]
pub async fn ws_connect(
    state: State<'_, WsState>,
    host: String,
    port: u16,
    fingerprint: String,
    on_event: Channel<WsEvent>,
) -> Result<Connected, String> {
    let expected = normalize_fingerprint(&fingerprint)?;
    let (stream, _) = tls_connect(&host, port, Some(expected)).await?;
    let peer_ip = stream
        .get_ref()
        .0
        .peer_addr()
        .map(|a| a.ip().to_canonical().to_string())
        .unwrap_or_default();

    let h = bare_host(&host);
    let url = if h.contains(':') {
        format!("wss://[{h}]:{port}/ws")
    } else {
        format!("wss://{h}:{port}/ws")
    };
    let (ws, _resp) = tokio::time::timeout(CONNECT_TIMEOUT, tokio_tungstenite::client_async(url, stream))
        .await
        .map_err(|_| "WebSocket handshake timed out".to_string())?
        .map_err(|e| format!("WebSocket handshake failed: {e}"))?;

    let id = state.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    let (tx, mut rx) = mpsc::unbounded_channel::<Cmd>();
    state.conns.lock().unwrap().insert(id, tx);
    let conns = state.conns.clone();

    tauri::async_runtime::spawn(async move {
        let (mut sink, mut source) = ws.split();
        let (mut code, mut reason) = (1006u16, String::new());
        loop {
            tokio::select! {
                cmd = rx.recv() => match cmd {
                    Some(Cmd::Text(t)) => {
                        if let Err(e) = sink.send(Message::text(t)).await {
                            reason = e.to_string();
                            break;
                        }
                    }
                    Some(Cmd::Close) | None => {
                        let _ = sink.send(Message::Close(None)).await;
                        code = 1000;
                        break;
                    }
                },
                msg = source.next() => match msg {
                    Some(Ok(Message::Text(t))) => {
                        if t.len() > MAX_MESSAGE {
                            reason = "message too large".into();
                            break;
                        }
                        if on_event.send(WsEvent::Message { data: t.as_str().to_owned() }).is_err() {
                            // The webview side is gone (page reload).
                            let _ = sink.send(Message::Close(None)).await;
                            break;
                        }
                    }
                    Some(Ok(Message::Close(frame))) => {
                        if let Some(f) = frame {
                            code = u16::from(f.code);
                            reason = f.reason.to_string();
                        } else {
                            code = 1005;
                        }
                        break;
                    }
                    Some(Ok(_)) => {} // ping/pong/binary
                    Some(Err(e)) => {
                        reason = e.to_string();
                        break;
                    }
                    None => break,
                },
            }
        }
        conns.lock().unwrap().remove(&id);
        let _ = on_event.send(WsEvent::Closed { code, reason });
    });
    Ok(Connected { id, peer_ip })
}

#[tauri::command]
pub fn ws_send(state: State<'_, WsState>, id: u32, data: String) -> Result<(), String> {
    let conns = state.conns.lock().unwrap();
    let tx = conns.get(&id).ok_or("connection closed")?;
    tx.send(Cmd::Text(data)).map_err(|_| "connection closed".to_string())
}

#[tauri::command]
pub fn ws_close(state: State<'_, WsState>, id: u32) {
    if let Some(tx) = state.conns.lock().unwrap().get(&id) {
        let _ = tx.send(Cmd::Close);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprint_format() {
        let fp = fingerprint(b"hello");
        assert_eq!(fp.len(), 95);
        assert!(normalize_fingerprint(&fp.to_uppercase()).is_ok());
        assert!(normalize_fingerprint("aa:bb").is_err());
        assert!(normalize_fingerprint(&fp.replace(':', "-")).is_err());
    }
}
