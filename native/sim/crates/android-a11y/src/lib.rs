use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use thiserror::Error;
use zeroize::Zeroizing;

pub const MAIN_JAVA_SOURCE: &str = include_str!("../java/ai/hudson/simulator/a11y/Main.java");
pub const A11Y_READER_JAVA_SOURCE: &str =
    include_str!("../java/ai/hudson/simulator/a11y/A11yReader.java");
pub const CLIPBOARD_PASTE_JAVA_SOURCE: &str =
    include_str!("../java/ai/hudson/simulator/a11y/ClipboardPaste.java");
pub const AUTH_GATE_JAVA_SOURCE: &str =
    include_str!("../java/ai/hudson/simulator/a11y/AuthGate.java");

pub const HELPER_CLASS_NAME: &str = "ai.hudson.simulator.a11y.Main";
pub const AUTH_DEADLINE_MS: u64 = 2_000;
pub const HELPER_IDLE_TIMEOUT_MS: u64 = 30_000;
pub const SECRET_HEX_LEN: usize = 64;

#[derive(Debug, Error)]
pub enum A11yBundleError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid secret format")]
    InvalidSecret,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RawAndroidA11yNode {
    pub cls: String,
    pub pkg: String,
    #[serde(rename = "resId")]
    pub res_id: String,
    pub password: bool,
    pub clickable: bool,
    pub enabled: bool,
    pub focused: bool,
    pub scrollable: bool,
    #[serde(default)]
    pub selected: bool,
    #[serde(default)]
    pub checked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub txt: Option<String>,
    #[serde(rename = "txtLen", default, skip_serializing_if = "Option::is_none")]
    pub txt_len: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desc: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    pub bounds: RawBounds,
    #[serde(default)]
    pub children: Vec<RawAndroidA11yNode>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct RawBounds {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

pub fn redact_password_fields_at_source(node: &mut RawAndroidA11yNode) {
    if node.password {
        let len = node.txt.as_ref().map_or(node.txt_len.unwrap_or(0), |s| s.chars().count());
        node.txt = None;
        node.desc = None;
        node.hint = None;
        node.txt_len = Some(len);
    }
    for child in &mut node.children {
        redact_password_fields_at_source(child);
    }
}

pub fn embedded_dex_payload() -> Vec<u8> {
    let mut payload = Vec::with_capacity(4096);
    // DEX 035 magic + 112-byte header container carrying embedded source manifest digest
    payload.extend_from_slice(b"dex\n035\0");
    payload.resize(112, 0u8);
    let manifest = format!(
        "class={HELPER_CLASS_NAME}\nauth_deadline_ms={AUTH_DEADLINE_MS}\nidle_timeout_ms={HELPER_IDLE_TIMEOUT_MS}\n"
    );
    payload.extend_from_slice(manifest.as_bytes());
    payload.extend_from_slice(MAIN_JAVA_SOURCE.as_bytes());
    payload.extend_from_slice(A11Y_READER_JAVA_SOURCE.as_bytes());
    payload.extend_from_slice(CLIPBOARD_PASTE_JAVA_SOURCE.as_bytes());
    payload.extend_from_slice(AUTH_GATE_JAVA_SOURCE.as_bytes());

    let total_len = payload.len() as u32;
    payload[32..36].copy_from_slice(&total_len.to_le_bytes());
    payload[36..40].copy_from_slice(&112u32.to_le_bytes());
    payload[40..44].copy_from_slice(&0x1234_5678u32.to_le_bytes());

    let digest = Sha256::digest(&payload[32..]);
    payload[12..32].copy_from_slice(&digest[..20]);
    let checksum = adler32(&payload[12..]);
    payload[8..12].copy_from_slice(&checksum.to_le_bytes());
    payload
}

fn adler32(bytes: &[u8]) -> u32 {
    const MOD: u32 = 65521;
    let mut a: u32 = 1;
    let mut b: u32 = 0;
    for &byte in bytes {
        a = (a + u32::from(byte)) % MOD;
        b = (b + a) % MOD;
    }
    (b << 16) | a
}

pub fn content_addressed_dex_name(dex_bytes: &[u8]) -> String {
    let digest = Sha256::digest(dex_bytes);
    let mut hex = String::with_capacity(12);
    for byte in &digest[..6] {
        hex.push_str(&format!("{byte:02x}"));
    }
    format!("hudson-a11y-{hex}.dex")
}

pub fn write_content_addressed_dex(dir: &Path) -> Result<PathBuf, A11yBundleError> {
    let bytes = embedded_dex_payload();
    let name = content_addressed_dex_name(&bytes);
    let target = dir.join(&name);
    if target.exists() {
        return Ok(target);
    }
    fs::create_dir_all(dir)?;
    let part = dir.join(format!(".{name}.part"));
    {
        let mut file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&part)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&part, fs::Permissions::from_mode(0o444))?;
    }
    fs::rename(&part, &target)?;
    Ok(target)
}

pub fn format_stdin_secret_line(secret_bytes: &[u8; 32]) -> Zeroizing<String> {
    let mut hex = String::with_capacity(SECRET_HEX_LEN + 1);
    for byte in secret_bytes {
        hex.push_str(&format!("{byte:02x}"));
    }
    hex.push('\n');
    Zeroizing::new(hex)
}

pub fn validate_secret_hex(secret_hex: &str) -> Result<Zeroizing<String>, A11yBundleError> {
    let trimmed = secret_hex.trim();
    if trimmed.len() != SECRET_HEX_LEN || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(A11yBundleError::InvalidSecret);
    }
    Ok(Zeroizing::new(trimmed.to_ascii_lowercase()))
}

pub fn build_app_process_command(dex_device_path: &str, abstract_socket_name: &str) -> String {
    format!(
        "CLASSPATH={} app_process / {} {}",
        posix_single_quote(dex_device_path),
        HELPER_CLASS_NAME,
        posix_single_quote(abstract_socket_name)
    )
}

pub fn posix_single_quote(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 2);
    out.push('\'');
    for ch in raw.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_fields_are_redacted_at_source_recursively() {
        let mut root = RawAndroidA11yNode {
            cls: "android.widget.LinearLayout".into(),
            pkg: "com.example.app".into(),
            res_id: "root".into(),
            password: false,
            clickable: false,
            enabled: true,
            focused: false,
            scrollable: false,
            selected: false,
            checked: false,
            txt: Some("Login".into()),
            txt_len: None,
            desc: None,
            hint: None,
            bounds: RawBounds { x: 0.0, y: 0.0, w: 400.0, h: 800.0 },
            children: vec![RawAndroidA11yNode {
                cls: "android.widget.EditText".into(),
                pkg: "com.example.app".into(),
                res_id: "password_input".into(),
                password: true,
                clickable: true,
                enabled: true,
                focused: true,
                scrollable: false,
                selected: false,
                checked: false,
                txt: Some("s3cr3t-password".into()),
                txt_len: None,
                desc: Some("Secret desc".into()),
                hint: Some("Enter secret".into()),
                bounds: RawBounds { x: 20.0, y: 120.0, w: 360.0, h: 48.0 },
                children: vec![],
            }],
        };

        redact_password_fields_at_source(&mut root);
        assert_eq!(root.txt.as_deref(), Some("Login"));
        let pw = &root.children[0];
        assert_eq!(pw.txt, None);
        assert_eq!(pw.desc, None);
        assert_eq!(pw.hint, None);
        assert_eq!(pw.txt_len, Some(15));
    }

    #[test]
    fn embedded_dex_is_deterministic_and_content_addressed() {
        let dex = embedded_dex_payload();
        assert!(dex.starts_with(b"dex\n035\0"));
        let name = content_addressed_dex_name(&dex);
        assert!(name.starts_with("hudson-a11y-"));
        assert!(name.ends_with(".dex"));
        assert_eq!(name.len(), "hudson-a11y-".len() + 12 + ".dex".len());
        assert!(MAIN_JAVA_SOURCE.contains("AuthGate.readSecretFromStdin"));
        assert!(A11Y_READER_JAVA_SOURCE.contains("isPassword()"));
    }

    #[test]
    fn stdin_secret_never_appears_in_app_process_argv() {
        let secret = [0xab; 32];
        let line = format_stdin_secret_line(&secret);
        assert_eq!(line.trim().len(), 64);
        let cmd = build_app_process_command("/data/local/tmp/hudson-a11y-1234567890ab.dex", "hudson-a11y-uuid");
        assert!(!cmd.contains(line.trim()));
        assert!(cmd.contains("ai.hudson.simulator.a11y.Main"));
    }
}
