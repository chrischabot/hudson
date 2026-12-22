use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use browse_core::{
    ImageFormat, KeyEvent, Modifiers, MouseButton, PageEvent, PointerEvent, ScreencastFrame, ScreencastOptions,
    Screenshot, ScreenshotArea, TabDriver,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::{Notify, mpsc, oneshot};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;

use crate::relay::{Backend, Relay};
use crate::rlog;

const DEFAULT_MAX_FPS: u32 = 10;
const DEFAULT_QUALITY: u32 = 65;
const BROWSER_FRAME_BYTES_FEATURE: &str = "browser-frame-bytes.v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StreamOptions {
    pub max_fps: u32,
    pub quality: u32,
    pub max_width: Option<u32>,
    pub binary_frames: bool,
}

impl Default for StreamOptions {
    fn default() -> Self {
        Self {
            max_fps: DEFAULT_MAX_FPS,
            quality: DEFAULT_QUALITY,
            max_width: None,
            binary_frames: true,
        }
    }
}

impl StreamOptions {
    pub fn from_query(query: Option<&str>) -> Self {
        let mut opts = Self::default();
        let Some(query) = query else { return opts };
        for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
            match k.as_ref() {
                "maxFps" => {
                    if let Ok(n) = v.parse::<u32>() {
                        opts.max_fps = n.clamp(1, 30);
                    }
                }
                "quality" => {
                    if let Ok(n) = v.parse::<u32>() {
                        opts.quality = n.clamp(10, 100);
                    }
                }
                "maxWidth" => {
                    if let Ok(n) = v.parse::<u32>() {
                        opts.max_width = Some(n.clamp(160, 3840));
                    }
                }
                "codec" => {
                    if v == "inline-base64" {
                        opts.binary_frames = false;
                    } else if v == BROWSER_FRAME_BYTES_FEATURE {
                        opts.binary_frames = true;
                    }
                }
                _ => {}
            }
        }
        opts
    }

    fn apply_json(&mut self, value: &Value) -> bool {
        let prev = *self;
        if let Some(fps) = value.get("maxFps").and_then(Value::as_u64) {
            self.max_fps = (fps.min(30) as u32).max(1);
        }
        if let Some(q) = value.get("quality").and_then(Value::as_u64) {
            self.quality = (q.min(100) as u32).max(10);
        }
        if let Some(w) = value.get("maxWidth") {
            if w.is_null() {
                self.max_width = None;
            } else if let Some(n) = w.as_u64() {
                self.max_width = Some((n.min(3840) as u32).max(160));
            }
        }
        if let Some(features) = value.get("features").and_then(Value::as_array) {
            self.binary_frames = features
                .iter()
                .filter_map(Value::as_str)
                .any(|f| f == BROWSER_FRAME_BYTES_FEATURE);
        }
        *self != prev
    }

    fn min_interval(self) -> Duration {
        Duration::from_millis((1_000 / self.max_fps.clamp(1, 30) as u64).max(1))
    }
}

#[derive(Clone)]
struct CapturedFrame {
    jpeg: Arc<Vec<u8>>,
    width: u32,
    height: u32,
    timestamp_ms: u64,
}

enum HubSignal {
    Frame(Arc<CapturedFrame>),
    State,
    Closed,
}

struct SubscriberEntry {
    tx: mpsc::UnboundedSender<HubSignal>,
    opts: StreamOptions,
}

struct CaptureHandle {
    stop_tx: Option<oneshot::Sender<()>>,
    done: Arc<Notify>,
    finished: Arc<std::sync::atomic::AtomicBool>,
    opts: StreamOptions,
}

pub struct TabStreamHub {
    relay: Arc<Relay>,
    tab: i64,
    subscribers: Mutex<HashMap<u64, SubscriberEntry>>,
    capture: Mutex<Option<CaptureHandle>>,
    capture_transition: tokio::sync::Mutex<()>,
    next_conn: AtomicU64,
    cached_meta: Mutex<(String, String)>,
}

impl TabStreamHub {
    fn new(relay: Arc<Relay>, tab: i64, url: String, title: String) -> Arc<Self> {
        Arc::new(Self {
            relay,
            tab,
            subscribers: Mutex::new(HashMap::new()),
            capture: Mutex::new(None),
            capture_transition: tokio::sync::Mutex::new(()),
            next_conn: AtomicU64::new(1),
            cached_meta: Mutex::new((url, title)),
        })
    }

    pub fn notify_state(&self) {
        let subs: Vec<_> = self
            .subscribers
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .values()
            .map(|s| s.tx.clone())
            .collect();
        for tx in subs {
            let _ = tx.send(HubSignal::State);
        }
    }

    pub fn shutdown(&self) {
        let subs: Vec<_> = self
            .subscribers
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .drain()
            .map(|(_, s)| s.tx)
            .collect();
        for tx in subs {
            let _ = tx.send(HubSignal::Closed);
        }
        if let Some(mut handle) = self.capture.lock().unwrap_or_else(|p| p.into_inner()).take()
            && let Some(tx) = handle.stop_tx.take()
        {
            let _ = tx.send(());
        }
    }

    fn desired_capture_opts(&self) -> Option<StreamOptions> {
        let subs = self.subscribers.lock().unwrap_or_else(|p| p.into_inner());
        if subs.is_empty() {
            return None;
        }
        let mut max_fps = 1u32;
        let mut quality = 10u32;
        let mut max_width: Option<u32> = None;
        for entry in subs.values() {
            max_fps = max_fps.max(entry.opts.max_fps);
            quality = quality.max(entry.opts.quality);
            max_width = match (max_width, entry.opts.max_width) {
                (Some(a), Some(b)) => Some(a.max(b)),
                (Some(a), None) => Some(a),
                (None, Some(b)) => Some(b),
                (None, None) => None,
            };
        }
        Some(StreamOptions {
            max_fps,
            quality,
            max_width,
            binary_frames: true,
        })
    }

    async fn subscribe(
        self: &Arc<Self>,
        opts: StreamOptions,
    ) -> anyhow::Result<(u64, mpsc::UnboundedReceiver<HubSignal>)> {
        let conn_id = self.next_conn.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::unbounded_channel();
        {
            let mut subs = self.subscribers.lock().unwrap_or_else(|p| p.into_inner());
            subs.insert(conn_id, SubscriberEntry { tx, opts });
        }
        if let Err(err) = self.ensure_capture().await {
            self.subscribers
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .remove(&conn_id);
            return Err(err);
        }
        Ok((conn_id, rx))
    }

    async fn update_opts(self: &Arc<Self>, conn_id: u64, opts: StreamOptions) {
        {
            let mut subs = self.subscribers.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(sub) = subs.get_mut(&conn_id) {
                sub.opts = opts;
            }
        }
        let _ = self.ensure_capture().await;
    }

    async fn unsubscribe(self: &Arc<Self>, conn_id: u64) {
        let empty = {
            let mut subs = self.subscribers.lock().unwrap_or_else(|p| p.into_inner());
            subs.remove(&conn_id);
            subs.is_empty()
        };
        if empty {
            {
                let _transition = self.capture_transition.lock().await;
                let still_empty = self
                    .subscribers
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .is_empty();
                if still_empty {
                    self.stop_capture_locked().await;
                }
            }
            let mut st = self.relay.st();
            let still_empty = self
                .subscribers
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .is_empty();
            if still_empty && let Some(tab_entry) = st.tabs.get_mut(&self.tab) {
                tab_entry.stream_hub = None;
                if tab_entry.owner_control_conn == Some(conn_id) {
                    if let Some(abort) = tab_entry.owner_grace_abort.take() {
                        abort.abort();
                    }
                    let grace = self.relay.owner_grace_period();
                    if grace.is_zero() {
                        tab_entry.owner_in_control = false;
                        tab_entry.owner_control_conn = None;
                        tab_entry.owner_control_notify.notify_waiters();
                    } else {
                        let relay = self.relay.clone();
                        let tab = self.tab;
                        let task = tokio::spawn(async move {
                            tokio::time::sleep(grace).await;
                            let changed = {
                                let mut st = relay.st();
                                if let Some(entry) = st.tabs.get_mut(&tab)
                                    && entry.owner_control_conn == Some(conn_id)
                                {
                                    entry.owner_in_control = false;
                                    entry.owner_control_conn = None;
                                    entry.owner_grace_abort = None;
                                    entry.owner_control_notify.notify_waiters();
                                    true
                                } else {
                                    false
                                }
                            };
                            if changed {
                                relay.notify_stream_state(tab);
                            }
                        });
                        tab_entry.owner_grace_abort = Some(task.abort_handle());
                    }
                }
            }
        } else {
            // If another subscriber remains and held no takeover, still start grace if disconnecting held takeover
            let mut st = self.relay.st();
            if let Some(tab_entry) = st.tabs.get_mut(&self.tab)
                && tab_entry.owner_control_conn == Some(conn_id)
            {
                if let Some(abort) = tab_entry.owner_grace_abort.take() {
                    abort.abort();
                }
                let grace = self.relay.owner_grace_period();
                if grace.is_zero() {
                    tab_entry.owner_in_control = false;
                    tab_entry.owner_control_conn = None;
                    tab_entry.owner_control_notify.notify_waiters();
                    drop(st);
                    self.notify_state();
                } else {
                    let relay = self.relay.clone();
                    let tab = self.tab;
                    let task = tokio::spawn(async move {
                        tokio::time::sleep(grace).await;
                        let changed = {
                            let mut st = relay.st();
                            if let Some(entry) = st.tabs.get_mut(&tab)
                                && entry.owner_control_conn == Some(conn_id)
                            {
                                entry.owner_in_control = false;
                                entry.owner_control_conn = None;
                                entry.owner_grace_abort = None;
                                entry.owner_control_notify.notify_waiters();
                                true
                            } else {
                                false
                            }
                        };
                        if changed {
                            relay.notify_stream_state(tab);
                        }
                    });
                    tab_entry.owner_grace_abort = Some(task.abort_handle());
                }
            }
        }
    }

    async fn stop_capture_locked(&self) {
        let handle = self.capture.lock().unwrap_or_else(|p| p.into_inner()).take();
        if let Some(mut handle) = handle {
            let notified = handle.done.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if let Some(tx) = handle.stop_tx.take() {
                let _ = tx.send(());
            }
            if !handle.finished.load(Ordering::SeqCst) {
                let _ = tokio::time::timeout(Duration::from_secs(2), notified).await;
            }
        }
    }

    async fn ensure_capture(self: &Arc<Self>) -> anyhow::Result<()> {
        let _transition = self.capture_transition.lock().await;
        let Some(opts) = self.desired_capture_opts() else {
            return Ok(());
        };
        {
            let guard = self.capture.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(existing) = guard.as_ref()
                && existing.opts == opts
                && !existing.finished.load(Ordering::SeqCst)
            {
                return Ok(());
            }
        }
        self.stop_capture_locked().await;

        let raw = self.relay.stream_driver(self.tab).await?;
        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
        let done = Arc::new(Notify::new());
        let finished = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let done_signal = done.clone();
        let finished_flag = finished.clone();
        let hub = self.clone();
        let mut page_events = raw.events();

        if let Some(sc) = raw.capture().screencast() {
            let mut sub = sc
                .start(ScreencastOptions {
                    frame_rate: opts.max_fps,
                    quality: opts.quality,
                    max_width: opts.max_width,
                })
                .await?;
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = &mut stop_rx => break,
                        frame = sub.recv() => match frame {
                            Some(frame) => hub.broadcast_frame(frame),
                            None => break,
                        },
                        ev = page_events.recv() => {
                            if let Ok(ev) = ev {
                                hub.handle_page_event(ev);
                            }
                        }
                    }
                }
                sub.stop().await;
                finished_flag.store(true, Ordering::SeqCst);
                done_signal.notify_waiters();
            });
        } else {
            let interval = opts.min_interval();
            let poll_raw = raw.clone();
            tokio::spawn(async move {
                let mut next = tokio::time::Instant::now();
                loop {
                    tokio::select! {
                        _ = &mut stop_rx => break,
                        ev = page_events.recv() => {
                            if let Ok(ev) = ev {
                                hub.handle_page_event(ev);
                            }
                        }
                        _ = tokio::time::sleep_until(next) => {
                            let shot = Screenshot {
                                format: ImageFormat::Jpeg,
                                quality: Some(opts.quality as i64),
                                area: ScreenshotArea::Viewport,
                                scale: 1.0,
                            };
                            if let Ok(image) = poll_raw.screenshot(shot).await {
                                let size = browse_core::image::jpeg_size(&image.bytes);
                                hub.broadcast_frame(ScreencastFrame {
                                    jpeg: Arc::new(image.bytes),
                                    device_width: size.map(|(w, _)| w as f64),
                                    device_height: size.map(|(_, h)| h as f64),
                                    at: Instant::now(),
                                    fallback: true,
                                });
                            }
                            next = tokio::time::Instant::now() + interval;
                        }
                    }
                }
                finished_flag.store(true, Ordering::SeqCst);
                done_signal.notify_waiters();
            });
        }

        let still_has_subs = !self
            .subscribers
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_empty();
        if !still_has_subs {
            let notified = done.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let _ = stop_tx.send(());
            if !finished.load(Ordering::SeqCst) {
                let _ = tokio::time::timeout(Duration::from_secs(2), notified).await;
            }
            return Ok(());
        }

        *self.capture.lock().unwrap_or_else(|p| p.into_inner()) = Some(CaptureHandle {
            stop_tx: Some(stop_tx),
            done,
            finished,
            opts,
        });
        Ok(())
    }

    fn handle_page_event(&self, event: PageEvent) {
        let new_url = match event {
            PageEvent::Committed { url, .. } | PageEvent::UrlChanged { url, .. } => Some(url),
            _ => None,
        };
        if let Some(url) = new_url {
            let mut meta = self.cached_meta.lock().unwrap_or_else(|p| p.into_inner());
            meta.0 = url;
        }
    }

    fn broadcast_frame(&self, frame: ScreencastFrame) {
        let size = frame
            .device_width
            .zip(frame.device_height)
            .map(|(w, h)| (w.round().max(1.0) as u32, h.round().max(1.0) as u32))
            .or_else(|| browse_core::image::jpeg_size(&frame.jpeg))
            .unwrap_or((0, 0));
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let captured = Arc::new(CapturedFrame {
            jpeg: frame.jpeg,
            width: size.0,
            height: size.1,
            timestamp_ms: ts,
        });
        let subs: Vec<_> = self
            .subscribers
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .values()
            .map(|s| s.tx.clone())
            .collect();
        for tx in subs {
            let _ = tx.send(HubSignal::Frame(captured.clone()));
        }
    }

    fn snapshot_meta(&self) -> (String, String, &'static str, Option<String>) {
        let (cached_url, cached_title) = self.cached_meta.lock().unwrap_or_else(|p| p.into_inner()).clone();
        let st = self.relay.st();
        let control = Relay::control_state(&st, self.tab);
        let handoff_msg = st.handoffs.get(&self.tab).map(|h| h.message.clone());
        let (url, title) = if let Some(t) = st.tabs.get(&self.tab) {
            let u = if t.url.is_empty() { cached_url } else { t.url.clone() };
            let title = if t.title.is_empty() { cached_title } else { t.title.clone() };
            (u, title)
        } else {
            (cached_url, cached_title)
        };
        (url, title, control, handoff_msg)
    }
}

impl Relay {
    pub async fn stream_driver(&self, tab: i64) -> anyhow::Result<Arc<dyn TabDriver>> {
        let mut st = self.st();
        let entry = st.tabs.get_mut(&tab).ok_or_else(|| anyhow::anyhow!("Tab {tab} went away"))?;
        if let Some(raw) = &entry.raw_driver {
            return Ok(raw.clone());
        }
        if matches!(entry.backend, Backend::Direct(_)) {
            anyhow::bail!("Tab {tab} lost its browser driver");
        }
        let stream_cdp = Arc::new(crate::cdp::TabCdp {
            relay: self.me(),
            tab,
            events: entry.events.downgrade(),
            owner_bypass: true,
        });
        let raw: Arc<dyn TabDriver> = browse_cdp::CdpTabDriver::new(stream_cdp);
        entry.raw_driver = Some(raw.clone());
        Ok(raw)
    }

    pub(crate) fn stream_hub_for(&self, tab: i64) -> anyhow::Result<Arc<TabStreamHub>> {
        let mut st = self.st();
        let entry = st.tabs.get_mut(&tab).ok_or_else(|| anyhow::anyhow!("Tab {tab} isn't attached"))?;
        if let Some(hub) = &entry.stream_hub {
            return Ok(hub.clone());
        }
        let hub = TabStreamHub::new(self.me(), tab, entry.url.clone(), entry.title.clone());
        entry.stream_hub = Some(hub.clone());
        Ok(hub)
    }
}

fn build_frame_header(
    seq: u64,
    tab: i64,
    url: &str,
    title: &str,
    control_state: &str,
    frame: &CapturedFrame,
) -> Value {
    json!({
        "codec": BROWSER_FRAME_BYTES_FEATURE,
        "seq": seq,
        "frameSeq": seq,
        "tab": tab,
        "tabId": tab.to_string(),
        "url": url,
        "title": title,
        "width": frame.width.max(1),
        "height": frame.height.max(1),
        "mime": "image/jpeg",
        "mimeType": "image/jpeg",
        "timestampMs": frame.timestamp_ms,
        "capturedAtMs": frame.timestamp_ms,
        "byteLength": frame.jpeg.len(),
        "controlState": control_state,
    })
}

fn encode_frame_packet(
    seq: u64,
    tab: i64,
    url: &str,
    title: &str,
    control_state: &str,
    frame: &CapturedFrame,
) -> Vec<u8> {
    let header = build_frame_header(seq, tab, url, title, control_state, frame).to_string();
    let header_bytes = header.as_bytes();
    let mut out = Vec::with_capacity(4 + header_bytes.len() + frame.jpeg.len());
    out.extend_from_slice(&(header_bytes.len() as u32).to_be_bytes());
    out.extend_from_slice(header_bytes);
    out.extend_from_slice(&frame.jpeg);
    out
}

fn encode_inline_base64_frame(
    seq: u64,
    tab: i64,
    url: &str,
    title: &str,
    control_state: &str,
    frame: &CapturedFrame,
) -> Message {
    let header = build_frame_header(seq, tab, url, title, control_state, frame);
    let digest = Sha256::digest(&*frame.jpeg);
    let mut sha_hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(sha_hex, "{byte:02x}");
    }
    let data_base64 = base64::engine::general_purpose::STANDARD.encode(&*frame.jpeg);
    Message::Text(
        json!({
            "type": "frame",
            "mode": "legacy",
            "header": header,
            "sha256": sha_hex,
            "dataBase64": data_base64,
        })
        .to_string()
        .into(),
    )
}

fn state_message(tab: i64, url: &str, title: &str, control_state: &str, handoff_message: Option<&str>) -> Message {
    let mut payload = json!({
        "type": "state",
        "tab": tab,
        "url": url,
        "title": title,
        "controlState": control_state,
    });
    if let Some(msg) = handoff_message {
        payload["handoffMessage"] = json!(msg);
    }
    Message::Text(payload.to_string().into())
}

fn error_message(code: &str, message: &str) -> Message {
    Message::Text(json!({ "type": "error", "code": code, "message": message }).to_string().into())
}

fn parse_modifiers(value: Option<&Value>) -> Modifiers {
    let Some(obj) = value.and_then(Value::as_object) else {
        return Modifiers::NONE;
    };
    let mut m = Modifiers::NONE;
    if obj.get("alt").and_then(Value::as_bool) == Some(true) {
        m.insert(Modifiers::ALT);
    }
    if obj.get("ctrl").and_then(Value::as_bool) == Some(true)
        || obj.get("control").and_then(Value::as_bool) == Some(true)
    {
        m.insert(Modifiers::CONTROL);
    }
    if obj.get("meta").and_then(Value::as_bool) == Some(true) {
        m.insert(Modifiers::META);
    }
    if obj.get("shift").and_then(Value::as_bool) == Some(true) {
        m.insert(Modifiers::SHIFT);
    }
    m
}

pub(crate) async fn run<S>(relay: Arc<Relay>, tab: i64, mut opts: StreamOptions, ws: WebSocketStream<S>)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let Ok(hub) = relay.stream_hub_for(tab) else {
        return;
    };
    let Ok((conn_id, mut rx)) = hub.subscribe(opts).await else {
        return;
    };

    let (mut sink, mut stream) = ws.split();
    let (url, title, control, handoff_msg) = hub.snapshot_meta();
    if sink
        .send(state_message(tab, &url, &title, control, handoff_msg.as_deref()))
        .await
        .is_err()
    {
        hub.unsubscribe(conn_id).await;
        return;
    }

    let mut seq_counter = 0u64;
    let mut latest: Option<Arc<CapturedFrame>> = None;
    let mut in_flight_seq: Option<u64> = None;
    let mut last_sent_at: Option<tokio::time::Instant> = None;
    let mut min_interval = opts.min_interval();

    loop {
        if latest.is_some() && in_flight_seq.is_none() {
            let ready = match last_sent_at {
                None => true,
                Some(at) => at.elapsed() >= min_interval,
            };
            if ready && let Some(frame) = latest.take() {
                seq_counter += 1;
                let (url, title, control, _) = hub.snapshot_meta();
                let outbound = if opts.binary_frames {
                    Message::Binary(
                        encode_frame_packet(seq_counter, tab, &url, &title, control, &frame).into(),
                    )
                } else {
                    encode_inline_base64_frame(seq_counter, tab, &url, &title, control, &frame)
                };
                if sink.send(outbound).await.is_err() {
                    break;
                }
                in_flight_seq = Some(seq_counter);
                last_sent_at = Some(tokio::time::Instant::now());
            }
        }

        let pace_sleep = async {
            if latest.is_some() && in_flight_seq.is_none()
                && let Some(at) = last_sent_at
            {
                tokio::time::sleep_until(at + min_interval).await;
                return;
            }
            std::future::pending::<()>().await;
        };

        tokio::select! {
            _ = pace_sleep => {}
            signal = rx.recv() => match signal {
                Some(HubSignal::Frame(frame)) => {
                    latest = Some(frame);
                }
                Some(HubSignal::State) => {
                    let (url, title, control, handoff_msg) = hub.snapshot_meta();
                    if sink.send(state_message(tab, &url, &title, control, handoff_msg.as_deref())).await.is_err() {
                        break;
                    }
                }
                Some(HubSignal::Closed) | None => {
                    let _ = sink.send(Message::Close(None)).await;
                    break;
                }
            },
            incoming = stream.next() => match incoming {
                Some(Ok(Message::Text(text))) => {
                    let Ok(msg) = serde_json::from_str::<Value>(&text) else {
                        let _ = sink.send(error_message("invalid_message", "expected JSON message")).await;
                        continue;
                    };
                    let kind = msg.get("type").and_then(Value::as_str).unwrap_or("");
                    match kind {
                        "ack" => {
                            let ack_seq = msg.get("seq").and_then(Value::as_u64);
                            if ack_seq.is_none() || ack_seq == in_flight_seq {
                                in_flight_seq = None;
                            }
                        }
                        "init" | "config" => {
                            if opts.apply_json(&msg) {
                                min_interval = opts.min_interval();
                                hub.update_opts(conn_id, opts).await;
                            }
                        }
                        "takeover" => {
                            let took = {
                                let mut st = relay.st();
                                if let Some(entry) = st.tabs.get_mut(&tab) {
                                    if let Some(abort) = entry.owner_grace_abort.take() {
                                        abort.abort();
                                    }
                                    entry.owner_in_control = true;
                                    entry.owner_control_conn = Some(conn_id);
                                    true
                                } else {
                                    false
                                }
                            };
                            if took {
                                rlog!("stream.takeover", tabId = tab);
                                hub.notify_state();
                            }
                        }
                        "handback" => {
                            let released = {
                                let mut st = relay.st();
                                if let Some(entry) = st.tabs.get_mut(&tab) {
                                    if let Some(abort) = entry.owner_grace_abort.take() {
                                        abort.abort();
                                    }
                                    entry.owner_in_control = false;
                                    entry.owner_control_conn = None;
                                    entry.owner_control_notify.notify_waiters();
                                    true
                                } else {
                                    false
                                }
                            };
                            if released {
                                relay.finish_handoff(tab, "continued");
                                rlog!("stream.handback", tabId = tab);
                                hub.notify_state();
                            }
                        }
                        "mouse" | "wheel" | "key" | "text" | "navigate" => {
                            let in_control = {
                                let st = relay.st();
                                Relay::control_state(&st, tab) != "agent"
                            };
                            if !in_control {
                                let _ = sink
                                    .send(error_message(
                                        "not_in_control",
                                        "takeover or active handoff is required before sending input",
                                    ))
                                    .await;
                                continue;
                            }
                            if let Err((code, err_msg)) = dispatch_input(&relay, tab, kind, &msg).await {
                                let _ = sink.send(error_message(code, &err_msg)).await;
                            }
                        }
                        _ => {
                            let _ = sink.send(error_message("invalid_message", "unknown message type")).await;
                        }
                    }
                }
                Some(Ok(Message::Ping(data))) => {
                    if sink.send(Message::Pong(data)).await.is_err() {
                        break;
                    }
                }
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                _ => {}
            }
        }
    }

    hub.unsubscribe(conn_id).await;
}

async fn dispatch_input(relay: &Arc<Relay>, tab: i64, kind: &str, msg: &Value) -> Result<(), (&'static str, String)> {
    let raw = relay
        .stream_driver(tab)
        .await
        .map_err(|err| ("input_failed", format!("{err:#}")))?;

    match kind {
        "mouse" => {
            let action = msg.get("action").and_then(Value::as_str).unwrap_or("");
            let x = msg
                .get("x")
                .and_then(Value::as_f64)
                .ok_or(("invalid_message", "mouse event requires numeric x".to_string()))?;
            let y = msg
                .get("y")
                .and_then(Value::as_f64)
                .ok_or(("invalid_message", "mouse event requires numeric y".to_string()))?;
            let modifiers = parse_modifiers(msg.get("modifiers"));
            let button = msg
                .get("button")
                .and_then(Value::as_str)
                .and_then(MouseButton::from_name)
                .unwrap_or(MouseButton::Left);
            let click_count = msg.get("clickCount").and_then(Value::as_u64).unwrap_or(1) as u32;
            let event = match action {
                "move" => PointerEvent::Move { x, y, modifiers },
                "down" => PointerEvent::Down {
                    x,
                    y,
                    button,
                    click_count,
                    modifiers,
                },
                "up" => PointerEvent::Up {
                    x,
                    y,
                    button,
                    click_count,
                    modifiers,
                },
                _ => return Err(("invalid_message", "mouse action must be move, down, or up".into())),
            };
            raw.pointer(event)
                .await
                .map_err(|err| ("input_failed", err.to_string()))?;
        }
        "wheel" => {
            let x = msg
                .get("x")
                .and_then(Value::as_f64)
                .ok_or(("invalid_message", "wheel event requires numeric x".to_string()))?;
            let y = msg
                .get("y")
                .and_then(Value::as_f64)
                .ok_or(("invalid_message", "wheel event requires numeric y".to_string()))?;
            let delta_x = msg.get("deltaX").and_then(Value::as_f64).unwrap_or(0.0);
            let delta_y = msg.get("deltaY").and_then(Value::as_f64).unwrap_or(0.0);
            let modifiers = parse_modifiers(msg.get("modifiers"));
            raw.pointer(PointerEvent::Wheel {
                x,
                y,
                delta_x,
                delta_y,
                modifiers,
            })
            .await
            .map_err(|err| ("input_failed", err.to_string()))?;
        }
        "key" => {
            // Never log key/code/text payloads.
            let key = msg
                .get("key")
                .and_then(Value::as_str)
                .ok_or(("invalid_message", "key event requires key string".to_string()))?
                .to_string();
            let code = msg
                .get("code")
                .and_then(Value::as_str)
                .unwrap_or(&key)
                .to_string();
            let text = msg
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let modifiers = parse_modifiers(msg.get("modifiers"));
            let mac = msg.get("mac").and_then(Value::as_bool).unwrap_or(cfg!(target_os = "macos"));
            let action = msg.get("action").and_then(Value::as_str);
            if action == Some("press") {
                raw.key(KeyEvent {
                    down: true,
                    key: key.clone(),
                    code: code.clone(),
                    text: text.clone(),
                    modifiers,
                    mac,
                })
                .await
                .map_err(|_| ("input_failed", "key dispatch failed".to_string()))?;
                raw.key(KeyEvent {
                    down: false,
                    key,
                    code,
                    text: String::new(),
                    modifiers,
                    mac,
                })
                .await
                .map_err(|_| ("input_failed", "key dispatch failed".to_string()))?;
            } else {
                let down = match action {
                    Some("down") => true,
                    Some("up") => false,
                    None => msg.get("down").and_then(Value::as_bool).unwrap_or(true),
                    _ => return Err(("invalid_message", "key action must be down, up, or press".into())),
                };
                raw.key(KeyEvent {
                    down,
                    key,
                    code,
                    text,
                    modifiers,
                    mac,
                })
                .await
                .map_err(|_| ("input_failed", "key dispatch failed".to_string()))?;
            }
        }
        "text" => {
            // Never log typed text payloads.
            let text = msg
                .get("text")
                .and_then(Value::as_str)
                .ok_or(("invalid_message", "text event requires text string".to_string()))?;
            raw.insert_text(text)
                .await
                .map_err(|_| ("input_failed", "text insertion failed".to_string()))?;
        }
        "navigate" => {
            let action = msg.get("action").and_then(Value::as_str).unwrap_or("goto");
            match action {
                "back" => {
                    raw.traverse_history(-1)
                        .await
                        .map_err(|err| ("input_failed", err.to_string()))?;
                }
                "forward" => {
                    raw.traverse_history(1)
                        .await
                        .map_err(|err| ("input_failed", err.to_string()))?;
                }
                "reload" => {
                    raw.reload(false)
                        .await
                        .map_err(|err| ("input_failed", err.to_string()))?;
                }
                "goto" => {
                    let url = msg
                        .get("url")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|u| !u.is_empty())
                        .ok_or(("invalid_message", "navigate goto requires non-empty url".to_string()))?;
                    let policy = relay.tab_profile_policy(tab);
                    if let Some(refusal) = crate::guardrails::guard_with_policy(
                        "Page.navigate",
                        &json!({ "url": url }),
                        false,
                        policy,
                        &Vec::new,
                    ) {
                        return Err(("input_failed", refusal));
                    }
                    if crate::drivers::is_javascript(url) {
                        return Err(("input_failed", "javascript: URLs are not allowed".into()));
                    }
                    raw.navigate(url, None)
                        .await
                        .map_err(|err| ("input_failed", err.to_string()))?;
                }
                _ => return Err(("invalid_message", "unknown navigate action".into())),
            }
        }
        _ => return Err(("invalid_message", "unknown input kind".into())),
    }
    Ok(())
}
