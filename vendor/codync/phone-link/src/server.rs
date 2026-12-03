//! The direct route: `GET /channel?v=1` upgraded to a WebSocket, on Wi-Fi or Tailscale
//! (spec §7.5). No bearer token: the channel handshake authenticates both ends.

use crate::Link;
use crate::channel::{self, MAX_WS_MESSAGE, Out, Transport};
use futures::{SinkExt as _, StreamExt as _};
use serde_json::Value;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, WebSocketConfig};

const PING: Duration = Duration::from_secs(15);

/// Accepts phones on `listener` until the task is dropped.
pub async fn serve(link: Arc<Link>, listener: TcpListener) {
    loop {
        let Ok((stream, peer)) = listener.accept().await else {
            continue;
        };
        let link = link.clone();
        tokio::spawn(async move { accept(link, stream, peer).await });
    }
}

fn refuse(status: StatusCode, body: &str) -> ErrorResponse {
    let mut r = ErrorResponse::new(Some(body.to_owned()));
    *r.status_mut() = status;
    r
}

/// Only `/channel?v=1` upgrades. The error type is tungstenite's callback signature.
#[allow(clippy::result_large_err)]
fn check_path(req: &Request, resp: Response) -> Result<Response, ErrorResponse> {
    let uri = req.uri();
    if uri.path() != "/channel" {
        return Err(refuse(StatusCode::NOT_FOUND, "not found"));
    }
    let v1 = uri.query().unwrap_or_default().split('&').any(|p| p == "v=1");
    if !v1 {
        return Err(refuse(StatusCode::UPGRADE_REQUIRED, r#"{"error":{"code":"upgradeRequired"}}"#));
    }
    Ok(resp)
}

async fn accept(link: Arc<Link>, stream: TcpStream, peer: SocketAddr) {
    let mut config = WebSocketConfig::default();
    config.max_message_size = Some(MAX_WS_MESSAGE);
    config.max_frame_size = Some(MAX_WS_MESSAGE);
    let Ok(ws) = tokio_tungstenite::accept_hdr_async_with_config(stream, check_path, Some(config)).await else {
        return;
    };
    let (mut sink, mut source) = ws.split();
    let (in_tx, incoming) = mpsc::channel(64);
    let (outgoing, mut out_rx) = mpsc::channel::<Out>(64);
    let reader = tokio::spawn(async move {
        while let Some(Ok(msg)) = source.next().await {
            let v = match msg {
                Message::Text(t) => serde_json::from_str(t.as_str()).unwrap_or(Value::Null),
                Message::Binary(_) => Value::Null,
                Message::Close(_) => break,
                Message::Ping(_) | Message::Pong(_) | Message::Frame(_) => continue,
            };
            if in_tx.send(v).await.is_err() {
                break;
            }
        }
    });
    let writer = tokio::spawn(async move {
        let mut ping = tokio::time::interval(PING);
        ping.tick().await;
        loop {
            tokio::select! {
                out = out_rx.recv() => {
                    let msg = match out {
                        Some(Out::Msg(v)) => Message::Text(v.to_string().into()),
                        Some(Out::Close(code, reason)) => Message::Close(Some(CloseFrame { code: CloseCode::from(code), reason: reason.into() })),
                        None => Message::Close(None),
                    };
                    let last = matches!(msg, Message::Close(_));
                    if sink.send(msg).await.is_err() || last {
                        break;
                    }
                }
                _ = ping.tick() => {
                    if sink.send(Message::Ping(Vec::new().into())).await.is_err() {
                        break;
                    }
                }
            }
        }
    });
    channel::run(link, Transport { incoming, outgoing }, peer.ip().to_canonical().to_string(), None).await;
    let _ = writer.await;
    reader.abort();
}
