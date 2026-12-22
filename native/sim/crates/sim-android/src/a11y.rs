use android_a11y::{
    RawAndroidA11yNode, build_app_process_command, format_stdin_secret_line,
    redact_password_fields_at_source,
};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct A11yLaunchPlan {
    pub serial: String,
    pub dex_device_path: String,
    pub abstract_socket: String,
    pub app_process_cmd: String,
    #[serde(skip)]
    pub stdin_secret: Zeroizing<String>,
}

pub fn prepare_a11y_launch_plan(
    serial: &str,
    dex_name: &str,
    session_uuid: &str,
) -> Result<A11yLaunchPlan, crate::error::AndroidSimError> {
    crate::adb::validate_emulator_serial(serial)?;
    let mut raw_secret = [0u8; 32];
    getrandom::fill(&mut raw_secret)
        .map_err(|e| crate::error::AndroidSimError::AdbProtocol(format!("rng failed: {e}")))?;
    let stdin_secret = format_stdin_secret_line(&raw_secret);
    raw_secret.fill(0);
    let dex_device_path = format!("/data/local/tmp/{dex_name}");
    let abstract_socket = format!("hudson-a11y-{session_uuid}");
    let app_process_cmd = build_app_process_command(&dex_device_path, &abstract_socket);
    Ok(A11yLaunchPlan {
        serial: serial.to_string(),
        dex_device_path,
        abstract_socket,
        app_process_cmd,
        stdin_secret,
    })
}

pub fn sanitize_a11y_snapshot(mut root: RawAndroidA11yNode) -> RawAndroidA11yNode {
    redact_password_fields_at_source(&mut root);
    root
}
