#![cfg(unix)]

use std::io::BufRead as _;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpStream, UnixStream};

static NEXT_ID: AtomicUsize = AtomicUsize::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("{prefix}{id}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct ChildGuard(Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

async fn unix_http(
    socket: &Path,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<&str>,
) -> (u16, String) {
    let mut stream = UnixStream::connect(socket).await.unwrap();
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n");
    if let Some(token) = token {
        req.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    let payload = body.unwrap_or("");
    if method != "GET" {
        req.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            payload.len()
        ));
    }
    req.push_str("\r\n");
    req.push_str(payload);
    stream.write_all(req.as_bytes()).await.unwrap();
    read_http(stream).await
}

async fn tcp_http(
    port: u16,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<&str>,
) -> (u16, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n"
    );
    if let Some(token) = token {
        req.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    let payload = body.unwrap_or("");
    if method != "GET" {
        req.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            payload.len()
        ));
    }
    req.push_str("\r\n");
    req.push_str(payload);
    stream.write_all(req.as_bytes()).await.unwrap();
    read_http(stream).await
}

async fn read_http<S: tokio::io::AsyncRead + Unpin>(stream: S) -> (u16, String) {
    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    reader.read_line(&mut status_line).await.unwrap();
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    let mut content_length: Option<usize> = None;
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
            content_length = v.trim().parse().ok();
        }
    }
    let mut buf = Vec::new();
    if let Some(len) = content_length {
        buf.resize(len, 0);
        reader.read_exact(&mut buf).await.unwrap();
    } else {
        reader.read_to_end(&mut buf).await.unwrap();
    }
    (status, String::from_utf8_lossy(&buf).into_owned())
}

#[test]
fn cli_surface_excludes_removed_commands_and_requires_serve_flags() {
    let bin = env!("CARGO_BIN_EXE_hudson-browse");

    let help = Command::new(bin).arg("--help").output().unwrap();
    assert!(help.status.success());

    let ver = Command::new(bin).arg("version").output().unwrap();
    assert!(ver.status.success());
    assert!(!String::from_utf8_lossy(&ver.stdout).trim().is_empty());

    let tools = Command::new(bin).arg("tools").output().unwrap();
    assert!(tools.status.success());
    let tools_out = String::from_utf8_lossy(&tools.stdout);
    assert!(tools_out.contains("navigate"), "{tools_out}");
    assert!(!tools_out.contains("fill-secret") && !tools_out.contains("fill_secret"), "{tools_out}");

    for removed in ["update", "install", "uninstall", "set"] {
        let out = Command::new(bin).arg(removed).output().unwrap();
        assert_eq!(out.status.code(), Some(2), "{removed} should exit 2");
    }

    let missing_flags = Command::new(bin)
        .arg("serve")
        .env_remove("HUDSON_BROWSE_SOCKET")
        .env_remove("HUDSON_BROWSE_DATA_DIR")
        .output()
        .unwrap();
    assert_eq!(missing_flags.status.code(), Some(2));
}

#[tokio::test]
async fn uds_serve_pins_data_dir_enforces_0600_and_isolates_extension_port() {
    let bin = env!("CARGO_BIN_EXE_hudson-browse");
    let scratch = TempDir::new("hb");
    let fake_home = scratch.0.join("h");
    let data_dir = scratch.0.join("d");
    let socket_path = scratch.0.join("b.sock");
    std::fs::create_dir_all(&fake_home).unwrap();

    let child = Command::new(bin)
        .args([
            "serve",
            "--socket",
            socket_path.to_str().unwrap(),
            "--data-dir",
            data_dir.to_str().unwrap(),
            "--extension-port",
            "0",
        ])
        .env("HOME", &fake_home)
        .env("XDG_DATA_HOME", fake_home.join(".local/share"))
        .env("XDG_CONFIG_HOME", fake_home.join(".config"))
        .env("XDG_STATE_HOME", fake_home.join(".local/state"))
        .env("XDG_CACHE_HOME", fake_home.join(".cache"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut guard = ChildGuard(child);

    let stderr = guard.0.stderr.take().unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    std::thread::spawn(move || {
        let mut reader = std::io::BufReader::new(stderr);
        let mut line = String::new();
        while reader.read_line(&mut line).unwrap_or(0) > 0 {
            let _ = tx.send(line.clone());
            line.clear();
        }
    });

    let mut ext_port: Option<u16> = None;
    let mut stderr_log = String::new();
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        while let Ok(line) = rx.try_recv() {
            stderr_log.push_str(&line);
            if let Some(addr) = line.split("http://127.0.0.1:").nth(1)
                && let Ok(port) = addr.trim().parse::<u16>()
            {
                ext_port = Some(port);
            }
        }
        if socket_path.exists() && data_dir.join("relay-token").exists() && ext_port.is_some() {
            break;
        }
        if let Some(status) = guard.0.try_wait().unwrap() {
            panic!("server exited early with {status}; stderr:\n{stderr_log}");
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    assert!(socket_path.exists(), "unix socket was not created; stderr:\n{stderr_log}");
    let mode = std::fs::metadata(&socket_path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600, "socket permissions must be 0o600, got {mode:o}");

    let token = std::fs::read_to_string(data_dir.join("relay-token"))
        .unwrap()
        .trim()
        .to_owned();
    assert!(!token.is_empty());

    let (status, ver_body) = unix_http(&socket_path, "GET", "/version", None, None).await;
    assert_eq!(status, 200, "{ver_body}");
    let ver_json: serde_json::Value = serde_json::from_str(&ver_body).unwrap();
    assert_eq!(ver_json["runtime"], "rust");

    let (unauth_status, _) = unix_http(&socket_path, "GET", "/tools", None, None).await;
    assert_eq!(unauth_status, 401);

    let (tools_status, tools_body) =
        unix_http(&socket_path, "GET", "/tools", Some(&token), None).await;
    assert_eq!(tools_status, 200, "{tools_body}");
    let tools_json: serde_json::Value = serde_json::from_str(&tools_body).unwrap();
    assert!(tools_json.as_array().is_some_and(|a| !a.is_empty()));
    assert!(
        !tools_body.contains("fill-secret") && !tools_body.contains("fill_secret"),
        "/tools must never expose fill-secret: {tools_body}"
    );
    let (call_secret_status, _) = unix_http(
        &socket_path,
        "POST",
        "/tools/call",
        Some(&token),
        Some(r#"{"name":"fill-secret","arguments":{}}"#),
    )
    .await;
    assert_eq!(call_secret_status, 404);

    let cli_tools = Command::new(bin)
        .args([
            "tools",
            "--socket",
            socket_path.to_str().unwrap(),
            "--data-dir",
            data_dir.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(cli_tools.status.success());
    assert!(String::from_utf8_lossy(&cli_tools.stdout).contains("navigate"));

    let ext_port = ext_port.expect("extension port printed on stderr");
    let (ext_ver_status, _) = tcp_http(ext_port, "GET", "/version", None, None).await;
    assert_eq!(ext_ver_status, 200);

    for blocked in ["/tools", "/drivers/connect", "/shutdown", "/extension/status", "/tabs/1/stream", "/internal/fill-secret"] {
        let method = if matches!(blocked, "/tools" | "/extension/status" | "/tabs/1/stream") {
            "GET"
        } else {
            "POST"
        };
        let (st, body) = tcp_http(
            ext_port,
            method,
            blocked,
            Some(&token),
            if method == "POST" { Some("{}") } else { None },
        )
        .await;
        assert_eq!(st, 404, "extension TCP listener must reject {blocked} with 404, got {st}: {body}");
    }

    let (sd_status, sd_body) =
        unix_http(&socket_path, "POST", "/shutdown", Some(&token), Some("{}")).await;
    assert_eq!(sd_status, 200, "{sd_body}");

    let exit_deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(status) = guard.0.try_wait().unwrap() {
            assert!(status.success(), "server exited with {status}");
            break;
        }
        assert!(Instant::now() < exit_deadline, "server did not exit after /shutdown");
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    assert!(!socket_path.exists(), "unix socket should be unlinked on shutdown");
    assert_eq!(
        std::fs::read_dir(&fake_home).unwrap().count(),
        0,
        "no files may be written to HOME outside --data-dir"
    );
}

#[tokio::test]
async fn uds_serve_without_extension_port_binds_no_tcp_listener() {
    let bin = env!("CARGO_BIN_EXE_hudson-browse");
    let scratch = TempDir::new("hb0");
    let data_dir = scratch.0.join("d");
    let socket_path = scratch.0.join("b.sock");

    let child = Command::new(bin)
        .args([
            "serve",
            "--socket",
            socket_path.to_str().unwrap(),
            "--data-dir",
            data_dir.to_str().unwrap(),
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut guard = ChildGuard(child);

    let stderr = guard.0.stderr.take().unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    std::thread::spawn(move || {
        let mut reader = std::io::BufReader::new(stderr);
        let mut line = String::new();
        while reader.read_line(&mut line).unwrap_or(0) > 0 {
            let _ = tx.send(line.clone());
            line.clear();
        }
    });

    let mut stderr_log = String::new();
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        while let Ok(line) = rx.try_recv() {
            stderr_log.push_str(&line);
        }
        if socket_path.exists() && data_dir.join("relay-token").exists() {
            break;
        }
        if let Some(status) = guard.0.try_wait().unwrap() {
            panic!("server exited early with {status}; stderr:\n{stderr_log}");
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    assert!(socket_path.exists(), "unix socket was not created; stderr:\n{stderr_log}");
    assert!(!stderr_log.contains("extension listening"), "no TCP extension listener expected: {stderr_log}");

    let token = std::fs::read_to_string(data_dir.join("relay-token"))
        .unwrap()
        .trim()
        .to_owned();
    let (sd_status, _) = unix_http(&socket_path, "POST", "/shutdown", Some(&token), Some("{}")).await;
    assert_eq!(sd_status, 200);
    let exit_deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(status) = guard.0.try_wait().unwrap() {
            assert!(status.success());
            break;
        }
        assert!(Instant::now() < exit_deadline);
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}
