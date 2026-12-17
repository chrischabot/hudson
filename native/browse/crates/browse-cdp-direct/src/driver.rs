use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use browse_cdp::{CdpTabDriver, wire::Cdp};
use browse_core::{
    BrowserDriver, BrowserEvent, CloseReason, DriverError, DriverInfo, DriverResult, TabDriver, TabOptions, TargetId,
};
use serde_json::{Value, json};
use tokio::sync::broadcast;

use crate::process::{ChromiumLaunch, ChromiumProcess};
use crate::ws::BrowserWs;

const CLOSE_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, Copy, Default)]
pub struct ConnectOptions {
    pub allow_remote: bool,
}

pub struct CdpBrowserDriver {
    info: DriverInfo,
    endpoint: Option<String>,
    ws: Arc<BrowserWs>,
    events: broadcast::Sender<BrowserEvent>,
    process: Mutex<Option<ChromiumProcess>>,
    product: String,
    pump: tokio::task::AbortHandle,
}

impl CdpBrowserDriver {
    pub async fn connect(url: &str) -> DriverResult<Arc<Self>> {
        Self::connect_with_options(url, ConnectOptions::default()).await
    }

    pub async fn connect_with_options(url: &str, opts: ConnectOptions) -> DriverResult<Arc<Self>> {
        let (ws, _) = BrowserWs::connect_loopback_checked(url, opts.allow_remote).await?;
        Self::from_ws(ws, Some(url.to_string()), None).await
    }

    pub async fn connect_stream(url: &str, stream: tokio::net::TcpStream) -> DriverResult<Arc<Self>> {
        let ws = BrowserWs::connect_stream(url, stream).await?;
        Self::from_ws(ws, Some(url.to_string()), None).await
    }

    pub async fn launch(opts: ChromiumLaunch) -> anyhow::Result<Arc<Self>> {
        let process = ChromiumProcess::launch(opts).await?;
        let ws_url = process.ws_url().to_string();
        let ws = BrowserWs::connect(&ws_url).await?;
        Ok(Self::from_ws(ws, Some(ws_url), Some(process)).await?)
    }

    async fn from_ws(
        ws: Arc<BrowserWs>,
        endpoint: Option<String>,
        process: Option<ChromiumProcess>,
    ) -> DriverResult<Arc<Self>> {
        let version = ws
            .send("Browser.getVersion", json!({}), None)
            .await
            .map_err(|error| DriverError::Protocol(format!("Browser.getVersion failed: {error}")))?;
        let product = version
            .get("product")
            .and_then(Value::as_str)
            .unwrap_or("Chromium")
            .to_string();
        ws.send("Target.setDiscoverTargets", json!({ "discover": true }), None)
            .await
            .map_err(|error| DriverError::Protocol(format!("Target.setDiscoverTargets failed: {error}")))?;

        let mut raw = ws.browser_events();
        let (events, _) = broadcast::channel(256);
        let sender = events.clone();
        let pump = tokio::spawn(async move {
            let mut known: HashSet<TargetId> = HashSet::new();
            loop {
                match raw.recv().await {
                    Ok(event) => match event.method.as_str() {
                        "Target.targetCreated" | "Target.attachedToTarget" => {
                            let info = &event.params["targetInfo"];
                            if info.get("type").and_then(Value::as_str) != Some("page") {
                                continue;
                            }
                            let Some(target_id) = info.get("targetId").and_then(Value::as_str) else {
                                continue;
                            };
                            let target = TargetId::from(target_id);
                            if known.insert(target.clone()) {
                                let opener = info.get("openerId").and_then(Value::as_str).map(TargetId::from);
                                let url = info.get("url").and_then(Value::as_str).unwrap_or("").to_string();
                                let _ = sender.send(BrowserEvent::TabOpened { target, opener, url });
                            }
                        }
                        "Target.targetDestroyed" => {
                            if let Some(target_id) = event.params.get("targetId").and_then(Value::as_str) {
                                let target = TargetId::from(target_id);
                                known.remove(&target);
                                let _ = sender.send(BrowserEvent::TabClosed { target });
                            }
                        }
                        _ => {}
                    },
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
            let _ = sender.send(BrowserEvent::Disconnected);
        });

        let info = DriverInfo {
            id: "cdp+ws".into(),
            name: "Chrome DevTools Protocol".into(),
            protocol: "cdp".into(),
            transport: "ws".into(),
            browser: product.replace('/', " "),
        };
        Ok(Arc::new(Self {
            info,
            endpoint,
            ws,
            events,
            process: Mutex::new(process),
            product,
            pump: pump.abort_handle(),
        }))
    }

    pub fn endpoint(&self) -> Option<&str> {
        self.endpoint.as_deref()
    }

    pub fn product(&self) -> &str {
        &self.product
    }

    pub fn pid(&self) -> Option<u32> {
        self.process.lock().unwrap().as_ref().and_then(ChromiumProcess::pid)
    }

    #[cfg(unix)]
    pub fn pgid(&self) -> Option<libc::pid_t> {
        self.process.lock().unwrap().as_ref().and_then(ChromiumProcess::pgid)
    }

    pub fn user_data_dir(&self) -> Option<std::path::PathBuf> {
        self.process
            .lock()
            .unwrap()
            .as_ref()
            .map(|p| p.user_data_dir().to_path_buf())
    }
}

impl Drop for CdpBrowserDriver {
    fn drop(&mut self) {
        self.pump.abort();
        self.ws.close();
    }
}

fn map_cdp_err(error: browse_cdp::CdpError) -> DriverError {
    match error {
        browse_cdp::CdpError::Disconnected => DriverError::Closed(CloseReason::BrowserDisconnected),
        browse_cdp::CdpError::TargetClosed => DriverError::Closed(CloseReason::Closed),
        browse_cdp::CdpError::Timeout(ms) => DriverError::Timeout(Duration::from_millis(ms)),
        browse_cdp::CdpError::Protocol(message) => DriverError::Protocol(message),
    }
}

#[async_trait]
impl BrowserDriver for CdpBrowserDriver {
    fn info(&self) -> &DriverInfo {
        &self.info
    }

    fn events(&self) -> broadcast::Receiver<BrowserEvent> {
        self.events.subscribe()
    }

    async fn open(&self, url: Option<&str>, opts: &TabOptions) -> DriverResult<TargetId> {
        let background = cfg!(target_os = "macos") && !opts.keep_visible;
        let created = self
            .ws
            .send(
                "Target.createTarget",
                json!({ "url": url.unwrap_or("about:blank"), "background": background }),
                None,
            )
            .await
            .map_err(map_cdp_err)?;
        created
            .get("targetId")
            .and_then(Value::as_str)
            .map(TargetId::from)
            .ok_or_else(|| DriverError::Protocol("Target.createTarget returned no targetId".into()))
    }

    async fn close(&self, target: &TargetId) -> DriverResult<()> {
        self.ws.unregister_tab(target);
        let closed = self
            .ws
            .send("Target.closeTarget", json!({ "targetId": target.as_str() }), None)
            .await;
        match closed {
            Ok(_) => Ok(()),
            Err(browse_cdp::CdpError::Protocol(message)) if message.contains("No target with given id") => Ok(()),
            Err(error) => Err(map_cdp_err(error)),
        }
    }

    async fn attach(&self, target: &TargetId) -> DriverResult<Arc<dyn TabDriver>> {
        let session_id = match self.ws.take_auto_attached_session(target) {
            Some(session_id) => session_id,
            None => {
                let attached = self
                    .ws
                    .send(
                        "Target.attachToTarget",
                        json!({ "targetId": target.as_str(), "flatten": true }),
                        None,
                    )
                    .await
                    .map_err(map_cdp_err)?;
                attached
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .ok_or_else(|| DriverError::Protocol("Target.attachToTarget returned no sessionId".into()))?
            }
        };
        let cdp: Arc<dyn Cdp> = self.ws.register_tab(target.clone(), session_id);
        Ok(CdpTabDriver::new(cdp))
    }

    async fn shutdown(&self) {
        self.ws.close();
    }

    async fn quit(&self) -> DriverResult<()> {
        let closed = tokio::time::timeout(CLOSE_TIMEOUT, self.ws.send("Browser.close", json!({}), None)).await;
        self.shutdown().await;
        let process = self.process.lock().unwrap().take();
        if let Some(process) = process {
            process.shutdown_graceful().await;
        }
        match closed {
            Ok(Ok(_)) | Ok(Err(browse_cdp::CdpError::Disconnected)) => Ok(()),
            Ok(Err(error)) => Err(map_cdp_err(error)),
            Err(_) => Err(DriverError::Timeout(CLOSE_TIMEOUT)),
        }
    }
}
