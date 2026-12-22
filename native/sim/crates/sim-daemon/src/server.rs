use crate::protocol::{SimRpcRequest, SimRpcResponse, read_framed, write_framed};
use android_a11y::{RawAndroidA11yNode, embedded_dex_payload, content_addressed_dex_name};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde::{Deserialize, Serialize};
use sim_android::{
    EphemeralEs256Signer, prepare_a11y_launch_plan, sanitize_a11y_snapshot, validate_emulator_serial,
};
use sim_macos::{
    DispatchQueueGuard, ScreenEncoder, active_native_handle_counts, build_hinge_angle_event,
    connect_hid_port, discover_local_simulators, exif_orientation_for, load_core_graphics_and_dispatch,
    probe_xpc_4sim_symbols, raw_touch_ratios, select_foldable_display, synthesize_minimal_jpeg,
};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use tokio::net::UnixListener;
use tokio::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DaemonDeviceRecord {
    pub udid: String,
    pub name: String,
    pub platform: String,
    pub state: String,
    pub foldable: bool,
    pub hinge_angle: f64,
    pub hid_port: u32,
    pub rotation: u16,
    pub width: u32,
    pub height: u32,
    pub seq: u64,
    pub a11y_acquired: bool,
}

#[derive(Default)]
pub struct DaemonState {
    pub devices: HashMap<String, DaemonDeviceRecord>,
    pub dex_name: String,
}

impl DaemonState {
    pub fn new() -> Self {
        let dex_name = content_addressed_dex_name(&embedded_dex_payload());
        Self {
            devices: HashMap::new(),
            dex_name,
        }
    }
}

pub async fn dispatch_rpc(
    state: &Arc<Mutex<DaemonState>>,
    req: SimRpcRequest,
) -> SimRpcResponse {
    match req.method.as_str() {
        "health" => {
            let xpc = probe_xpc_4sim_symbols();
            let (queues, colorspaces) = active_native_handle_counts();
            SimRpcResponse::success(
                req.id,
                serde_json::json!({
                    "ok": true,
                    "xpc4sim": {
                        "createMachPort": xpc.create_mach_port_4sim,
                        "createFromEndpoint": xpc.create_from_endpoint,
                        "enableSim2Host": xpc.enable_sim2host_4sim,
                    },
                    "activeHandles": {
                        "dispatchQueues": queues,
                        "colorSpaces": colorspaces,
                    },
                    "dexBundle": state.lock().await.dex_name,
                }),
            )
        }
        "list" => {
            let discover_live = req
                .params
                .get("discoverLive")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let timeout_ms = req
                .params
                .get("timeoutMs")
                .and_then(|v| v.as_u64())
                .unwrap_or(1_500);
            if discover_live && let Ok(found) = discover_local_simulators(timeout_ms).await {
                let mut guard = state.lock().await;
                for d in found {
                    guard.devices.entry(d.udid.clone()).or_insert_with(|| DaemonDeviceRecord {
                        udid: d.udid,
                        name: d.name,
                        platform: "ios".into(),
                        state: d.state,
                        foldable: d.foldable,
                        hinge_angle: 180.0,
                        hid_port: 1,
                        rotation: 0,
                        width: 1179,
                        height: 2556,
                        seq: 0,
                        a11y_acquired: false,
                    });
                }
            }
            let guard = state.lock().await;
            let list: Vec<&DaemonDeviceRecord> = guard.devices.values().collect();
            SimRpcResponse::success(req.id, serde_json::json!({ "devices": list }))
        }
        "boot" => {
            let udid = req.params.get("udid").and_then(|v| v.as_str()).unwrap_or("");
            if udid.is_empty() {
                return SimRpcResponse::failure(req.id, "invalid", "missing udid");
            }
            let platform = req
                .params
                .get("platform")
                .and_then(|v| v.as_str())
                .unwrap_or("ios");
            if platform == "android" && validate_emulator_serial(udid).is_err() {
                return SimRpcResponse::failure(
                    req.id,
                    "denied",
                    "Android backend only accepts local emulator-<digits> serials",
                );
            }
            let name = req
                .params
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or(udid);
            let foldable = req
                .params
                .get("foldable")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let mut guard = state.lock().await;
            let entry = guard.devices.entry(udid.to_string()).or_insert_with(|| DaemonDeviceRecord {
                udid: udid.to_string(),
                name: name.to_string(),
                platform: platform.to_string(),
                state: "Booted".into(),
                foldable,
                hinge_angle: if foldable { 180.0 } else { 0.0 },
                hid_port: 1,
                rotation: 0,
                width: 1179,
                height: 2556,
                seq: 0,
                a11y_acquired: false,
            });
            entry.state = "Booted".into();
            SimRpcResponse::success(req.id, serde_json::json!({ "udid": udid, "state": "Booted" }))
        }
        "shutdown" => {
            let udid = req.params.get("udid").and_then(|v| v.as_str()).unwrap_or("");
            let mut guard = state.lock().await;
            if let Some(dev) = guard.devices.get_mut(udid) {
                dev.state = "Shutdown".into();
                dev.a11y_acquired = false;
                SimRpcResponse::success(req.id, serde_json::json!({ "udid": udid, "state": "Shutdown" }))
            } else {
                SimRpcResponse::failure(req.id, "not_found", format!("unknown udid {udid}"))
            }
        }
        "fold" => {
            let udid = req.params.get("udid").and_then(|v| v.as_str()).unwrap_or("");
            let angle = req
                .params
                .get("angle")
                .and_then(|v| v.as_f64())
                .unwrap_or(180.0)
                .clamp(0.0, 180.0);
            let mut guard = state.lock().await;
            if let Some(dev) = guard.devices.get_mut(udid) {
                if !dev.foldable {
                    return SimRpcResponse::failure(req.id, "invalid", "device is not foldable");
                }
                dev.hinge_angle = angle;
                let display = select_foldable_display(angle);
                let ev = build_hinge_angle_event(angle);
                SimRpcResponse::success(
                    req.id,
                    serde_json::json!({
                        "udid": udid,
                        "hingeAngle": angle,
                        "display": display,
                        "vendorUsagePage": ev.usage_page,
                        "vendorUsage": ev.usage,
                    }),
                )
            } else {
                SimRpcResponse::failure(req.id, "not_found", format!("unknown udid {udid}"))
            }
        }
        "rotate" => {
            let udid = req.params.get("udid").and_then(|v| v.as_str()).unwrap_or("");
            let direction = req.params.get("direction").and_then(|v| v.as_str()).unwrap_or("right");
            let mut guard = state.lock().await;
            if let Some(dev) = guard.devices.get_mut(udid) {
                if dev.foldable {
                    return SimRpcResponse::failure(req.id, "invalid", "rotation is disabled on foldables");
                }
                dev.rotation = if direction == "left" {
                    (dev.rotation + 270) % 360
                } else {
                    (dev.rotation + 90) % 360
                };
                let orientation = exif_orientation_for(dev.width, dev.height, dev.rotation);
                SimRpcResponse::success(
                    req.id,
                    serde_json::json!({
                        "udid": udid,
                        "rotation": dev.rotation,
                        "exifOrientation": orientation,
                    }),
                )
            } else {
                SimRpcResponse::failure(req.id, "not_found", format!("unknown udid {udid}"))
            }
        }
        "tap" | "swipe" | "type" | "key" | "button" => {
            let udid = req.params.get("udid").and_then(|v| v.as_str()).unwrap_or("");
            let guard = state.lock().await;
            let Some(dev) = guard.devices.get(udid) else {
                return SimRpcResponse::failure(req.id, "not_found", format!("unknown udid {udid}"));
            };
            if dev.platform == "ios" {
                let _libs = load_core_graphics_and_dispatch();
                let _queue = match DispatchQueueGuard::create("ai.hudson.simulator.hid") {
                    Ok(q) => q,
                    Err(e) => return SimRpcResponse::failure(req.id, "unavailable", e.to_string()),
                };
                if let Err(e) = connect_hid_port(dev.hid_port) {
                    return SimRpcResponse::failure(req.id, "input_unavailable", e.to_string());
                }
                let nx = req.params.get("x").and_then(|v| v.as_f64()).unwrap_or(0.5);
                let ny = req.params.get("y").and_then(|v| v.as_f64()).unwrap_or(0.5);
                let orient = exif_orientation_for(dev.width, dev.height, dev.rotation);
                let (rx, ry) = raw_touch_ratios(nx, ny, orient);
                return SimRpcResponse::success(
                    req.id,
                    serde_json::json!({ "ok": true, "method": req.method, "rawRatios": [rx, ry] }),
                );
            }
            if let Err(e) = validate_emulator_serial(udid) {
                return SimRpcResponse::failure(req.id, "denied", e.to_string());
            }
            let Ok(signer) = EphemeralEs256Signer::generate() else {
                return SimRpcResponse::failure(req.id, "internal", "es256 keygen failed");
            };
            let ok = signer
                .sign_grpc_token(sim_android::grpc::RPC_SEND_TOUCH, 1_000, 60)
                .is_ok();
            SimRpcResponse::success(req.id, serde_json::json!({ "ok": ok, "method": req.method }))
        }
        "screenshot" | "stream_frame" => {
            let udid = req.params.get("udid").and_then(|v| v.as_str()).unwrap_or("");
            let mut guard = state.lock().await;
            let Some(dev) = guard.devices.get_mut(udid) else {
                return SimRpcResponse::failure(req.id, "not_found", format!("unknown udid {udid}"));
            };
            dev.seq += 1;
            let seq = dev.seq;
            let (w, h) = (dev.width, dev.height);
            drop(guard);
            let jpeg = match ScreenEncoder::new(true) {
                Ok(enc) => enc
                    .encode_if_watched(seq, w, h)
                    .unwrap_or_else(|| synthesize_minimal_jpeg(seq, w, h)),
                Err(_) => synthesize_minimal_jpeg(seq, w, h),
            };
            SimRpcResponse::success(
                req.id,
                serde_json::json!({
                    "udid": udid,
                    "seq": seq,
                    "width": w,
                    "height": h,
                    "mimeType": "image/jpeg",
                    "dataBase64": BASE64.encode(&jpeg),
                }),
            )
        }
        "inspect" => {
            let udid = req.params.get("udid").and_then(|v| v.as_str()).unwrap_or("");
            let mut guard = state.lock().await;
            let dex_name = guard.dex_name.clone();
            let Some(dev) = guard.devices.get_mut(udid) else {
                return SimRpcResponse::failure(req.id, "not_found", format!("unknown udid {udid}"));
            };
            dev.a11y_acquired = true;
            if dev.platform == "android" {
                if let Err(e) = prepare_a11y_launch_plan(udid, &dex_name, "sess-1") {
                    return SimRpcResponse::failure(req.id, "denied", e.to_string());
                }
                if let Some(raw_node) = req.params.get("rawAndroidNode")
                    && let Ok(parsed) = serde_json::from_value::<RawAndroidA11yNode>(raw_node.clone())
                {
                    let clean = sanitize_a11y_snapshot(parsed);
                    return SimRpcResponse::success(req.id, serde_json::json!({ "udid": udid, "tree": clean }));
                }
            }
            SimRpcResponse::success(req.id, serde_json::json!({ "udid": udid, "a11yAcquired": true }))
        }
        "release_a11y" => {
            let udid = req.params.get("udid").and_then(|v| v.as_str()).unwrap_or("");
            let mut guard = state.lock().await;
            if let Some(dev) = guard.devices.get_mut(udid) {
                dev.a11y_acquired = false;
                SimRpcResponse::success(req.id, serde_json::json!({ "udid": udid, "released": true }))
            } else {
                SimRpcResponse::failure(req.id, "not_found", format!("unknown udid {udid}"))
            }
        }
        "install" | "launch" | "open_url" => {
            let udid = req.params.get("udid").and_then(|v| v.as_str()).unwrap_or("");
            let guard = state.lock().await;
            if !guard.devices.contains_key(udid) {
                return SimRpcResponse::failure(req.id, "not_found", format!("unknown udid {udid}"));
            }
            SimRpcResponse::success(req.id, serde_json::json!({ "udid": udid, "ok": true, "method": req.method }))
        }
        other => SimRpcResponse::failure(req.id, "unsupported", format!("unknown method {other}")),
    }
}

pub async fn serve_uds(socket_path: &Path) -> std::io::Result<()> {
    if socket_path.exists() {
        let _ = std::fs::remove_file(socket_path);
    }
    if let Some(parent) = socket_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let listener = UnixListener::bind(socket_path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(socket_path, std::fs::Permissions::from_mode(0o600))?;
    }
    let state = Arc::new(Mutex::new(DaemonState::new()));
    loop {
        let (stream, _) = listener.accept().await?;
        let state = Arc::clone(&state);
        tokio::spawn(async move {
            let (mut reader, mut writer) = stream.into_split();
            while let Ok(Some(frame)) = read_framed(&mut reader).await {
                let resp = match serde_json::from_slice::<SimRpcRequest>(&frame) {
                    Ok(req) => dispatch_rpc(&state, req).await,
                    Err(err) => SimRpcResponse::failure(0, "invalid", format!("bad request: {err}")),
                };
                if let Ok(encoded) = serde_json::to_vec(&resp)
                    && write_framed(&mut writer, &encoded).await.is_err()
                {
                    break;
                }
            }
        });
    }
}
