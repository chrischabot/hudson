use crate::error::AndroidSimError;
use serde::{Deserialize, Serialize};
use std::fmt;
use zeroize::Zeroizing;

pub const MAX_GRPC_MESSAGE_BYTES: usize = 32 * 1024 * 1024;
pub const EMULATOR_CONTROLLER_SERVICE: &str = "/android.emulation.control.EmulatorController";

pub const RPC_GET_STATUS: &str = "/android.emulation.control.EmulatorController/getStatus";
pub const RPC_GET_SCREENSHOT: &str = "/android.emulation.control.EmulatorController/getScreenshot";
pub const RPC_STREAM_SCREENSHOT: &str =
    "/android.emulation.control.EmulatorController/streamScreenshot";
pub const RPC_SEND_TOUCH: &str = "/android.emulation.control.EmulatorController/sendTouch";
pub const RPC_SEND_MOUSE: &str = "/android.emulation.control.EmulatorController/sendMouse";
pub const RPC_SEND_KEY: &str = "/android.emulation.control.EmulatorController/sendKey";
pub const RPC_SET_PHYSICAL_MODEL: &str =
    "/android.emulation.control.EmulatorController/setPhysicalModel";
pub const RPC_GET_PHYSICAL_MODEL: &str =
    "/android.emulation.control.EmulatorController/getPhysicalModel";

pub const EMULATOR_CONTROLLER_RPCS: [&str; 8] = [
    RPC_GET_STATUS,
    RPC_GET_SCREENSHOT,
    RPC_STREAM_SCREENSHOT,
    RPC_SEND_TOUCH,
    RPC_SEND_MOUSE,
    RPC_SEND_KEY,
    RPC_SET_PHYSICAL_MODEL,
    RPC_GET_PHYSICAL_MODEL,
];

#[derive(Clone)]
pub struct RedactedBearerToken(Zeroizing<String>);

impl RedactedBearerToken {
    pub fn new(token: impl Into<String>) -> Self {
        Self(Zeroizing::new(token.into()))
    }

    pub fn authorization_header(&self) -> Zeroizing<String> {
        Zeroizing::new(format!("Bearer {}", self.0.as_str()))
    }
}

impl fmt::Debug for RedactedBearerToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("RedactedBearerToken([REDACTED])")
    }
}

impl fmt::Display for RedactedBearerToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EmulatorStatus {
    pub booted: bool,
    pub avd_name: String,
    pub api_level: u32,
}

pub fn verify_avd_identity(expected_avd: &str, status: &EmulatorStatus) -> Result<(), AndroidSimError> {
    if !expected_avd.is_empty() && status.avd_name != expected_avd {
        return Err(AndroidSimError::PortReuse {
            expected: expected_avd.to_string(),
            actual: status.avd_name.clone(),
        });
    }
    Ok(())
}

pub fn build_emulator_endpoint(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

pub fn encode_grpc_frame(payload: &[u8]) -> Result<Vec<u8>, AndroidSimError> {
    if payload.len() > MAX_GRPC_MESSAGE_BYTES {
        return Err(AndroidSimError::GrpcProtocol(format!(
            "message exceeds {} bytes",
            MAX_GRPC_MESSAGE_BYTES
        )));
    }
    let len = payload.len() as u32;
    let mut out = Vec::with_capacity(5 + payload.len());
    out.push(0);
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(payload);
    Ok(out)
}

pub fn decode_grpc_frame(frame: &[u8]) -> Result<(&[u8], usize), AndroidSimError> {
    if frame.len() < 5 {
        return Err(AndroidSimError::GrpcProtocol("truncated grpc frame prefix".into()));
    }
    let compressed = frame[0];
    if compressed != 0 {
        return Err(AndroidSimError::GrpcProtocol("unexpected compressed grpc frame".into()));
    }
    let len = u32::from_be_bytes([frame[1], frame[2], frame[3], frame[4]]) as usize;
    if len > MAX_GRPC_MESSAGE_BYTES {
        return Err(AndroidSimError::GrpcProtocol("grpc frame exceeds 32 MiB limit".into()));
    }
    let total = 5usize.saturating_add(len);
    if frame.len() < total {
        return Err(AndroidSimError::GrpcProtocol("incomplete grpc frame payload".into()));
    }
    Ok((&frame[5..total], total))
}

pub fn encode_hinge_angle_parameter(angle_deg: f32) -> Vec<u8> {
    let clamped = angle_deg.clamp(0.0, 180.0);
    // PhysicalModelValue { target: HINGE_ANGLE0 (10), value: ParameterValue { data: [angle] } }
    let mut inner = Vec::with_capacity(6);
    inner.push(0x0a);
    inner.push(0x04);
    inner.extend_from_slice(&clamped.to_le_bytes());

    let mut out = Vec::with_capacity(4 + inner.len());
    out.push(0x08);
    out.push(10);
    out.push(0x12);
    out.push(inner.len() as u8);
    out.extend_from_slice(&inner);
    out
}
