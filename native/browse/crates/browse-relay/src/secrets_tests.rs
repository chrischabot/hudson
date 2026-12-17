use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use browse_cdp_direct::{CdpBrowserDriver, ChromiumLaunch, LaunchMode, find_chromium};
use browse_core::{
    Arg, BodyKind, Browser, BrowserDriver, BrowserEvent, CallOptions, CaptureDriver,
    ConsoleEvent, DocumentId, DragOutcome, DriverError, DriverInfo, DriverResult, Eval, Evaluated,
    Frame, FrameId, Image, KeyEvent, Modifiers, NavigationId, NetworkEvent,
    NetworkOptions, PageEvent, PointerEvent, PointerStep, Realm, Receiver, RemoteRef, RequestId,
    Returns, Screenshot, Subscription, TabDriver, TabOptions, TargetId, Viewport, World,
};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::broadcast;

use super::{harness, http};
use crate::guardrails::ProfilePolicy;

struct MockCapture;

#[async_trait]
impl CaptureDriver for MockCapture {
    async fn console(&self) -> DriverResult<Subscription<ConsoleEvent>> {
        Err(DriverError::Unsupported("console"))
    }
    async fn network(&self, _opts: NetworkOptions) -> DriverResult<Subscription<NetworkEvent>> {
        Err(DriverError::Unsupported("network"))
    }
    async fn body(&self, _request: &RequestId, _kind: BodyKind) -> DriverResult<Option<Vec<u8>>> {
        Ok(None)
    }
}

struct MockSecretTab {
    frame_id: FrameId,
    origin_eval_result: Mutex<Value>,
    focus_calls: AtomicUsize,
    insert_calls: AtomicUsize,
    key_calls: AtomicUsize,
    events: broadcast::Sender<PageEvent>,
    capture: MockCapture,
}

impl MockSecretTab {
    fn new(origin: &str, href: &str) -> Arc<Self> {
        Arc::new(Self {
            frame_id: FrameId::from("main"),
            origin_eval_result: Mutex::new(json!([origin, href])),
            focus_calls: AtomicUsize::new(0),
            insert_calls: AtomicUsize::new(0),
            key_calls: AtomicUsize::new(0),
            events: broadcast::channel(32).0,
            capture: MockCapture,
        })
    }

    fn total_write_calls(&self) -> usize {
        self.focus_calls.load(Ordering::SeqCst)
            + self.insert_calls.load(Ordering::SeqCst)
            + self.key_calls.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl TabDriver for MockSecretTab {
    fn events(&self) -> broadcast::Receiver<PageEvent> {
        self.events.subscribe()
    }
    async fn frames(&self) -> DriverResult<Vec<Frame>> {
        let href = self.origin_eval_result.lock().unwrap()[1]
            .as_str()
            .unwrap_or("about:blank")
            .to_string();
        Ok(vec![Frame {
            id: self.frame_id.clone(),
            parent: None,
            url: href,
            name: String::new(),
            document: DocumentId(1),
        }])
    }
    async fn navigate(&self, _url: &str, _referrer: Option<&str>) -> DriverResult<Option<NavigationId>> {
        Ok(None)
    }
    async fn reload(&self, _bypass_cache: bool) -> DriverResult<()> {
        Ok(())
    }
    async fn traverse_history(&self, _delta: i32) -> DriverResult<bool> {
        Ok(false)
    }
    async fn evaluate(&self, _realm: &Realm, expression: &str, _opts: CallOptions) -> Eval {
        if expression.contains("location.origin") {
            let v = self.origin_eval_result.lock().unwrap().clone();
            return Ok(Ok(Evaluated::Json(v)));
        }
        Ok(Ok(Evaluated::Json(Value::Null)))
    }
    async fn call(&self, _on: &Receiver, _function: &str, _args: &[Arg], _opts: CallOptions) -> Eval {
        Ok(Ok(Evaluated::Json(Value::Null)))
    }
    async fn release(&self, _refs: Vec<RemoteRef>) {}
    async fn adopt(&self, node: &RemoteRef, _world: World) -> DriverResult<RemoteRef> {
        Ok(node.clone())
    }
    async fn frame_element(&self, _frame: &FrameId) -> DriverResult<RemoteRef> {
        Err(DriverError::Unsupported("frame_element"))
    }
    async fn content_frame(&self, _node: &RemoteRef) -> DriverResult<Option<FrameId>> {
        Ok(None)
    }
    async fn set_files(&self, _input: &RemoteRef, _paths: &[PathBuf]) -> DriverResult<()> {
        Ok(())
    }
    fn prepare_file_chooser_interception(&self) -> browse_core::FileChooserArm {
        browse_core::FileChooserArm(1)
    }
    async fn arm_file_chooser_interception(&self, _arm: browse_core::FileChooserArm) -> DriverResult<()> {
        Ok(())
    }
    async fn disarm_file_chooser_interception(&self, _arm: browse_core::FileChooserArm) {}
    async fn take_file_chooser(&self, _timeout: Duration) -> DriverResult<Option<browse_core::FileChooser>> {
        Ok(None)
    }
    async fn pointer(&self, _event: PointerEvent) -> DriverResult<()> {
        Ok(())
    }
    async fn key(&self, _event: KeyEvent) -> DriverResult<()> {
        self.key_calls.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    async fn insert_text(&self, _text: &str) -> DriverResult<()> {
        self.insert_calls.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    async fn focus(&self, _node: &RemoteRef) -> DriverResult<()> {
        self.focus_calls.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    async fn drag(&self, _from: (f64, f64), _to: (f64, f64), _steps: &[PointerStep], _modifiers: Modifiers) -> DriverResult<DragOutcome> {
        Ok(DragOutcome::Dropped)
    }
    async fn answer_dialog(&self, _accept: bool, _text: Option<&str>) -> DriverResult<()> {
        Ok(())
    }
    async fn viewport(&self) -> DriverResult<Viewport> {
        Ok(Viewport {
            page_x: 0.0,
            page_y: 0.0,
            width: 800.0,
            height: 600.0,
            layout_width: None,
            layout_height: None,
            content_width: 800.0,
            content_height: 600.0,
            device_pixel_ratio: 1.0,
            page_zoom: 1.0,
        })
    }
    async fn screenshot(&self, _shot: Screenshot) -> DriverResult<Image> {
        Err(DriverError::Unsupported("screenshot"))
    }
    fn capture(&self) -> &dyn CaptureDriver {
        &self.capture
    }
}

struct MockSecretBrowser {
    info: DriverInfo,
    tab: Arc<MockSecretTab>,
    events: broadcast::Sender<BrowserEvent>,
}

impl MockSecretBrowser {
    fn new(tab: Arc<MockSecretTab>) -> Arc<Self> {
        Arc::new(Self {
            info: DriverInfo {
                id: "mock".into(),
                name: "Mock".into(),
                protocol: "cdp".into(),
                transport: "ws".into(),
                browser: "mock".into(),
            },
            tab,
            events: broadcast::channel(8).0,
        })
    }
}

#[async_trait]
impl BrowserDriver for MockSecretBrowser {
    fn info(&self) -> &DriverInfo {
        &self.info
    }
    fn events(&self) -> broadcast::Receiver<BrowserEvent> {
        self.events.subscribe()
    }
    async fn open(&self, _url: Option<&str>, _options: &TabOptions) -> DriverResult<TargetId> {
        Ok(TargetId::from("t1"))
    }
    async fn close(&self, _target: &TargetId) -> DriverResult<()> {
        Ok(())
    }
    async fn attach(&self, _target: &TargetId) -> DriverResult<Arc<dyn TabDriver>> {
        Ok(self.tab.clone())
    }
    async fn shutdown(&self) {}
    async fn quit(&self) -> DriverResult<()> {
        Ok(())
    }
}

struct TestServer {
    port: u16,
    routes: Arc<Mutex<HashMap<String, (&'static str, String)>>>,
}

impl TestServer {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let routes: Arc<Mutex<HashMap<String, (&'static str, String)>>> = Arc::default();
        let served = routes.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else { break };
                let routes = served.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req
                        .split_whitespace()
                        .nth(1)
                        .unwrap_or("/")
                        .split('?')
                        .next()
                        .unwrap_or("/")
                        .to_string();
                    let found = routes.lock().unwrap().get(&path).cloned();
                    let response = match found {
                        Some((ctype, body)) => format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        ),
                        None => "HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\nConnection: close\r\n\r\nnot found".to_string(),
                    };
                    let _ = stream.write_all(response.as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        Self { port, routes }
    }

    fn set(&self, path: &str, content_type: &'static str, body: impl Into<String>) {
        self.routes
            .lock()
            .unwrap()
            .insert(path.to_string(), (content_type, body.into()));
    }
}

async fn raw_http(
    port: u16,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: &str,
) -> (u16, Value) {
    use tokio::io::{AsyncBufReadExt, BufReader};
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    let mut req = format!("{method} {path} HTTP/1.1\r\nConnection: close\r\n");
    let mut has_host = false;
    for (k, v) in headers {
        if k.eq_ignore_ascii_case("host") {
            has_host = true;
        }
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    if !has_host {
        req.push_str(&format!("Host: 127.0.0.1:{port}\r\n"));
    }
    req.push_str(&format!(
        "Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    ));
    stream.write_all(req.as_bytes()).await.unwrap();
    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    reader.read_line(&mut status_line).await.unwrap();
    let status: u16 = status_line.split_whitespace().nth(1).unwrap().parse().unwrap();
    let mut len: Option<usize> = None;
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader.read_line(&mut line).await.unwrap();
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':')
            && k.eq_ignore_ascii_case("content-length")
        {
            len = v.trim().parse().ok();
        }
    }
    let mut buf = Vec::new();
    if let Some(len) = len {
        buf.resize(len, 0);
        reader.read_exact(&mut buf).await.unwrap();
    } else {
        reader.read_to_end(&mut buf).await.unwrap();
    }
    let json = serde_json::from_slice(&buf).unwrap_or_else(|_| json!({ "raw": String::from_utf8_lossy(&buf) }));
    (status, json)
}

#[tokio::test]
async fn fill_secret_enforces_auth_headers_validation_and_tab_guards() {
    let h = harness().await;
    let port = h.handle.port();
    let token = h.handle.token().to_string();

    // Excluded from /tools and /tools/call
    let (tools_status, tools_body) = http(port, "GET", "/tools", Some(&token), None).await;
    assert_eq!(tools_status, 200);
    assert!(!tools_body.to_string().contains("fill-secret"));
    let (call_status, _) = http(
        port,
        "POST",
        "/tools/call",
        Some(&token),
        Some(json!({ "name": "fill-secret", "arguments": {} })),
    )
    .await;
    assert_eq!(call_status, 404);

    // Unauthenticated -> 401
    let (unauth, _) = http(port, "POST", "/internal/fill-secret", None, Some(json!({}))).await;
    assert_eq!(unauth, 401);

    // Bad Sec-Fetch-Site & bad Host -> 403
    let (cross, _) = raw_http(
        port,
        "POST",
        "/internal/fill-secret",
        &[
            ("Authorization", &format!("Bearer {token}")),
            ("Sec-Fetch-Site", "cross-site"),
        ],
        "{}",
    )
    .await;
    assert_eq!(cross, 403);
    let (bad_host, _) = raw_http(
        port,
        "POST",
        "/internal/fill-secret",
        &[
            ("Host", "evil.example:80"),
            ("Authorization", &format!("Bearer {token}")),
        ],
        "{}",
    )
    .await;
    assert_eq!(bad_host, 403);

    // Validation errors -> 400
    for bad in [
        json!({ "tab": 1, "expectedOrigin": "https://shop.test/checkout", "kind": "login", "fields": [{ "role": "password", "value": "pw" }] }),
        json!({ "tab": 1, "expectedOrigin": "https://shop.test", "kind": "unknown", "fields": [{ "role": "password", "value": "pw" }] }),
        json!({ "tab": 1, "expectedOrigin": "https://shop.test", "kind": "login", "fields": [] }),
        json!({ "tab": 1, "expectedOrigin": "https://shop.test", "kind": "login", "fields": [{ "role": "unknown-role", "value": "pw" }] }),
        json!({ "tab": 1, "expectedOrigin": "https://shop.test", "kind": "login", "fields": [{ "role": "password", "value": "" }] }),
    ] {
        let (st, body) = http(port, "POST", "/internal/fill-secret", Some(&token), Some(bad)).await;
        assert_eq!(st, 400, "{body}");
    }

    // Register mock browser with tab
    let tab_mock = MockSecretTab::new("https://shop.test", "https://shop.test/login");
    let browser_mock = MockSecretBrowser::new(tab_mock.clone());
    h.handle
        .relay
        .register_driver_with_options(
            browser_mock,
            "mock:secret".into(),
            "Mock".into(),
            None,
            None,
            true,
            ProfilePolicy::Permissive,
            Some(false),
            false,
        )
        .await
        .unwrap();

    // Read-only tab -> 403
    let ro_tab = h
        .handle
        .browser()
        .open_tab(
            None,
            &TabOptions {
                read_only: true,
                browser: Some("mock".into()),
                ..TabOptions::default()
            },
        )
        .await
        .unwrap();
    let (st, body) = http(
        port,
        "POST",
        "/internal/fill-secret",
        Some(&token),
        Some(json!({
            "tab": ro_tab.tab,
            "expectedOrigin": "https://shop.test",
            "kind": "login",
            "fields": [{ "role": "password", "value": "super-secret-ro" }]
        })),
    )
    .await;
    assert_eq!(st, 403, "{body}");
    assert_eq!(body["code"], "read-only");
    assert_eq!(tab_mock.total_write_calls(), 0);

    // Writable tab with owner_in_control -> 409
    let rw_tab = h
        .handle
        .browser()
        .open_tab(
            None,
            &TabOptions {
                browser: Some("mock".into()),
                ..TabOptions::default()
            },
        )
        .await
        .unwrap();
    h.handle.relay.st().tabs.get_mut(&rw_tab.tab).unwrap().owner_in_control = true;
    let (st, body) = http(
        port,
        "POST",
        "/internal/fill-secret",
        Some(&token),
        Some(json!({
            "tab": rw_tab.tab,
            "expectedOrigin": "https://shop.test",
            "kind": "login",
            "fields": [{ "role": "password", "value": "super-secret-oic" }]
        })),
    )
    .await;
    assert_eq!(st, 409, "{body}");
    assert_eq!(body["code"], "owner_in_control");
    assert_eq!(tab_mock.total_write_calls(), 0);
    h.handle.relay.st().tabs.get_mut(&rw_tab.tab).unwrap().owner_in_control = false;

    // Active handoff -> 409
    h.handle.relay.st().handoffs.insert(
        rw_tab.tab,
        crate::relay::Handoff {
            id: "h1".into(),
            tab: rw_tab.tab,
            target_id: "t1".into(),
            message: "Sign in".into(),
            started_at: "now".into(),
            pid: None,
            done: None,
        },
    );
    let (st, body) = http(
        port,
        "POST",
        "/internal/fill-secret",
        Some(&token),
        Some(json!({
            "tab": rw_tab.tab,
            "expectedOrigin": "https://shop.test",
            "kind": "login",
            "fields": [{ "role": "password", "value": "super-secret-ho" }]
        })),
    )
    .await;
    assert_eq!(st, 409, "{body}");
    assert_eq!(body["code"], "handoff_active");
    assert_eq!(tab_mock.total_write_calls(), 0);
    h.handle.relay.st().handoffs.remove(&rw_tab.tab);

    // Live origin mismatch -> 403
    let (st, body) = http(
        port,
        "POST",
        "/internal/fill-secret",
        Some(&token),
        Some(json!({
            "tab": rw_tab.tab,
            "expectedOrigin": "https://other.test",
            "kind": "login",
            "fields": [{ "role": "password", "value": "super-secret-mm" }]
        })),
    )
    .await;
    assert_eq!(st, 403, "{body}");
    assert_eq!(body["code"], "origin-mismatch");
    assert_eq!(tab_mock.total_write_calls(), 0);

    // about:blank -> 403 even if inherited origin matches
    *tab_mock.origin_eval_result.lock().unwrap() = json!(["https://shop.test", "about:blank"]);
    let (st, body) = http(
        port,
        "POST",
        "/internal/fill-secret",
        Some(&token),
        Some(json!({
            "tab": rw_tab.tab,
            "expectedOrigin": "https://shop.test",
            "kind": "login",
            "fields": [{ "role": "password", "value": "super-secret-blank" }]
        })),
    )
    .await;
    assert_eq!(st, 403, "{body}");
    assert_eq!(body["code"], "origin-mismatch");
    assert_eq!(tab_mock.total_write_calls(), 0);
}

#[tokio::test]
async fn fill_secret_real_chrome_main_oopif_partial_and_zero_leaks() {
    if find_chromium().is_none() {
        eprintln!("no Chromium found; skipping real Chrome fill-secret test");
        return;
    }

    let server = TestServer::start().await;
    let srv_port = server.port;

    server.set(
        "/login",
        "text/html; charset=utf-8",
        r#"<!doctype html><html><head><title>Login</title></head><body>
<form id="f">
  <label>Username <input id="u" name="username" autocomplete="username"></label>
  <label>Password <input id="p" name="password" type="password" autocomplete="current-password"></label>
</form>
<script>
window.__events = [];
for (const id of ["u", "p"]) {
  const el = document.getElementById(id);
  for (const ev of ["input", "change", "blur"]) {
    el.addEventListener(ev, (e) => window.__events.push({ id, ev, trusted: e.isTrusted }));
  }
}
</script>
</body></html>"#,
    );

    server.set(
        "/step1",
        "text/html; charset=utf-8",
        r#"<!doctype html><html><head><title>Step 1</title></head><body>
<label>Username <input id="u" name="username" autocomplete="username"></label>
</body></html>"#,
    );

    server.set(
        "/card-frame",
        "text/html; charset=utf-8",
        r#"<!doctype html><html><head><title>Card Frame</title></head><body>
<input id="cc-num" autocomplete="cc-number" placeholder="Card number">
<input id="cc-exp" autocomplete="cc-exp" placeholder="MM/YY">
<input id="cc-csc" autocomplete="cc-csc" placeholder="CVC">
<select id="cc-exp-month" autocomplete="cc-exp-month"><option value="">MM</option><option value="09">09</option><option value="12">12</option></select>
<select id="cc-exp-year" autocomplete="cc-exp-year"><option value="">YYYY</option><option value="2029">2029</option><option value="2030">2030</option></select>
<input id="decoy" autocomplete="cc-number" style="display:none" value="untouched">
<script>
window.__cardEvents = [];
for (const id of ["cc-num", "cc-exp", "cc-csc", "cc-exp-month", "cc-exp-year"]) {
  const el = document.getElementById(id);
  for (const ev of ["input", "change", "blur", "keydown"]) {
    el.addEventListener(ev, (e) => window.__cardEvents.push({ id, ev, trusted: e.isTrusted }));
  }
}
</script>
</body></html>"#,
    );

    server.set(
        "/checkout",
        "text/html; charset=utf-8",
        format!(
            r#"<!doctype html><html><head><title>Checkout</title></head><body>
<h1>Pay</h1>
<select id="shipping-country" autocomplete="country"><option value="">Country</option><option value="US">United States</option><option value="CA">Canada</option></select>
<iframe id="card-oopif" src="http://localhost:{srv_port}/card-frame"></iframe>
</body></html>"#
        ),
    );

    let h = harness().await;
    let port = h.handle.port();
    let token = h.handle.token().to_string();
    let mut log_rx = crate::log::subscribe_test_logs();

    let driver = CdpBrowserDriver::launch(ChromiumLaunch {
        mode: LaunchMode::Headless,
        user_data_dir: None,
        executable_path: None,
        window_size: (1000, 800),
    })
    .await
    .expect("launch headless Chromium");
    h.handle
        .relay
        .register_driver_with_options(
            driver,
            "cdp:test".into(),
            "Chrome Test".into(),
            None,
            None,
            true,
            ProfilePolicy::Permissive,
            Some(false),
            false,
        )
        .await
        .unwrap();

    // 1. Login fill + zero log/console secret leakage
    let login_url = format!("http://127.0.0.1:{srv_port}/login");
    let login_origin = format!("http://127.0.0.1:{srv_port}");
    let tab_info = h
        .handle
        .browser()
        .open_tab(
            Some(&login_url),
            &TabOptions {
                browser: Some("chrome-test".into()),
                ..TabOptions::default()
            },
        )
        .await
        .unwrap();

    let tab_driver = h.handle.browser().tab_driver(tab_info.tab).await.unwrap();
    let mut console_sub = tab_driver.capture().console().await.unwrap();

    let secret_user = "alice-custody@example.com";
    let secret_pass = "UltraSecretPass#9942!";
    let (st, resp) = http(
        port,
        "POST",
        "/internal/fill-secret",
        Some(&token),
        Some(json!({
            "tab": tab_info.tab,
            "expectedOrigin": login_origin,
            "kind": "login",
            "fields": [
                { "role": "username", "value": secret_user },
                { "role": "password", "value": secret_pass }
            ]
        })),
    )
    .await;
    assert_eq!(st, 200, "{resp}");
    assert_eq!(resp["filled"], 2);
    assert_eq!(resp["roles"], json!(["username", "password"]));
    assert_eq!(resp["origin"], login_origin);
    assert_eq!(resp["framesTouched"], 1);
    assert!(!resp.to_string().contains(secret_pass));
    assert!(!resp.to_string().contains(secret_user));

    let frames = tab_driver.frames().await.unwrap();
    let eval_res = tab_driver
        .evaluate(
            &Realm {
                frame: frames[0].id.clone(),
                world: World::Main,
            },
            "[document.getElementById('u').value, document.getElementById('p').value, window.__events]",
            CallOptions {
                returns: Returns::Json,
                await_promise: false,
                user_activation: false,
            },
        )
        .await
        .unwrap()
        .unwrap();
    let Evaluated::Json(val) = eval_res else { panic!("expected json") };
    assert_eq!(val[0], secret_user);
    assert_eq!(val[1], secret_pass);
    let events = val[2].as_array().unwrap();
    assert!(events.iter().any(|e| e["id"] == "u" && e["ev"] == "input" && e["trusted"] == true));
    assert!(events.iter().any(|e| e["id"] == "p" && e["ev"] == "input" && e["trusted"] == true));
    assert!(events.iter().any(|e| e["id"] == "p" && e["ev"] == "change" && e["trusted"] == false || e["ev"] == "change"));

    // Verify zero secret leakage into logs or console
    while let Ok(line) = log_rx.try_recv() {
        assert!(!line.contains(secret_pass), "secret password leaked to rlog: {line}");
        assert!(!line.contains(secret_user), "secret user leaked to rlog: {line}");
    }
    while let Some(ev) = console_sub.try_recv() {
        if let ConsoleEvent::Entry(entry) = ev {
            assert!(!entry.text.contains(secret_pass), "secret password leaked to console: {}", entry.text);
            assert!(!entry.text.contains(secret_user), "secret user leaked to console: {}", entry.text);
        }
    }

    // 2. Partial 2-step login fill
    let step1_url = format!("http://127.0.0.1:{srv_port}/step1");
    let step1_tab = h
        .handle
        .browser()
        .open_tab(
            Some(&step1_url),
            &TabOptions {
                browser: Some("chrome-test".into()),
                ..TabOptions::default()
            },
        )
        .await
        .unwrap();
    let (st, resp) = http(
        port,
        "POST",
        "/internal/fill-secret",
        Some(&token),
        Some(json!({
            "tab": step1_tab.tab,
            "expectedOrigin": login_origin,
            "kind": "login",
            "fields": [
                { "role": "username", "value": secret_user },
                { "role": "password", "value": secret_pass }
            ]
        })),
    )
    .await;
    assert_eq!(st, 200, "{resp}");
    assert_eq!(resp["filled"], 1);
    assert_eq!(resp["roles"], json!(["username"]));

    // 3. Cross-origin OOPIF credit-card fill (127.0.0.1 -> localhost)
    let checkout_url = format!("http://127.0.0.1:{srv_port}/checkout");
    let card_tab = h
        .handle
        .browser()
        .open_tab(
            Some(&checkout_url),
            &TabOptions {
                browser: Some("chrome-test".into()),
                ..TabOptions::default()
            },
        )
        .await
        .unwrap();
    let card_driver = h.handle.browser().tab_driver(card_tab.tab).await.unwrap();

    // Wait briefly for OOPIF frame attachment if needed
    let mut oopif_id = None;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        let frames = card_driver.frames().await.unwrap();
        if let Some(child) = frames.iter().find(|f| f.url.contains("localhost") && f.url.contains("/card-frame")) {
            oopif_id = Some(child.id.clone());
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let oopif_id = oopif_id.expect("cross-origin OOPIF frame must attach");

    // Origin mismatch must fail 403 and leave OOPIF untouched
    let (st, err_body) = http(
        port,
        "POST",
        "/internal/fill-secret",
        Some(&token),
        Some(json!({
            "tab": card_tab.tab,
            "expectedOrigin": "http://evil.example",
            "kind": "card",
            "fields": [
                { "role": "cc-number", "value": "4242424242424242" }
            ]
        })),
    )
    .await;
    assert_eq!(st, 403, "{err_body}");
    assert_eq!(err_body["code"], "origin-mismatch");

    let (st, card_resp) = http(
        port,
        "POST",
        "/internal/fill-secret",
        Some(&token),
        Some(json!({
            "tab": card_tab.tab,
            "expectedOrigin": login_origin,
            "kind": "card",
            "fields": [
                { "role": "cc-number", "value": "4242424242424242" },
                { "role": "cc-exp", "value": "12/30" },
                { "role": "cc-csc", "value": "8493" },
                { "role": "cc-exp-month", "value": "12" },
                { "role": "cc-exp-year", "value": "2030" },
                { "role": "shipping-country", "value": "United States" }
            ]
        })),
    )
    .await;
    assert_eq!(st, 200, "{card_resp}");
    assert_eq!(card_resp["filled"], 6);
    assert_eq!(card_resp["framesTouched"], 2);
    assert_eq!(
        card_resp["roles"],
        json!(["cc-number", "cc-exp", "cc-csc", "cc-exp-month", "cc-exp-year", "shipping-country"])
    );
    assert!(!card_resp.to_string().contains("4242424242424242"));
    assert!(!card_resp.to_string().contains("8493"));

    let oopif_eval = card_driver
        .evaluate(
            &Realm {
                frame: oopif_id,
                world: World::Main,
            },
            "[document.getElementById('cc-num').value, document.getElementById('cc-exp').value, document.getElementById('cc-csc').value, document.getElementById('cc-exp-month').value, document.getElementById('cc-exp-year').value, document.getElementById('decoy').value, window.__cardEvents]",
            CallOptions {
                returns: Returns::Json,
                await_promise: false,
                user_activation: false,
            },
        )
        .await
        .unwrap()
        .unwrap();
    let Evaluated::Json(cval) = oopif_eval else { panic!("expected json") };
    assert_eq!(cval[0], "4242424242424242");
    assert_eq!(cval[1], "12/30");
    assert_eq!(cval[2], "8493");
    assert_eq!(cval[3], "12");
    assert_eq!(cval[4], "2030");
    assert_eq!(cval[5], "untouched", "hidden decoy must remain untouched");
    let cevs = cval[6].as_array().unwrap();
    assert!(cevs.iter().any(|e| e["id"] == "cc-num" && e["ev"] == "keydown" && e["trusted"] == true));
    assert!(cevs.iter().any(|e| e["id"] == "cc-csc" && e["ev"] == "input" && e["trusted"] == true));
    assert!(cevs.iter().any(|e| e["id"] == "cc-exp-month" && e["ev"] == "change"));
    assert!(cevs.iter().any(|e| e["id"] == "cc-exp-year" && e["ev"] == "change"));

    let frames_after = card_driver.frames().await.unwrap();
    let main_select = card_driver
        .evaluate(
            &Realm {
                frame: frames_after[0].id.clone(),
                world: World::Main,
            },
            "document.getElementById('shipping-country').value",
            CallOptions {
                returns: Returns::Json,
                await_promise: false,
                user_activation: false,
            },
        )
        .await
        .unwrap()
        .unwrap();
    let Evaluated::Json(ship_val) = main_select else { panic!("expected json") };
    assert_eq!(ship_val, "US");

    while let Ok(line) = log_rx.try_recv() {
        assert!(!line.contains("4242424242424242"), "card leaked to rlog: {line}");
        assert!(!line.contains("8493"), "cvc leaked to rlog: {line}");
    }

    let driver_entry = h.handle.relay.st().drivers[0].clone();
    h.handle.relay.disconnect_driver(&driver_entry, true).await;
}

#[tokio::test]
async fn fill_secret_real_chrome_masked_password_inputs_and_login_exclusion() {
    if find_chromium().is_none() {
        eprintln!("no Chromium found; skipping real Chrome masked password fill-secret test");
        return;
    }

    let server = TestServer::start().await;
    let srv_port = server.port;

    server.set(
        "/card-pw-frame",
        "text/html; charset=utf-8",
        r#"<!doctype html><html><head><title>Masked Card Frame</title></head><body>
<input id="cc-num" autocomplete="cc-number" placeholder="Card number">
<input id="cc-exp" autocomplete="cc-exp" placeholder="MM/YY">
<input id="cc-csc-pw" type="password" autocomplete="cc-csc" placeholder="CVC">
<input id="cc-name" autocomplete="cc-name" placeholder="Name on card">
<script>
window.__pwCardEvents = [];
for (const id of ["cc-num", "cc-exp", "cc-csc-pw", "cc-name"]) {
  const el = document.getElementById(id);
  for (const ev of ["input", "change", "keydown"]) {
    el.addEventListener(ev, (e) => window.__pwCardEvents.push({ id, ev, trusted: e.isTrusted }));
  }
}
</script>
</body></html>"#,
    );

    server.set(
        "/checkout-pw",
        "text/html; charset=utf-8",
        format!(
            r#"<!doctype html><html><head><title>Masked Checkout</title></head><body>
<select id="shipping-country" autocomplete="country"><option value="">Country</option><option value="US">United States</option></select>
<iframe id="card-oopif" src="http://localhost:{srv_port}/card-pw-frame"></iframe>
</body></html>"#
        ),
    );

    server.set(
        "/standalone-csc",
        "text/html; charset=utf-8",
        r#"<!doctype html><html><head><title>Standalone CSC</title></head><body>
<input id="csc-only" type="password" autocomplete="cc-csc" placeholder="CVV">
<script>
window.__cscEvents = [];
const el = document.getElementById("csc-only");
for (const ev of ["input", "keydown"]) {
  el.addEventListener(ev, (e) => window.__cscEvents.push({ ev, trusted: e.isTrusted }));
}
</script>
</body></html>"#,
    );

    server.set(
        "/standalone-totp",
        "text/html; charset=utf-8",
        r#"<!doctype html><html><head><title>Standalone TOTP</title></head><body>
<input id="totp-only" type="password" autocomplete="one-time-code" placeholder="One-time password">
<script>
window.__totpEvents = [];
const el = document.getElementById("totp-only");
for (const ev of ["input", "keydown"]) {
  el.addEventListener(ev, (e) => window.__totpEvents.push({ ev, trusted: e.isTrusted }));
}
</script>
</body></html>"#,
    );

    server.set(
        "/login-only",
        "text/html; charset=utf-8",
        r#"<!doctype html><html><head><title>Login Password Only</title></head><body>
<input id="pw-only" type="password" name="password" autocomplete="current-password" placeholder="Password">
<input id="pw-no-ac" type="password" name="passwd" placeholder="Passphrase">
</body></html>"#,
    );

    let h = harness().await;
    let port = h.handle.port();
    let token = h.handle.token().to_string();
    let mut log_rx = crate::log::subscribe_test_logs();

    let driver = CdpBrowserDriver::launch(ChromiumLaunch {
        mode: LaunchMode::Headless,
        user_data_dir: None,
        executable_path: None,
        window_size: (1000, 800),
    })
    .await
    .expect("launch headless Chromium");
    h.handle
        .relay
        .register_driver_with_options(
            driver,
            "cdp:masked-test".into(),
            "Chrome Masked Test".into(),
            None,
            None,
            true,
            ProfilePolicy::Permissive,
            Some(false),
            false,
        )
        .await
        .unwrap();

    let origin = format!("http://127.0.0.1:{srv_port}");

    // 1. Multi-field OOPIF card fill where cc-csc is type="password"
    let checkout_url = format!("{origin}/checkout-pw");
    let card_tab = h
        .handle
        .browser()
        .open_tab(
            Some(&checkout_url),
            &TabOptions {
                browser: Some("chrome-masked-test".into()),
                ..TabOptions::default()
            },
        )
        .await
        .unwrap();
    let card_driver = h.handle.browser().tab_driver(card_tab.tab).await.unwrap();

    let mut oopif_id = None;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        let frames = card_driver.frames().await.unwrap();
        if let Some(child) = frames.iter().find(|f| f.url.contains("localhost") && f.url.contains("/card-pw-frame")) {
            oopif_id = Some(child.id.clone());
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let oopif_id = oopif_id.expect("cross-origin masked card OOPIF frame must attach");

    let (st, card_resp) = http(
        port,
        "POST",
        "/internal/fill-secret",
        Some(&token),
        Some(json!({
            "tab": card_tab.tab,
            "expectedOrigin": origin,
            "kind": "card",
            "fields": [
                { "role": "shipping-country", "value": "US" },
                { "role": "cc-number", "value": "4111222233334444" },
                { "role": "cc-exp", "value": "08/29" },
                { "role": "cc-csc", "value": "9876" },
                { "role": "cc-name", "value": "Jane Doe" }
            ]
        })),
    )
    .await;
    assert_eq!(st, 200, "{card_resp}");
    assert_eq!(card_resp["filled"], 5);
    assert_eq!(card_resp["framesTouched"], 2);
    assert_eq!(
        card_resp["roles"],
        json!(["shipping-country", "cc-number", "cc-exp", "cc-csc", "cc-name"])
    );
    assert!(!card_resp.to_string().contains("4111222233334444"));
    assert!(!card_resp.to_string().contains("9876"));
    assert!(!card_resp.to_string().contains("Jane Doe"));

    let oopif_eval = card_driver
        .evaluate(
            &Realm {
                frame: oopif_id,
                world: World::Main,
            },
            "[document.getElementById('cc-num').value, document.getElementById('cc-exp').value, document.getElementById('cc-csc-pw').value, document.getElementById('cc-name').value, window.__pwCardEvents]",
            CallOptions {
                returns: Returns::Json,
                await_promise: false,
                user_activation: false,
            },
        )
        .await
        .unwrap()
        .unwrap();
    let Evaluated::Json(cval) = oopif_eval else { panic!("expected json") };
    assert_eq!(cval[0], "4111222233334444");
    assert_eq!(cval[1], "08/29");
    assert_eq!(cval[2], "9876");
    assert_eq!(cval[3], "Jane Doe");
    let cevs = cval[4].as_array().unwrap();
    assert!(cevs.iter().any(|e| e["id"] == "cc-csc-pw" && e["ev"] == "input" && e["trusted"] == true));
    assert!(cevs.iter().any(|e| e["id"] == "cc-csc-pw" && e["ev"] == "keydown" && e["trusted"] == true));

    // 2a. Standalone masked cc-csc
    let csc_url = format!("{origin}/standalone-csc");
    let csc_tab = h
        .handle
        .browser()
        .open_tab(
            Some(&csc_url),
            &TabOptions {
                browser: Some("chrome-masked-test".into()),
                ..TabOptions::default()
            },
        )
        .await
        .unwrap();
    let csc_driver = h.handle.browser().tab_driver(csc_tab.tab).await.unwrap();
    let pid_str = std::process::id().to_string();
    let port_str = port.to_string();
    let csc_secret = (395u16..=999)
        .map(|n| n.to_string())
        .find(|s| {
            !port_str.contains(s.as_str())
                && !origin.contains(s.as_str())
                && !pid_str.contains(s.as_str())
                && !(0..200).any(|d| (csc_tab.tab + d).to_string().contains(s.as_str()))
        })
        .expect("non-colliding synthetic 3-digit CVC");
    let (st, csc_resp) = http(
        port,
        "POST",
        "/internal/fill-secret",
        Some(&token),
        Some(json!({
            "tab": csc_tab.tab,
            "expectedOrigin": origin,
            "kind": "card",
            "fields": [{ "role": "cc-csc", "value": csc_secret }]
        })),
    )
    .await;
    assert_eq!(st, 200, "{csc_resp}");
    assert_eq!(csc_resp["filled"], 1);
    assert_eq!(csc_resp["roles"], json!(["cc-csc"]));
    assert!(!csc_resp.to_string().contains(&csc_secret));
    let csc_frames = csc_driver.frames().await.unwrap();
    let csc_eval = csc_driver
        .evaluate(
            &Realm {
                frame: csc_frames[0].id.clone(),
                world: World::Main,
            },
            "[document.getElementById('csc-only').value, window.__cscEvents]",
            CallOptions {
                returns: Returns::Json,
                await_promise: false,
                user_activation: false,
            },
        )
        .await
        .unwrap()
        .unwrap();
    let Evaluated::Json(csc_val) = csc_eval else { panic!("expected json") };
    assert_eq!(csc_val[0], csc_secret);
    assert!(csc_val[1].as_array().unwrap().iter().any(|e| e["ev"] == "input" && e["trusted"] == true));

    // 2b. Standalone masked totp
    let totp_url = format!("{origin}/standalone-totp");
    let totp_tab = h
        .handle
        .browser()
        .open_tab(
            Some(&totp_url),
            &TabOptions {
                browser: Some("chrome-masked-test".into()),
                ..TabOptions::default()
            },
        )
        .await
        .unwrap();
    let totp_driver = h.handle.browser().tab_driver(totp_tab.tab).await.unwrap();
    let (st, totp_resp) = http(
        port,
        "POST",
        "/internal/fill-secret",
        Some(&token),
        Some(json!({
            "tab": totp_tab.tab,
            "expectedOrigin": origin,
            "kind": "totp",
            "fields": [{ "role": "totp", "value": "654321" }]
        })),
    )
    .await;
    assert_eq!(st, 200, "{totp_resp}");
    assert_eq!(totp_resp["filled"], 1);
    assert_eq!(totp_resp["roles"], json!(["totp"]));
    assert!(!totp_resp.to_string().contains("654321"));
    let totp_frames = totp_driver.frames().await.unwrap();
    let totp_eval = totp_driver
        .evaluate(
            &Realm {
                frame: totp_frames[0].id.clone(),
                world: World::Main,
            },
            "[document.getElementById('totp-only').value, window.__totpEvents]",
            CallOptions {
                returns: Returns::Json,
                await_promise: false,
                user_activation: false,
            },
        )
        .await
        .unwrap()
        .unwrap();
    let Evaluated::Json(totp_val) = totp_eval else { panic!("expected json") };
    assert_eq!(totp_val[0], "654321");
    assert!(totp_val[1].as_array().unwrap().iter().any(|e| e["ev"] == "input" && e["trusted"] == true));

    // 3. Negative check: <input type="password" autocomplete="current-password"> must NOT match username/email/cc-csc/totp/cc-number
    let login_only_url = format!("{origin}/login-only");
    let login_tab = h
        .handle
        .browser()
        .open_tab(
            Some(&login_only_url),
            &TabOptions {
                browser: Some("chrome-masked-test".into()),
                ..TabOptions::default()
            },
        )
        .await
        .unwrap();
    let login_driver = h.handle.browser().tab_driver(login_tab.tab).await.unwrap();
    for (kind, role, val) in [
        ("login", "username", "alice@example.com"),
        ("login", "email", "alice@example.com"),
        ("card", "cc-csc", "999"),
        ("totp", "totp", "123456"),
        ("card", "cc-number", "4111222233334444"),
    ] {
        let (st, err_resp) = http(
            port,
            "POST",
            "/internal/fill-secret",
            Some(&token),
            Some(json!({
                "tab": login_tab.tab,
                "expectedOrigin": origin,
                "kind": kind,
                "fields": [{ "role": role, "value": val }]
            })),
        )
        .await;
        assert_eq!(st, 422, "role={role} unexpectedly matched current-password: {err_resp}");
        assert_eq!(err_resp["code"], "no-matching-fields");
    }
    let login_frames = login_driver.frames().await.unwrap();
    let login_eval = login_driver
        .evaluate(
            &Realm {
                frame: login_frames[0].id.clone(),
                world: World::Main,
            },
            "[document.getElementById('pw-only').value, document.getElementById('pw-no-ac').value]",
            CallOptions {
                returns: Returns::Json,
                await_promise: false,
                user_activation: false,
            },
        )
        .await
        .unwrap()
        .unwrap();
    let Evaluated::Json(pw_val) = login_eval else { panic!("expected json") };
    assert_eq!(pw_val, json!(["", ""]));

    while let Ok(line) = log_rx.try_recv() {
        for secret in ["4111222233334444", "9876", "Jane Doe", csc_secret.as_str(), "654321", "alice@example.com"] {
            assert!(!line.contains(secret), "secret leaked to rlog: {line}");
        }
    }

    let driver_entry = h.handle.relay.st().drivers[0].clone();
    h.handle.relay.disconnect_driver(&driver_entry, true).await;
}
