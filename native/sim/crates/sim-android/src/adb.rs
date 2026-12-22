use crate::error::AndroidSimError;
use std::net::{IpAddr, SocketAddr};

pub const DEFAULT_ADB_PORT: u16 = 5037;
pub const ANDROID_LOCAL_TMP_PREFIX: &str = "/data/local/tmp/";

pub fn validate_emulator_serial(serial: &str) -> Result<&str, AndroidSimError> {
    let Some(digits) = serial.strip_prefix("emulator-") else {
        return Err(AndroidSimError::InvalidEmulatorSerial(serial.to_string()));
    };
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return Err(AndroidSimError::InvalidEmulatorSerial(serial.to_string()));
    }
    Ok(serial)
}

pub fn filter_emulator_devices(devices_output: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in devices_output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("List of devices") {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(serial) = parts.next() else {
            continue;
        };
        let Some(state) = parts.next() else {
            continue;
        };
        if state == "device" && validate_emulator_serial(serial).is_ok() {
            out.push(serial.to_string());
        }
    }
    out
}

pub fn resolve_loopback_adb_socket(adb_server_socket: Option<&str>) -> Result<SocketAddr, AndroidSimError> {
    let raw = match adb_server_socket {
        Some(v) if !v.trim().is_empty() => v.trim(),
        _ => return Ok(SocketAddr::from(([127, 0, 0, 1], DEFAULT_ADB_PORT))),
    };
    let host_port = raw.strip_prefix("tcp:").unwrap_or(raw);
    if let Ok(addr) = host_port.parse::<SocketAddr>() {
        if addr.ip().is_loopback() {
            return Ok(addr);
        }
        return Err(AndroidSimError::NonLoopbackAdbSocket(raw.to_string()));
    }
    if let Some((host, port_str)) = host_port.rsplit_once(':') {
        let clean_host = host.trim_start_matches('[').trim_end_matches(']');
        if let Ok(port) = port_str.parse::<u16>() {
            if clean_host.eq_ignore_ascii_case("localhost") {
                return Ok(SocketAddr::from(([127, 0, 0, 1], port)));
            }
            if let Ok(ip) = clean_host.parse::<IpAddr>() && ip.is_loopback() {
                return Ok(SocketAddr::new(ip, port));
            }
        }
    }
    Err(AndroidSimError::NonLoopbackAdbSocket(raw.to_string()))
}

pub fn encode_adb_command(cmd: &str) -> Vec<u8> {
    let payload = cmd.as_bytes();
    let header = format!("{:04x}", payload.len());
    let mut out = Vec::with_capacity(4 + payload.len());
    out.extend_from_slice(header.as_bytes());
    out.extend_from_slice(payload);
    out
}

pub fn decode_adb_status_and_payload(bytes: &[u8]) -> Result<(&str, &[u8]), AndroidSimError> {
    if bytes.len() < 4 {
        return Err(AndroidSimError::AdbProtocol("truncated status".into()));
    }
    let status = std::str::from_utf8(&bytes[..4])
        .map_err(|_| AndroidSimError::AdbProtocol("non-utf8 status".into()))?;
    match status {
        "OKAY" => Ok(("OKAY", &bytes[4..])),
        "FAIL" => {
            if bytes.len() < 8 {
                return Err(AndroidSimError::AdbProtocol("FAIL without length".into()));
            }
            let len_str = std::str::from_utf8(&bytes[4..8])
                .map_err(|_| AndroidSimError::AdbProtocol("bad FAIL len".into()))?;
            let msg_len = usize::from_str_radix(len_str, 16)
                .map_err(|_| AndroidSimError::AdbProtocol("invalid FAIL hex len".into()))?;
            let end = 8usize.saturating_add(msg_len);
            if bytes.len() < end {
                return Err(AndroidSimError::AdbProtocol("truncated FAIL message".into()));
            }
            let msg = String::from_utf8_lossy(&bytes[8..end]);
            Err(AndroidSimError::AdbProtocol(msg.into_owned()))
        }
        other => Err(AndroidSimError::AdbProtocol(format!("unexpected status {other}"))),
    }
}

pub fn build_sync_send_header(remote_path: &str, mode: u32) -> Result<Vec<u8>, AndroidSimError> {
    if !remote_path.starts_with(ANDROID_LOCAL_TMP_PREFIX)
        || remote_path.contains("..")
        || remote_path.contains('\0')
    {
        return Err(AndroidSimError::UnsafeSyncPath(remote_path.to_string()));
    }
    let spec = format!("{remote_path},{mode}");
    let spec_bytes = spec.as_bytes();
    let len = u32::try_from(spec_bytes.len())
        .map_err(|_| AndroidSimError::UnsafeSyncPath("path too long".into()))?;
    let mut out = Vec::with_capacity(8 + spec_bytes.len());
    out.extend_from_slice(b"SEND");
    out.extend_from_slice(&len.to_le_bytes());
    out.extend_from_slice(spec_bytes);
    Ok(out)
}

pub fn build_shell_v2_command(shell_cmd: &str) -> Vec<u8> {
    encode_adb_command(&format!("shell,v2,raw:{shell_cmd}"))
}

pub fn build_localabstract_command(socket_name: &str) -> Vec<u8> {
    encode_adb_command(&format!("localabstract:{socket_name}"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ShellV2Packet {
    Stdin(Vec<u8>),
    Stdout(Vec<u8>),
    Stderr(Vec<u8>),
    Exit(u8),
}

pub fn encode_shell_v2_packet(pkt: &ShellV2Packet) -> Vec<u8> {
    let (id, payload): (u8, &[u8]) = match pkt {
        ShellV2Packet::Stdin(data) => (0, data),
        ShellV2Packet::Stdout(data) => (1, data),
        ShellV2Packet::Stderr(data) => (2, data),
        ShellV2Packet::Exit(code) => (3, std::slice::from_ref(code)),
    };
    let len = payload.len() as u32;
    let mut out = Vec::with_capacity(5 + payload.len());
    out.push(id);
    out.extend_from_slice(&len.to_le_bytes());
    out.extend_from_slice(payload);
    out
}

pub fn decode_shell_v2_packet(bytes: &[u8]) -> Result<(ShellV2Packet, usize), AndroidSimError> {
    if bytes.len() < 5 {
        return Err(AndroidSimError::AdbProtocol("truncated shell_v2 packet".into()));
    }
    let id = bytes[0];
    let len = u32::from_le_bytes([bytes[1], bytes[2], bytes[3], bytes[4]]) as usize;
    let total = 5usize.saturating_add(len);
    if bytes.len() < total {
        return Err(AndroidSimError::AdbProtocol("truncated shell_v2 payload".into()));
    }
    let payload = &bytes[5..total];
    let pkt = match id {
        0 => ShellV2Packet::Stdin(payload.to_vec()),
        1 => ShellV2Packet::Stdout(payload.to_vec()),
        2 => ShellV2Packet::Stderr(payload.to_vec()),
        3 => {
            if payload.is_empty() {
                return Err(AndroidSimError::AdbProtocol("missing exit code byte".into()));
            }
            ShellV2Packet::Exit(payload[0])
        }
        other => return Err(AndroidSimError::AdbProtocol(format!("unknown shell_v2 id {other}"))),
    };
    Ok((pkt, total))
}
