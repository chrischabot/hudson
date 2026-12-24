use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use browse_core::{
    Arg, BodyKind, Browser, BrowserDriver, BrowserEvent, CallOptions, CaptureDriver, ConsoleEvent,
    DocumentId, DragOutcome, DriverError, DriverInfo, DriverResult, Eval, Evaluated, Frame, FrameId, Image,
    KeyEvent, LoadState, Modifiers, NavigationId, NetworkEvent, NetworkOptions, PageEvent, PointerEvent,
    PointerStep, Realm, Receiver, RemoteRef, RequestId, Screencast, ScreencastFrame, ScreencastOptions, Screenshot,
    Subscription, TabDriver, TabOptions, TargetId, Tool, ToolContext, ToolOutput, ToolSpec, Viewport, World,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::{broadcast, mpsc};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

use super::{eventually, http};
use crate::paths::Paths;
use crate::serve::{RelayHandle, ServeOptions, start};

struct StreamHarness {
    handle: RelayHandle,
    paths: Paths,
}

impl Drop for StreamHarness {
    fn drop(&mut self) {
        self.handle.stop();
        let _ = std::fs::remove_dir_all(&self.paths.data);
    }
}

async fn stream_harness() -> StreamHarness {
    let paths = Paths::rooted(std::env::temp_dir().join(format!("browse-stream-test-{}", crate::util::random_hex(6))));
    let options = ServeOptions {
        port: Some(0),
        paths: paths.clone(),
        version: "0.0.0-test".into(),
        ..ServeOptions::default()
    };
    let tools = vec![Arc::new(MockClickTool) as Arc<dyn Tool>];
    let handle = start(options, tools).await.unwrap();
    StreamHarness { handle, paths }
}

struct MockClickTool;

#[async_trait]
impl Tool for MockClickTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: "click".into(),
            description: "test click".into(),
            input_schema: json!({ "type": "object", "properties": { "tab": { "type": "integer" } } }),
            output_schema: None,
        }
    }

    async fn call(&self, ctx: ToolContext, args: Value) -> anyhow::Result<ToolOutput> {
        let tab = args["tab"].as_i64().unwrap();
        let driver = ctx.browser.tab_driver(tab).await?;
        driver
            .pointer(PointerEvent::Down {
                x: 5.0,
                y: 5.0,
                button: browse_core::MouseButton::Left,
                click_count: 1,
                modifiers: Modifiers::NONE,
            })
            .await?;
        Ok(ToolOutput::text("clicked"))
    }
}

struct StreamFakeTab {
    target: String,
    url: Mutex<String>,
    events: broadcast::Sender<PageEvent>,
    frame_tx: Mutex<Option<mpsc::UnboundedSender<ScreencastFrame>>>,
    starts: Arc<AtomicUsize>,
    stops: Arc<AtomicUsize>,
    last_opts: Mutex<Option<ScreencastOptions>>,
    pointers: Mutex<Vec<String>>,
    keys: Mutex<Vec<(bool, String)>>,
    texts: Mutex<Vec<String>>,
    navigations: Mutex<Vec<String>>,
    closed: AtomicBool,
}

impl StreamFakeTab {
    fn new(target: String) -> Arc<Self> {
        Arc::new(Self {
            target,
            url: Mutex::new("https://example.com/start".into()),
            events: broadcast::channel(256).0,
            frame_tx: Mutex::new(None),
            starts: Arc::new(AtomicUsize::new(0)),
            stops: Arc::new(AtomicUsize::new(0)),
            last_opts: Mutex::new(None),
            pointers: Mutex::new(Vec::new()),
            keys: Mutex::new(Vec::new()),
            texts: Mutex::new(Vec::new()),
            navigations: Mutex::new(Vec::new()),
            closed: AtomicBool::new(false),
        })
    }

    fn push_frame(&self, bytes: Vec<u8>) {
        if let Some(tx) = self.frame_tx.lock().unwrap().as_ref() {
            let _ = tx.send(ScreencastFrame {
                jpeg: Arc::new(bytes),
                device_width: Some(800.0),
                device_height: Some(600.0),
                at: Instant::now(),
                fallback: false,
            });
        }
    }
}

#[async_trait]
impl CaptureDriver for StreamFakeTab {
    async fn console(&self) -> DriverResult<Subscription<ConsoleEvent>> {
        Err(DriverError::Unsupported("console"))
    }
    async fn network(&self, _opts: NetworkOptions) -> DriverResult<Subscription<NetworkEvent>> {
        Err(DriverError::Unsupported("network"))
    }
    async fn body(&self, _request: &RequestId, _kind: BodyKind) -> DriverResult<Option<Vec<u8>>> {
        Ok(None)
    }
    fn screencast(&self) -> Option<&dyn Screencast> {
        Some(self)
    }
}

#[async_trait]
impl Screencast for StreamFakeTab {
    async fn start(&self, options: ScreencastOptions) -> DriverResult<Subscription<ScreencastFrame>> {
        self.starts.fetch_add(1, Ordering::SeqCst);
        *self.last_opts.lock().unwrap() = Some(options);
        let (tx, rx) = mpsc::unbounded_channel();
        *self.frame_tx.lock().unwrap() = Some(tx);
        let stops = self.stops.clone();
        let cleanup = Box::new(move || {
            Box::pin(async move {
                stops.fetch_add(1, Ordering::SeqCst);
            }) as std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>
        });
        Ok(Subscription::new(rx, None, Some(cleanup)))
    }
}

#[async_trait]
impl TabDriver for StreamFakeTab {
    fn events(&self) -> broadcast::Receiver<PageEvent> {
        self.events.subscribe()
    }
    async fn frames(&self) -> DriverResult<Vec<Frame>> {
        Ok(vec![Frame {
            id: FrameId::from(self.target.as_str()),
            parent: None,
            url: self.url.lock().unwrap().clone(),
            name: String::new(),
            document: DocumentId(1),
        }])
    }
    async fn navigate(&self, url: &str, _referrer: Option<&str>) -> DriverResult<Option<NavigationId>> {
        *self.url.lock().unwrap() = url.to_string();
        self.navigations.lock().unwrap().push(url.to_string());
        let frame = FrameId::from(self.target.as_str());
        let _ = self.events.send(PageEvent::Committed {
            frame: frame.clone(),
            document: DocumentId(2),
            navigation: None,
            url: url.into(),
            name: String::new(),
        });
        let _ = self.events.send(PageEvent::Loaded {
            frame,
            document: DocumentId(2),
            state: LoadState::Load,
        });
        Ok(Some(NavigationId::from("nav")))
    }
    async fn reload(&self, _bypass_cache: bool) -> DriverResult<()> {
        Ok(())
    }
    async fn traverse_history(&self, _delta: i32) -> DriverResult<bool> {
        Ok(true)
    }
    async fn evaluate(&self, _realm: &Realm, expression: &str, _opts: CallOptions) -> Eval {
        if expression.contains("browse-handoff:wait") {
            tokio::time::sleep(Duration::from_millis(50)).await;
            return Ok(Ok(Evaluated::Json(json!("pending"))));
        }
        if expression.contains("document.title") {
            return Ok(Ok(Evaluated::Json(json!([
                self.url.lock().unwrap().clone(),
                "Stream Test Page"
            ]))));
        }
        Ok(Ok(Evaluated::Json(json!(true))))
    }
    async fn call(&self, _on: &Receiver, _function: &str, _args: &[Arg], _opts: CallOptions) -> Eval {
        Err(DriverError::Unsupported("call"))
    }
    async fn release(&self, _refs: Vec<RemoteRef>) {}
    async fn adopt(&self, _node: &RemoteRef, _world: World) -> DriverResult<RemoteRef> {
        Err(DriverError::Unsupported("adopt"))
    }
    async fn frame_element(&self, _frame: &FrameId) -> DriverResult<RemoteRef> {
        Err(DriverError::Unsupported("frame_element"))
    }
    async fn content_frame(&self, _node: &RemoteRef) -> DriverResult<Option<FrameId>> {
        Ok(None)
    }
    fn prepare_file_chooser_interception(&self) -> browse_core::FileChooserArm {
        browse_core::FileChooserArm(0)
    }
    async fn arm_file_chooser_interception(&self, _arm: browse_core::FileChooserArm) -> DriverResult<()> {
        Err(DriverError::Unsupported("file chooser"))
    }
    async fn disarm_file_chooser_interception(&self, _arm: browse_core::FileChooserArm) {}
    async fn take_file_chooser(&self, _timeout: Duration) -> DriverResult<Option<browse_core::FileChooser>> {
        Err(DriverError::Unsupported("file chooser"))
    }
    async fn set_files(&self, _input: &RemoteRef, _paths: &[PathBuf]) -> DriverResult<()> {
        Ok(())
    }
    async fn pointer(&self, event: PointerEvent) -> DriverResult<()> {
        let label = match event {
            PointerEvent::Move { x, y, .. } => format!("move:{x},{y}"),
            PointerEvent::Down { x, y, .. } => format!("down:{x},{y}"),
            PointerEvent::Up { x, y, .. } => format!("up:{x},{y}"),
            PointerEvent::Wheel { delta_x, delta_y, .. } => format!("wheel:{delta_x},{delta_y}"),
        };
        self.pointers.lock().unwrap().push(label);
        Ok(())
    }
    async fn key(&self, event: KeyEvent) -> DriverResult<()> {
        self.keys.lock().unwrap().push((event.down, event.key));
        Ok(())
    }
    async fn insert_text(&self, text: &str) -> DriverResult<()> {
        self.texts.lock().unwrap().push(text.to_string());
        Ok(())
    }
    async fn drag(&self, _from: (f64, f64), _to: (f64, f64), _steps: &[PointerStep], _modifiers: Modifiers) -> DriverResult<DragOutcome> {
        Ok(DragOutcome::Dropped)
    }
    async fn answer_dialog(&self, _accept: bool, _text: Option<&str>) -> DriverResult<()> {
        Ok(())
    }
    async fn viewport(&self) -> DriverResult<Viewport> {
        Err(DriverError::Unsupported("viewport"))
    }
    async fn screenshot(&self, _shot: Screenshot) -> DriverResult<Image> {
        Err(DriverError::Unsupported("screenshot"))
    }
    fn capture(&self) -> &dyn CaptureDriver {
        self
    }
}

struct StreamFakeBrowser {
    info: DriverInfo,
    events: broadcast::Sender<BrowserEvent>,
    tabs: Mutex<std::collections::HashMap<String, Arc<StreamFakeTab>>>,
    next: AtomicU64,
}

impl StreamFakeBrowser {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            info: DriverInfo {
                id: "cdp+ws".into(),
                name: "Chrome".into(),
                protocol: "cdp".into(),
                transport: "ws".into(),
                browser: "Chrome 158.0".into(),
            },
            events: broadcast::channel(64).0,
            tabs: Mutex::default(),
            next: AtomicU64::new(1),
        })
    }

    fn tab(&self, target: &str) -> Arc<StreamFakeTab> {
        self.tabs.lock().unwrap()[target].clone()
    }
}

#[async_trait]
impl BrowserDriver for StreamFakeBrowser {
    fn info(&self) -> &DriverInfo {
        &self.info
    }
    fn events(&self) -> broadcast::Receiver<BrowserEvent> {
        self.events.subscribe()
    }
    async fn open(&self, _url: Option<&str>, _opts: &TabOptions) -> DriverResult<TargetId> {
        let target = format!("t-{}", self.next.fetch_add(1, Ordering::SeqCst));
        self.tabs
            .lock()
            .unwrap()
            .insert(target.clone(), StreamFakeTab::new(target.clone()));
        Ok(TargetId::from(target))
    }
    async fn close(&self, target: &TargetId) -> DriverResult<()> {
        if let Some(t) = self.tabs.lock().unwrap().remove(target.as_str()) {
            t.closed.store(true, Ordering::SeqCst);
        }
        Ok(())
    }
    async fn attach(&self, target: &TargetId) -> DriverResult<Arc<dyn TabDriver>> {
        self.tabs
            .lock()
            .unwrap()
            .get(target.as_str())
            .cloned()
            .map(|t| t as Arc<dyn TabDriver>)
            .ok_or(DriverError::Stale)
    }
}

async fn setup_stream_tab(h: &StreamHarness) -> (i64, Arc<StreamFakeTab>) {
    let fake = StreamFakeBrowser::new();
    h.handle
        .relay
        .register_driver_with_options(
            fake.clone(),
            "driver:cdp:stream-test".into(),
            "Chrome".into(),
            Some("158.0".into()),
            None,
            true,
            crate::guardrails::ProfilePolicy::Permissive,
            Some(false),
            false,
        )
        .await
        .unwrap();
    let info = h
        .handle
        .browser()
        .open_tab(Some("https://example.com/start"), &TabOptions::default())
        .await
        .unwrap();
    let target = h.handle.relay.st().tabs[&info.tab].target_id.clone();
    (info.tab, fake.tab(&target))
}

async fn connect_stream_ws(
    port: u16,
    tab: i64,
    token: &str,
    query: &str,
) -> tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>> {
    let url = format!("ws://127.0.0.1:{port}/tabs/{tab}/stream{query}");
    let mut req = url.into_client_request().unwrap();
    req.headers_mut()
        .insert("Authorization", format!("Bearer {token}").parse().unwrap());
    let (ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
    ws
}

fn decode_binary_packet(bytes: &[u8]) -> (Value, &[u8]) {
    let len = u32::from_be_bytes(bytes[0..4].try_into().unwrap()) as usize;
    let header: Value = serde_json::from_slice(&bytes[4..4 + len]).unwrap();
    (header, &bytes[4 + len..])
}

#[tokio::test]
async fn stream_auth_origin_and_unknown_tab() {
    let h = stream_harness().await;
    let (tab, _) = setup_stream_tab(&h).await;
    let port = h.handle.port();
    let token = h.handle.token().to_string();

    // Unauthenticated -> 401
    let (status, _) = http(port, "GET", &format!("/tabs/{tab}/stream"), None, None).await;
    assert_eq!(status, 401);

    // Sec-Fetch-Site: cross-site -> 403
    let url = format!("ws://127.0.0.1:{port}/tabs/{tab}/stream");
    let mut cross = url.clone().into_client_request().unwrap();
    cross
        .headers_mut()
        .insert("Authorization", format!("Bearer {token}").parse().unwrap());
    cross
        .headers_mut()
        .insert("Sec-Fetch-Site", "cross-site".parse().unwrap());
    assert!(tokio_tungstenite::connect_async(cross).await.is_err());

    // Origin header -> 403
    let mut with_origin = url.into_client_request().unwrap();
    with_origin
        .headers_mut()
        .insert("Authorization", format!("Bearer {token}").parse().unwrap());
    with_origin
        .headers_mut()
        .insert("Origin", "https://evil.com".parse().unwrap());
    assert!(tokio_tungstenite::connect_async(with_origin).await.is_err());

    // Unknown tab -> 404
    let (status, _) = http(port, "GET", "/tabs/999999/stream", Some(&token), None).await;
    assert_eq!(status, 404);
}

#[tokio::test]
async fn stream_zero_idle_frames_and_stop_on_disconnect() {
    let h = stream_harness().await;
    let (tab, fake_tab) = setup_stream_tab(&h).await;
    let port = h.handle.port();
    let token = h.handle.token().to_string();

    assert_eq!(fake_tab.starts.load(Ordering::SeqCst), 0);
    let mut ws = connect_stream_ws(port, tab, &token, "?maxFps=12&quality=70&maxWidth=1280").await;

    let first = tokio::time::timeout(Duration::from_secs(2), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let Message::Text(state_text) = first else {
        panic!("expected initial state text message");
    };
    let state: Value = serde_json::from_str(&state_text).unwrap();
    assert_eq!(state["type"], "state");
    assert_eq!(state["controlState"], "agent");
    assert_eq!(fake_tab.starts.load(Ordering::SeqCst), 1);
    let opts = fake_tab.last_opts.lock().unwrap().unwrap();
    assert_eq!(opts.frame_rate, 12);
    assert_eq!(opts.quality, 70);
    assert_eq!(opts.max_width, Some(1280));

    ws.send(Message::Text(
        json!({
            "type": "config",
            "maxFps": 4294967296u64,
            "quality": 4294967296u64,
            "maxWidth": 4294967296u64
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let ft = fake_tab.clone();
    eventually("oversized config options to clamp to upper bounds", || {
        ft.last_opts
            .lock()
            .unwrap()
            .is_some_and(|o| o.frame_rate == 30 && o.quality == 100 && o.max_width == Some(3840))
    })
    .await;

    ws.close(None).await.unwrap();
    drop(ws);
    let stops = fake_tab.stops.clone();
    eventually("screencast to stop on disconnect", || stops.load(Ordering::SeqCst) == 2).await;
}

#[tokio::test]
async fn stream_ack_pacing_and_size_1_drop_under_backpressure() {
    let h = stream_harness().await;
    let (tab, fake_tab) = setup_stream_tab(&h).await;
    let port = h.handle.port();
    let token = h.handle.token().to_string();

    let mut ws = connect_stream_ws(port, tab, &token, "?maxFps=30").await;
    let _initial = ws.next().await.unwrap().unwrap();

    fake_tab.push_frame(vec![0xFF, 0xD8, 0x01]);
    let msg1 = tokio::time::timeout(Duration::from_secs(2), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let Message::Binary(bin1) = msg1 else {
        panic!("expected binary frame");
    };
    let (hdr1, jpg1) = decode_binary_packet(&bin1);
    assert_eq!(hdr1["seq"], 1);
    assert_eq!(hdr1["tab"], tab);
    assert_eq!(hdr1["width"], 800);
    assert_eq!(hdr1["height"], 600);
    assert_eq!(hdr1["controlState"], "agent");
    assert_eq!(jpg1, &[0xFF, 0xD8, 0x01]);

    // Push 5 frames before acking seq 1 -> must NOT deliver any while unacked
    for b in 2u8..=6u8 {
        fake_tab.push_frame(vec![0xFF, 0xD8, b]);
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(120), ws.next())
            .await
            .is_err(),
        "unacked stream must hold back further frames"
    );

    // Ack seq 1 -> only latest frame (#6) arrives as seq 2
    ws.send(Message::Text(json!({ "type": "ack", "seq": 1 }).to_string().into()))
        .await
        .unwrap();
    let msg2 = tokio::time::timeout(Duration::from_secs(2), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let Message::Binary(bin2) = msg2 else {
        panic!("expected binary frame 2");
    };
    let (hdr2, jpg2) = decode_binary_packet(&bin2);
    assert_eq!(hdr2["seq"], 2);
    assert_eq!(jpg2, &[0xFF, 0xD8, 0x06]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn takeover_pauses_agent_calls_and_handback_resumes_and_continues_handoff() {
    let h = stream_harness().await;
    let (tab, fake_tab) = setup_stream_tab(&h).await;
    let port = h.handle.port();
    let token = h.handle.token().to_string();

    let mut ws = connect_stream_ws(port, tab, &token, "").await;
    let _initial = ws.next().await.unwrap().unwrap();

    // Start handoff -> controlState becomes "handoff"
    let relay_handoff = h.handle.relay.clone();
    let handoff = tokio::spawn(async move {
        relay_handoff
            .run_handoff(tab, "Solve captcha", Duration::from_secs(10))
            .await
    });
    let st_handoff = tokio::time::timeout(Duration::from_secs(2), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let Message::Text(st_text) = st_handoff else { panic!("expected state") };
    let st_json: Value = serde_json::from_str(&st_text).unwrap();
    assert_eq!(st_json["controlState"], "handoff");

    // Takeover -> controlState becomes "owner"
    ws.send(Message::Text(json!({ "type": "takeover" }).to_string().into()))
        .await
        .unwrap();
    let st_owner = tokio::time::timeout(Duration::from_secs(2), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let Message::Text(owner_text) = st_owner else { panic!("expected state") };
    assert_eq!(
        serde_json::from_str::<Value>(&owner_text).unwrap()["controlState"],
        "owner"
    );

    // Direct TabDriver call is blocked with owner_in_control
    let driver = h.handle.browser().tab_driver(tab).await.unwrap();
    let blocked = driver
        .pointer(PointerEvent::Move {
            x: 1.0,
            y: 1.0,
            modifiers: Modifiers::NONE,
        })
        .await
        .unwrap_err()
        .to_string();
    assert!(blocked.contains("owner_in_control"), "{blocked}");

    // Concurrent POST /tools/call pauses until handback
    let call_token = token.clone();
    let tool_call = tokio::spawn(async move {
        http(
            port,
            "POST",
            "/tools/call",
            Some(&call_token),
            Some(json!({ "name": "click", "arguments": { "tab": tab } })),
        )
        .await
    });
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert!(
        fake_tab.pointers.lock().unwrap().is_empty(),
        "tool call must pause while owner is in control"
    );

    // Handback resolves handoff as continued, restores agent, and unblocks paused tool call
    ws.send(Message::Text(json!({ "type": "handback" }).to_string().into()))
        .await
        .unwrap();
    let st_agent = tokio::time::timeout(Duration::from_secs(2), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let Message::Text(agent_text) = st_agent else { panic!("expected state") };
    assert_eq!(
        serde_json::from_str::<Value>(&agent_text).unwrap()["controlState"],
        "agent"
    );

    let handoff_res = tokio::time::timeout(Duration::from_secs(3), handoff)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(handoff_res.outcome, "continued");

    let (status, body) = tokio::time::timeout(Duration::from_secs(3), tool_call)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(status, 200, "{body}");
    assert_eq!(fake_tab.pointers.lock().unwrap().len(), 1);

    // Zero wait returns owner_in_control error immediately on concurrent tool call
    h.handle.relay.owner_control_wait_ms.store(0, Ordering::SeqCst);
    ws.send(Message::Text(json!({ "type": "takeover" }).to_string().into()))
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        while let Some(Ok(message)) = ws.next().await {
            if let Message::Text(text) = message
                && serde_json::from_str::<Value>(&text).unwrap()["controlState"] == "owner"
            {
                return;
            }
        }
        panic!("the stream closed before the owner took control");
    })
    .await
    .unwrap();
    let (status, body) = http(
        port,
        "POST",
        "/tools/call",
        Some(&token),
        Some(json!({ "name": "click", "arguments": { "tab": tab } })),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["isError"], true);
    assert!(body["content"][0]["text"].as_str().unwrap().contains("owner_in_control"), "{body}");
}

#[tokio::test]
async fn stream_input_dispatch_and_zero_secret_logging() {
    let h = stream_harness().await;
    let (tab, fake_tab) = setup_stream_tab(&h).await;
    let port = h.handle.port();
    let token = h.handle.token().to_string();

    let mut ws = connect_stream_ws(port, tab, &token, "").await;
    let _initial = ws.next().await.unwrap().unwrap();

    // Input rejected while controlState == "agent"
    ws.send(Message::Text(
        json!({ "type": "text", "text": "secret-otp-4291" }).to_string().into(),
    ))
    .await
    .unwrap();
    let err = tokio::time::timeout(Duration::from_secs(2), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let Message::Text(err_text) = err else { panic!("expected error") };
    assert_eq!(serde_json::from_str::<Value>(&err_text).unwrap()["code"], "not_in_control");
    assert!(fake_tab.texts.lock().unwrap().is_empty());

    let mut log_rx = crate::log::subscribe_test_logs();

    // Takeover then dispatch mouse, wheel, key, text, navigate
    ws.send(Message::Text(json!({ "type": "takeover" }).to_string().into()))
        .await
        .unwrap();
    let _ = ws.next().await.unwrap().unwrap();

    for payload in [
        json!({ "type": "mouse", "action": "move", "x": 10.0, "y": 20.0 }),
        json!({ "type": "mouse", "action": "down", "x": 10.0, "y": 20.0, "button": "left" }),
        json!({ "type": "mouse", "action": "up", "x": 10.0, "y": 20.0, "button": "left" }),
        json!({ "type": "wheel", "x": 10.0, "y": 20.0, "deltaX": 0.0, "deltaY": 120.0 }),
        json!({ "type": "key", "action": "press", "key": "Enter" }),
        json!({ "type": "text", "text": "secret-otp-4291" }),
        json!({ "type": "navigate", "action": "goto", "url": "https://example.org/next" }),
    ] {
        ws.send(Message::Text(payload.to_string().into())).await.unwrap();
    }

    let ft = fake_tab.clone();
    for _ in 0..40 {
        if ft.pointers.lock().unwrap().len() == 4
            && ft.keys.lock().unwrap().len() == 2
            && ft.texts.lock().unwrap().as_slice() == ["secret-otp-4291"]
            && ft.navigations.lock().unwrap().as_slice() == ["https://example.com/start", "https://example.org/next"]
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(ft.pointers.lock().unwrap().len(), 4, "pointers: {:?}", *ft.pointers.lock().unwrap());
    assert_eq!(ft.keys.lock().unwrap().len(), 2, "keys: {:?}", *ft.keys.lock().unwrap());
    assert_eq!(ft.texts.lock().unwrap().as_slice(), ["secret-otp-4291"]);
    assert_eq!(ft.navigations.lock().unwrap().as_slice(), ["https://example.com/start", "https://example.org/next"]);

    let mut logs = Vec::new();
    while let Ok(line) = log_rx.try_recv() {
        logs.push(line);
    }
    let log_text = logs.join("\n");
    assert!(log_text.contains(&format!("stream.takeover tabId={tab}")), "{log_text}");
    assert!(
        !log_text.contains("secret-otp-4291"),
        "typed secret must NEVER appear in relay logs: {log_text}"
    );
    assert!(
        !log_text.contains("Enter"),
        "key payload must NEVER appear in relay logs: {log_text}"
    );
}
