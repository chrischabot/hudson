use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use browse_cdp::{Cdp, CdpError, CdpEvent};
use browse_core::{DriverError, DriverResult, TargetId};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_MESSAGE: usize = 512 << 20;

type PendingMap = Arc<Mutex<HashMap<i64, oneshot::Sender<Result<Value, CdpError>>>>>;

struct PendingGuard<'a> {
    id: i64,
    pending: &'a PendingMap,
}

impl Drop for PendingGuard<'_> {
    fn drop(&mut self) {
        self.pending.lock().unwrap().remove(&self.id);
    }
}

struct TabRoute {
    root_session: String,
    events: broadcast::Sender<CdpEvent>,
}

#[derive(Default)]
struct SessionRouter {
    session_to_tab: HashMap<String, TargetId>,
    tabs: HashMap<TargetId, TabRoute>,
    auto_attached_pages: HashMap<TargetId, String>,
}

impl SessionRouter {
    fn register_tab(&mut self, target: TargetId, root_session: String) -> broadcast::Sender<CdpEvent> {
        if let Some(previous) = self.tabs.remove(&target) {
            self.session_to_tab.retain(|_, owner| owner != &target);
            drop(previous);
        }
        let (events, _) = broadcast::channel(4096);
        self.session_to_tab.insert(root_session.clone(), target.clone());
        self.tabs.insert(target, TabRoute { root_session, events: events.clone() });
        events
    }

    fn unregister_tab(&mut self, target: &TargetId) {
        self.tabs.remove(target);
        self.auto_attached_pages.remove(target);
        self.session_to_tab.retain(|_, owner| owner != target);
    }

    fn detach_session(&mut self, gone: &str) {
        let Some(target) = self.session_to_tab.remove(gone) else {
            return;
        };
        let is_root = self.tabs.get(&target).is_some_and(|tab| tab.root_session == gone);
        if is_root {
            if let Some(tab) = self.tabs.remove(&target) {
                let _ = tab.events.send(CdpEvent {
                    method: "Inspector.detached".into(),
                    params: json!({ "reason": "target_detached" }),
                    session_id: None,
                });
            }
            self.auto_attached_pages.remove(&target);
            self.session_to_tab.retain(|_, owner| owner != &target);
        }
    }
}

pub struct BrowserWs {
    out: mpsc::UnboundedSender<Message>,
    pending: PendingMap,
    next_id: AtomicI64,
    browser_events: Mutex<Option<broadcast::Sender<CdpEvent>>>,
    router: Arc<Mutex<SessionRouter>>,
    closed: AtomicBool,
    reader: Mutex<Option<tokio::task::AbortHandle>>,
}

impl BrowserWs {
    pub async fn connect(url: &str) -> DriverResult<Arc<BrowserWs>> {
        let (ws, _) = Self::connect_loopback_checked(url, false).await?;
        Ok(ws)
    }

    pub async fn connect_loopback_checked(url: &str, allow_remote: bool) -> DriverResult<(Arc<BrowserWs>, bool)> {
        let parsed = url::Url::parse(url.trim())
            .map_err(|error| DriverError::Protocol(format!("invalid DevTools URL {url}: {error}")))?;
        if parsed.scheme() != "ws" {
            return Err(DriverError::Refused(format!("DevTools URL must use ws://, got {}", parsed.scheme())));
        }
        let host = parsed
            .host_str()
            .filter(|h| !h.is_empty())
            .ok_or_else(|| DriverError::Protocol(format!("DevTools URL {url} has no host")))?
            .to_string();
        let port = parsed
            .port_or_known_default()
            .ok_or_else(|| DriverError::Protocol(format!("DevTools URL {url} has no port")))?;
        let lookup = tokio::time::timeout(LOOKUP_TIMEOUT, tokio::net::lookup_host(format!("{host}:{port}")))
            .await
            .map_err(|_| DriverError::Timeout(LOOKUP_TIMEOUT))?
            .map_err(|error| DriverError::Protocol(format!("could not resolve {host}:{port}: {error}")))?;
        let addresses: Vec<std::net::SocketAddr> = lookup.collect();
        if addresses.is_empty() {
            return Err(DriverError::Protocol(format!("no addresses resolved for {host}:{port}")));
        }
        if !allow_remote && !addresses.iter().all(|addr| addr.ip().is_loopback()) {
            return Err(DriverError::Refused(format!("CDP endpoint at {url} is not loopback")));
        }
        let stream = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(&addresses[..]))
            .await
            .map_err(|_| DriverError::Timeout(CONNECT_TIMEOUT))?
            .map_err(|error| DriverError::Protocol(format!("could not connect to {url}: {error}")))?;
        let local = stream.peer_addr().map(|peer| peer.ip().is_loopback()).unwrap_or(false);
        if !local && !allow_remote {
            return Err(DriverError::Refused(format!("CDP endpoint at {url} is not loopback")));
        }
        let ws = Self::connect_stream(url, stream).await?;
        Ok((ws, local))
    }

    pub async fn connect_stream(url: &str, stream: TcpStream) -> DriverResult<Arc<BrowserWs>> {
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_MESSAGE))
            .max_frame_size(Some(MAX_MESSAGE));
        let (socket, _) = tokio::time::timeout(
            CONNECT_TIMEOUT,
            tokio_tungstenite::client_async_with_config(url, stream, Some(config)),
        )
        .await
        .map_err(|_| DriverError::Timeout(CONNECT_TIMEOUT))?
        .map_err(|error| DriverError::Protocol(format!("WebSocket handshake with {url} failed: {error}")))?;
        let (mut write, mut read) = socket.split();
        let (out, mut outgoing) = mpsc::unbounded_channel::<Message>();
        let (browser_events, _) = broadcast::channel(2048);
        let ws = Arc::new(BrowserWs {
            out,
            pending: Arc::default(),
            next_id: AtomicI64::new(1),
            browser_events: Mutex::new(Some(browser_events)),
            router: Arc::default(),
            closed: AtomicBool::new(false),
            reader: Mutex::new(None),
        });
        tokio::spawn(async move {
            while let Some(message) = outgoing.recv().await {
                let close = matches!(message, Message::Close(_));
                if write.send(message).await.is_err() || close {
                    break;
                }
            }
            let _ = write.close().await;
        });
        let reader_ws = ws.clone();
        let task = tokio::spawn(async move {
            while let Some(Ok(message)) = read.next().await {
                let text = match message {
                    Message::Text(text) => text.to_string(),
                    Message::Binary(bytes) => String::from_utf8_lossy(&bytes).to_string(),
                    Message::Close(_) => break,
                    _ => continue,
                };
                let Ok(value) = serde_json::from_str::<Value>(&text) else { continue };
                reader_ws.dispatch(value);
            }
            reader_ws.finish();
        });
        *ws.reader.lock().unwrap() = Some(task.abort_handle());
        Ok(ws)
    }

    fn dispatch(self: &Arc<Self>, value: Value) {
        if let Some(id) = value.get("id").and_then(Value::as_i64) {
            let Some(tx) = self.pending.lock().unwrap().remove(&id) else { return };
            let result = match value.get("error") {
                Some(error) => Err(CdpError::Protocol(
                    error
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("protocol error")
                        .to_string(),
                )),
                None => Ok(value.get("result").cloned().unwrap_or(Value::Null)),
            };
            let _ = tx.send(result);
            return;
        }
        let Some(method) = value.get("method").and_then(Value::as_str) else {
            return;
        };
        let params = value.get("params").cloned().unwrap_or(Value::Null);
        let top_session = value.get("sessionId").and_then(Value::as_str);
        match top_session {
            None => {
                if method == "Target.attachedToTarget" {
                    let child_sid = params.get("sessionId").and_then(Value::as_str);
                    let target_type = params.pointer("/targetInfo/type").and_then(Value::as_str);
                    let target_id = params.pointer("/targetInfo/targetId").and_then(Value::as_str);
                    let waiting = params.get("waitingForDebugger").and_then(Value::as_bool).unwrap_or(false);
                    if target_type == Some("page") {
                        if let (Some(tid), Some(sid)) = (target_id, child_sid) {
                            self.router
                                .lock()
                                .unwrap()
                                .auto_attached_pages
                                .insert(TargetId::from(tid), sid.to_string());
                        }
                    } else if waiting && let Some(sid) = child_sid.filter(|s| !s.is_empty()) {
                        let ws = self.clone();
                        let sid = sid.to_string();
                        tokio::spawn(async move {
                            let _ = ws.send("Runtime.runIfWaitingForDebugger", json!({}), Some(&sid)).await;
                        });
                    }
                } else if method == "Target.detachedFromTarget"
                    && let Some(gone) = params.get("sessionId").and_then(Value::as_str)
                {
                    self.router.lock().unwrap().detach_session(gone);
                }
                if let Some(sender) = self.browser_events.lock().unwrap().as_ref() {
                    let _ = sender.send(CdpEvent {
                        method: method.to_string(),
                        params,
                        session_id: None,
                    });
                }
            }
            Some(sid) => {
                let mut router = self.router.lock().unwrap();
                let Some(target_id) = router.session_to_tab.get(sid).cloned() else {
                    return;
                };
                if method == "Target.attachedToTarget"
                    && let Some(child_sid) = params.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty())
                {
                    router.session_to_tab.insert(child_sid.to_string(), target_id.clone());
                }
                if let Some(tab) = router.tabs.get(&target_id) {
                    let rewritten_session = if sid == tab.root_session {
                        None
                    } else {
                        Some(sid.to_string())
                    };
                    let _ = tab.events.send(CdpEvent {
                        method: method.to_string(),
                        params: params.clone(),
                        session_id: rewritten_session,
                    });
                }
                if method == "Target.detachedFromTarget"
                    && let Some(gone) = params.get("sessionId").and_then(Value::as_str)
                {
                    router.detach_session(gone);
                }
            }
        }
    }

    fn finish(&self) {
        self.closed.store(true, Ordering::SeqCst);
        let pending: Vec<_> = self.pending.lock().unwrap().drain().collect();
        for (_, tx) in pending {
            let _ = tx.send(Err(CdpError::Disconnected));
        }
        self.browser_events.lock().unwrap().take();
        let mut router = self.router.lock().unwrap();
        router.tabs.clear();
        router.session_to_tab.clear();
        router.auto_attached_pages.clear();
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    pub fn browser_events(&self) -> broadcast::Receiver<CdpEvent> {
        match self.browser_events.lock().unwrap().as_ref() {
            Some(sender) => sender.subscribe(),
            None => broadcast::channel(1).1,
        }
    }

    pub fn take_auto_attached_session(&self, target: &TargetId) -> Option<String> {
        self.router.lock().unwrap().auto_attached_pages.remove(target)
    }

    pub fn forget_auto_attached_session(&self, target: &TargetId) {
        self.router.lock().unwrap().auto_attached_pages.remove(target);
    }

    pub fn has_tab(&self, target: &TargetId) -> bool {
        !self.is_closed() && self.router.lock().unwrap().tabs.contains_key(target)
    }

    pub fn register_tab(self: &Arc<Self>, target: TargetId, root_session: String) -> Arc<WsCdp> {
        let events = self.router.lock().unwrap().register_tab(target.clone(), root_session.clone());
        Arc::new(WsCdp {
            ws: self.clone(),
            target_id: target,
            root_session,
            events,
        })
    }

    pub fn unregister_tab(&self, target: &TargetId) {
        self.router.lock().unwrap().unregister_tab(target);
    }

    pub async fn send(&self, method: &str, mut params: Value, session: Option<&str>) -> Result<Value, CdpError> {
        let sensitive = matches!(
            method,
            "Input.insertText" | "Input.dispatchKeyEvent" | "Runtime.callFunctionOn"
        );
        if self.is_closed() {
            if sensitive {
                browse_cdp::wire::zeroize_json_value(&mut params);
            }
            return Err(CdpError::Disconnected);
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        let _guard = PendingGuard {
            id,
            pending: &self.pending,
        };
        let mut message = json!({ "id": id, "method": method, "params": params });
        if let Some(session) = session {
            message["sessionId"] = json!(session);
        }
        let text = message.to_string();
        if sensitive {
            browse_cdp::wire::zeroize_json_value(&mut message);
        }
        if self.out.send(Message::Text(text.into())).is_err() {
            return Err(CdpError::Disconnected);
        }
        if self.is_closed() {
            return Err(CdpError::Disconnected);
        }
        rx.await.unwrap_or(Err(CdpError::Disconnected))
    }

    pub fn close(&self) {
        let _ = self.out.send(Message::Close(None));
        if let Some(reader) = self.reader.lock().unwrap().take() {
            reader.abort();
        }
        self.finish();
    }
}

pub struct WsCdp {
    ws: Arc<BrowserWs>,
    target_id: TargetId,
    root_session: String,
    events: broadcast::Sender<CdpEvent>,
}

#[async_trait]
impl Cdp for WsCdp {
    async fn send(&self, method: &str, mut params: Value, session_id: Option<&str>) -> Result<Value, CdpError> {
        let sensitive = matches!(
            method,
            "Input.insertText" | "Input.dispatchKeyEvent" | "Runtime.callFunctionOn"
        );
        if self.ws.is_closed() {
            if sensitive {
                browse_cdp::wire::zeroize_json_value(&mut params);
            }
            return Err(CdpError::Disconnected);
        }
        if !self.ws.has_tab(&self.target_id) {
            if sensitive {
                browse_cdp::wire::zeroize_json_value(&mut params);
            }
            return Err(CdpError::TargetClosed);
        }
        let target_session = session_id.unwrap_or(&self.root_session);
        self.ws.send(method, params, Some(target_session)).await
    }

    fn events(&self) -> broadcast::Receiver<CdpEvent> {
        self.events.subscribe()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    async fn mock_ws_pair() -> (Arc<BrowserWs>, mpsc::UnboundedReceiver<Value>, mpsc::UnboundedSender<Value>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (in_tx, in_rx) = mpsc::unbounded_channel::<Value>();
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let (mut write, mut read) = ws.split();
            let writer = tokio::spawn(async move {
                while let Some(msg) = out_rx.recv().await {
                    if write.send(Message::Text(msg.to_string().into())).await.is_err() {
                        break;
                    }
                }
            });
            while let Some(Ok(Message::Text(text))) = read.next().await {
                if let Ok(val) = serde_json::from_str::<Value>(&text) {
                    let _ = in_tx.send(val);
                }
            }
            writer.abort();
        });
        let url = format!("ws://{addr}/devtools/browser/test");
        let ws = BrowserWs::connect(&url).await.unwrap();
        (ws, in_rx, out_tx)
    }

    #[tokio::test]
    async fn ws_cdp_routes_multiple_tabs_and_child_oopifs_without_leakage() {
        let (ws, mut server_in, server_out) = mock_ws_pair().await;
        let tab_a = ws.register_tab(TargetId::from("target-a"), "sid-a".into());
        let tab_b = ws.register_tab(TargetId::from("target-b"), "sid-b".into());
        let mut rx_a = tab_a.events();
        let mut rx_b = tab_b.events();

        server_out
            .send(json!({
                "sessionId": "sid-a",
                "method": "Target.attachedToTarget",
                "params": {
                    "sessionId": "oopif-a1",
                    "targetInfo": { "targetId": "frame-a1", "type": "iframe", "url": "https://a.example" },
                    "waitingForDebugger": false
                }
            }))
            .unwrap();
        server_out
            .send(json!({
                "sessionId": "sid-b",
                "method": "Target.attachedToTarget",
                "params": {
                    "sessionId": "oopif-b1",
                    "targetInfo": { "targetId": "frame-b1", "type": "iframe", "url": "https://b.example" },
                    "waitingForDebugger": false
                }
            }))
            .unwrap();
        server_out
            .send(json!({
                "sessionId": "oopif-a1",
                "method": "Page.frameNavigated",
                "params": { "frame": { "id": "frame-a1", "url": "https://a.example/sub" } }
            }))
            .unwrap();
        server_out
            .send(json!({
                "sessionId": "oopif-b1",
                "method": "Page.frameNavigated",
                "params": { "frame": { "id": "frame-b1", "url": "https://b.example/sub" } }
            }))
            .unwrap();

        let ev_a1 = tokio::time::timeout(Duration::from_secs(2), rx_a.recv()).await.unwrap().unwrap();
        assert_eq!(ev_a1.method, "Target.attachedToTarget");
        assert_eq!(ev_a1.session_id, None);
        let ev_a2 = tokio::time::timeout(Duration::from_secs(2), rx_a.recv()).await.unwrap().unwrap();
        assert_eq!(ev_a2.method, "Page.frameNavigated");
        assert_eq!(ev_a2.session_id.as_deref(), Some("oopif-a1"));

        let ev_b1 = tokio::time::timeout(Duration::from_secs(2), rx_b.recv()).await.unwrap().unwrap();
        assert_eq!(ev_b1.method, "Target.attachedToTarget");
        assert_eq!(ev_b1.session_id, None);
        let ev_b2 = tokio::time::timeout(Duration::from_secs(2), rx_b.recv()).await.unwrap().unwrap();
        assert_eq!(ev_b2.method, "Page.frameNavigated");
        assert_eq!(ev_b2.session_id.as_deref(), Some("oopif-b1"));

        assert!(rx_a.try_recv().is_err(), "tab A must not receive tab B events");
        assert!(rx_b.try_recv().is_err(), "tab B must not receive tab A events");

        let send_a = tokio::spawn({
            let tab_a = tab_a.clone();
            async move { tab_a.send("Runtime.evaluate", json!({ "expression": "1" }), Some("oopif-a1")).await }
        });
        let req = tokio::time::timeout(Duration::from_secs(2), server_in.recv()).await.unwrap().unwrap();
        assert_eq!(req["sessionId"], "oopif-a1");
        assert_eq!(req["method"], "Runtime.evaluate");
        server_out
            .send(json!({ "id": req["id"], "result": { "result": { "value": 1 } } }))
            .unwrap();
        assert!(send_a.await.unwrap().is_ok());

        server_out
            .send(json!({
                "method": "Target.detachedFromTarget",
                "params": { "sessionId": "sid-a" }
            }))
            .unwrap();
        let ev_a3 = tokio::time::timeout(Duration::from_secs(2), rx_a.recv()).await.unwrap().unwrap();
        assert_eq!(ev_a3.method, "Inspector.detached");
        assert!(matches!(
            tab_a.send("Page.enable", json!({}), None).await,
            Err(CdpError::TargetClosed)
        ));
        assert!(ws.has_tab(&TargetId::from("target-b")));
        ws.close();
    }
}
