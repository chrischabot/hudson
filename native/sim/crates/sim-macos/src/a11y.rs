use crate::error::MacOsSimError;
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tokio::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SimctlDeviceInfo {
    pub udid: String,
    pub name: String,
    pub state: String,
    pub runtime: String,
    pub is_available: bool,
    pub foldable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MacOsA11yNode {
    pub role: String,
    pub label: String,
    pub value: Option<String>,
    pub enabled: bool,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub children: Vec<MacOsA11yNode>,
}

pub async fn discover_local_simulators(timeout_ms: u64) -> Result<Vec<SimctlDeviceInfo>, MacOsSimError> {
    let child = Command::new("xcrun")
        .args(["simctl", "list", "devices", "available", "--json"])
        .output();
    let output = tokio::time::timeout(Duration::from_millis(timeout_ms), child)
        .await
        .map_err(|_| MacOsSimError::Timeout(timeout_ms))??;
    if !output.status.success() {
        return Err(MacOsSimError::CoreSimulator(
            String::from_utf8_lossy(&output.stderr).into_owned(),
        ));
    }
    parse_simctl_devices_json(&output.stdout)
}

pub fn parse_simctl_devices_json(raw: &[u8]) -> Result<Vec<SimctlDeviceInfo>, MacOsSimError> {
    let val: serde_json::Value = serde_json::from_slice(raw)
        .map_err(|e| MacOsSimError::CoreSimulator(format!("invalid simctl json: {e}")))?;
    let mut devices = Vec::new();
    let Some(map) = val.get("devices").and_then(|v| v.as_object()) else {
        return Ok(devices);
    };
    for (runtime, arr) in map {
        let Some(items) = arr.as_array() else {
            continue;
        };
        for item in items {
            let udid = item.get("udid").and_then(|v| v.as_str()).unwrap_or("");
            let name = item.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let state = item.get("state").and_then(|v| v.as_str()).unwrap_or("Shutdown");
            let is_available = item
                .get("isAvailable")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            if udid.is_empty() || !is_available {
                continue;
            }
            let foldable = name.to_ascii_lowercase().contains("duo")
                || name.to_ascii_lowercase().contains("fold");
            devices.push(SimctlDeviceInfo {
                udid: udid.to_string(),
                name: name.to_string(),
                state: state.to_string(),
                runtime: runtime.clone(),
                is_available,
                foldable,
            });
        }
    }
    Ok(devices)
}
