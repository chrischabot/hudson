// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/rust/crates/browse/src/relay.rs
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.

use std::path::Path;
use std::time::Duration;

use anyhow::{anyhow, bail};
use browse_core::{ToolCallRequest, ToolOutput, ToolSpec};
use serde_json::Value;

use crate::http;

pub fn local_tools() -> Vec<std::sync::Arc<dyn browse_core::Tool>> {
    let mut tools = browse_relay::tools();
    tools.extend(browse_page::tools());
    tools.extend(browse_capture::tools());
    let execute = browse_script::tools(&tools);
    tools.extend(execute);
    tools
}

pub fn local_specs() -> Vec<ToolSpec> {
    local_tools().iter().map(|tool| tool.spec()).collect()
}

fn read_token(data_dir: &Path) -> Option<String> {
    let paths = browse_relay::paths::Paths::rooted(data_dir.to_path_buf());
    std::fs::read_to_string(paths.relay_token())
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

fn send(
    socket: &Path,
    data_dir: &Path,
    method: &str,
    path: &str,
    body: Option<&[u8]>,
    timeout: Option<Duration>,
) -> anyhow::Result<Value> {
    let token = read_token(data_dir)
        .ok_or_else(|| anyhow!("missing relay-token in {}", data_dir.display()))?;
    let auth = format!("Bearer {token}");
    let pid = std::process::id().to_string();
    let headers = [
        ("Authorization", auth.as_str()),
        ("OpenCode-Browser-Client-Pid", pid.as_str()),
    ];
    let response = http::request_unix(socket, method, path, &headers, body, timeout)
        .map_err(|error| anyhow!("relay request to {} failed: {error}", socket.display()))?;
    let value: Value = serde_json::from_slice(&response.body).unwrap_or(Value::Null);
    if !(200..300).contains(&response.status) {
        let message = value
            .get("error")
            .and_then(|e| e.get("message").or(Some(e)))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| String::from_utf8_lossy(&response.body).into_owned());
        bail!("relay answered {}: {}", response.status, message.trim());
    }
    Ok(value)
}

pub fn specs(socket: Option<&Path>, data_dir: Option<&Path>) -> Vec<ToolSpec> {
    if let (Some(socket), Some(data_dir)) = (socket, data_dir)
        && let Ok(value) = send(socket, data_dir, "GET", "/tools", None, Some(Duration::from_secs(10)))
        && let Ok(specs) = serde_json::from_value::<Vec<ToolSpec>>(value)
    {
        return specs;
    }
    browse_relay::surface::labs(browse_relay::surface::tools(None, local_specs()), |_| false)
}

pub fn call(socket: &Path, data_dir: &Path, request: &ToolCallRequest) -> anyhow::Result<ToolOutput> {
    let body = serde_json::to_vec(request)?;
    let value = send(socket, data_dir, "POST", "/tools/call", Some(&body), None)?;
    Ok(serde_json::from_value(value)?)
}
