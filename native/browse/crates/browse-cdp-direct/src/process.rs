use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use anyhow::{Context, anyhow, bail};
use tokio::io::{AsyncBufReadExt, BufReader};

const STARTUP_TIMEOUT: Duration = Duration::from_secs(45);
const GRACEFUL_EXIT_TIMEOUT: Duration = Duration::from_secs(3);
const TERM_WAIT_TIMEOUT: Duration = Duration::from_secs(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum LaunchMode {
    #[default]
    Headless,
    Headed,
}

#[derive(Debug, Clone)]
pub struct ChromiumLaunch {
    pub mode: LaunchMode,
    pub user_data_dir: Option<PathBuf>,
    pub executable_path: Option<PathBuf>,
    pub window_size: (u32, u32),
}

impl Default for ChromiumLaunch {
    fn default() -> Self {
        Self {
            mode: LaunchMode::Headless,
            user_data_dir: None,
            executable_path: None,
            window_size: (1280, 800),
        }
    }
}

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> anyhow::Result<Self> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.subsec_nanos())
            .unwrap_or(0);
        let unique = (nanos as u64) ^ (NEXT.fetch_add(1, Ordering::Relaxed) << 32);
        let path = std::env::temp_dir().join(format!("{prefix}-{}-{unique:x}", std::process::id()));
        std::fs::create_dir_all(&path).with_context(|| format!("creating {}", path.display()))?;
        set_private_dir(&path)?;
        Ok(Self(path))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn set_private_dir(path: &Path) -> anyhow::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
            .with_context(|| format!("chmod 0700 on {}", path.display()))?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn home() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

fn playwright_caches() -> Vec<PathBuf> {
    let mut caches = Vec::new();
    if let Some(path) = std::env::var_os("PLAYWRIGHT_BROWSERS_PATH") {
        caches.push(PathBuf::from(path));
    }
    if let Some(home) = home() {
        caches.push(home.join("Library/Caches/ms-playwright"));
        caches.push(home.join(".cache/ms-playwright"));
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        caches.push(PathBuf::from(local).join("ms-playwright"));
    }
    caches
}

fn playwright_builds(prefix: &str, inner: &[&str]) -> Vec<PathBuf> {
    let mut found: Vec<(u64, PathBuf)> = Vec::new();
    for cache in playwright_caches() {
        let Ok(entries) = std::fs::read_dir(&cache) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let Some(revision) = name.strip_prefix(prefix).and_then(|r| r.parse::<u64>().ok()) else {
                continue;
            };
            for path in inner {
                let candidate = entry.path().join(path);
                if candidate.is_file() {
                    found.push((revision, candidate));
                }
            }
        }
    }
    found.sort_by_key(|(revision, _)| std::cmp::Reverse(*revision));
    found.into_iter().map(|(_, path)| path).collect()
}

#[cfg(target_os = "linux")]
fn on_path(names: &[&str]) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
            #[cfg(windows)]
            {
                let exe = dir.join(format!("{name}.exe"));
                if exe.is_file() {
                    return Some(exe);
                }
            }
        }
    }
    None
}

fn is_headless_shell(path: &Path) -> bool {
    path.file_name()
        .is_some_and(|n| n.to_string_lossy().contains("headless-shell") || n.to_string_lossy().contains("headless_shell"))
}

pub fn find_chromium() -> Option<(PathBuf, bool)> {
    for var in ["HUDSON_BROWSE_CHROME", "BROWSE_TEST_CHROME"] {
        if let Some(path) = std::env::var_os(var).map(PathBuf::from).filter(|p| p.is_file()) {
            let shell = is_headless_shell(&path);
            return Some((path, shell));
        }
    }
    #[cfg(target_os = "macos")]
    {
        let mut system = vec![
            PathBuf::from("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
            PathBuf::from("/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
            PathBuf::from("/Applications/Chromium.app/Contents/MacOS/Chromium"),
        ];
        if let Some(home) = home() {
            system.push(home.join("Applications/Google Chrome.app/Contents/MacOS/Google Chrome"));
            system.push(home.join("Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"));
            system.push(home.join("Applications/Chromium.app/Contents/MacOS/Chromium"));
        }
        if let Some(path) = system.into_iter().find(|p| p.is_file()) {
            return Some((path, false));
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Some(path) = on_path(&["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
            return Some((path, false));
        }
        let system = [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/opt/google/chrome/chrome",
            "/snap/bin/chromium",
        ];
        if let Some(path) = system.iter().map(PathBuf::from).find(|p| p.is_file()) {
            return Some((path, false));
        }
    }
    #[cfg(windows)]
    {
        let system = [
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        ];
        if let Some(path) = system.iter().map(PathBuf::from).find(|p| p.is_file()) {
            return Some((path, false));
        }
    }
    let testing = playwright_builds(
        "chromium-",
        &[
            "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
            "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
            "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
            "chrome-linux64/chrome",
            "chrome-linux/chrome",
            "chrome-win64/chrome.exe",
            "chrome-win/chrome.exe",
        ],
    );
    if let Some(path) = testing.into_iter().next() {
        return Some((path, false));
    }
    let shell = playwright_builds(
        "chromium_headless_shell-",
        &[
            "chrome-headless-shell-mac-arm64/chrome-headless-shell",
            "chrome-headless-shell-mac-x64/chrome-headless-shell",
            "chrome-headless-shell-linux64/chrome-headless-shell",
            "chrome-headless-shell-win64/chrome-headless-shell.exe",
        ],
    );
    shell.into_iter().next().map(|path| (path, true))
}

fn should_use_no_sandbox() -> bool {
    if let Ok(val) = std::env::var("HUDSON_BROWSE_NO_SANDBOX") {
        return val.trim() != "0";
    }
    cfg!(target_os = "linux")
}

pub fn build_launch_args(mode: LaunchMode, shell: bool, user_data_dir: &Path, window_size: (u32, u32)) -> Vec<String> {
    let mut args = vec![
        "--remote-debugging-port=0".to_string(),
        format!("--user-data-dir={}", user_data_dir.display()),
        "--disable-blink-features=AutomationControlled".to_string(),
        "--no-first-run".to_string(),
        "--no-default-browser-check".to_string(),
        "--disable-background-networking".to_string(),
        "--disable-features=Translate,MediaRouter,OptimizationHints".to_string(),
        "--disable-renderer-accessibility".to_string(),
        "--site-per-process".to_string(),
        "--force-device-scale-factor=1".to_string(),
        "--force-color-profile=srgb".to_string(),
        "--no-proxy-server".to_string(),
        format!("--window-size={},{}", window_size.0, window_size.1),
    ];
    match mode {
        LaunchMode::Headless => {
            args.push(if shell { "--headless" } else { "--headless=new" }.to_string());
            args.push("--disable-gpu".to_string());
        }
        LaunchMode::Headed => {
            #[cfg(target_os = "macos")]
            args.push("--window-position=-32000,-32000".to_string());
        }
    }
    #[cfg(target_os = "macos")]
    {
        args.push("--use-mock-keychain".to_string());
        args.push("--password-store=basic".to_string());
    }
    if cfg!(target_os = "linux") && should_use_no_sandbox() {
        args.push("--no-sandbox".to_string());
    }
    args.push("about:blank".to_string());
    args
}

pub fn pick_free_display_in(x11_dir: &Path, lock_dir: &Path, start: u32, end: u32) -> Option<u32> {
    (start..=end).find(|display| {
        let lock = lock_dir.join(format!(".X{display}-lock"));
        let socket = x11_dir.join(format!("X{display}"));
        !lock.exists() && !socket.exists()
    })
}

pub fn xvfb_args(display: u32, width: u32, height: u32) -> Vec<String> {
    vec![
        format!(":{display}"),
        "-screen".to_string(),
        "0".to_string(),
        format!("{width}x{height}x24"),
        "-nolisten".to_string(),
        "tcp".to_string(),
        "-ac".to_string(),
    ]
}

struct XvfbProcess {
    display: String,
    child: tokio::process::Child,
    #[cfg(unix)]
    pgid: Option<libc::pid_t>,
}

impl XvfbProcess {
    #[cfg(target_os = "linux")]
    async fn spawn(width: u32, height: u32) -> anyhow::Result<Self> {
        let display_num = pick_free_display_in(Path::new("/tmp/.X11-unix"), Path::new("/tmp"), 99, 199)
            .ok_or_else(|| anyhow!("no free Xvfb display slot in :99..:199"))?;
        let args = xvfb_args(display_num, width, height);
        let mut command = tokio::process::Command::new("Xvfb");
        command
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0);
        let mut child = command.spawn().context("spawning Xvfb")?;
        let pgid = child.id().map(|id| id as libc::pid_t);
        let socket = PathBuf::from(format!("/tmp/.X11-unix/X{display_num}"));
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            if socket.exists() {
                return Ok(Self {
                    display: format!(":{display_num}"),
                    child,
                    pgid,
                });
            }
            if let Some(status) = child.try_wait()? {
                bail!("Xvfb exited early with {status}");
            }
            if tokio::time::Instant::now() >= deadline {
                if let Some(pgid) = pgid {
                    unsafe {
                        libc::killpg(pgid, libc::SIGKILL);
                    }
                }
                let _ = child.start_kill();
                let _ = child.wait().await;
                bail!("Xvfb :{display_num} did not create {} within 5 s", socket.display());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    #[cfg(not(target_os = "linux"))]
    async fn spawn(_width: u32, _height: u32) -> anyhow::Result<Self> {
        unreachable!("Xvfb is only used on Linux")
    }
}

impl Drop for XvfbProcess {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Some(pgid) = self.pgid {
            unsafe {
                libc::killpg(pgid, libc::SIGKILL);
            }
        }
        let _ = self.child.start_kill();
        let _ = self.child.try_wait();
    }
}

pub struct ChromiumProcess {
    ws_url: String,
    user_data_dir: PathBuf,
    persistent_dir: bool,
    _temp_dir: Option<TempDir>,
    child: Arc<Mutex<Option<tokio::process::Child>>>,
    #[cfg(unix)]
    pgid: Option<libc::pid_t>,
    xvfb: Mutex<Option<XvfbProcess>>,
    stderr_drain: Mutex<Option<tokio::task::AbortHandle>>,
}

fn parse_port_file_text(text: &str) -> Option<(u16, String)> {
    let mut lines = text.lines();
    let port_str = lines.next()?.trim();
    let path = lines.next()?.trim();
    if port_str.is_empty() || path.is_empty() || !path.starts_with('/') {
        return None;
    }
    let port = port_str.parse::<u16>().ok()?;
    if port == 0 {
        return None;
    }
    Some((port, path.to_string()))
}

async fn loopback_port_listening(port: u16) -> bool {
    tokio::time::timeout(
        Duration::from_millis(100),
        tokio::net::TcpStream::connect(("127.0.0.1", port)),
    )
    .await
    .is_ok_and(|res| res.is_ok())
}

impl ChromiumProcess {
    pub async fn launch(opts: ChromiumLaunch) -> anyhow::Result<Self> {
        let (binary, shell) = match opts.executable_path.clone() {
            Some(path) => {
                if !path.is_file() {
                    bail!("Chrome binary not found at {}", path.display());
                }
                let shell = is_headless_shell(&path);
                (path, shell)
            }
            None => find_chromium().ok_or_else(|| {
                anyhow!("Chromium/Chrome binary not found (set HUDSON_BROWSE_CHROME or install Google Chrome)")
            })?,
        };
        let (temp_dir, user_data_dir, persistent_dir) = match opts.user_data_dir {
            Some(dir) => {
                std::fs::create_dir_all(&dir).with_context(|| format!("creating {}", dir.display()))?;
                set_private_dir(&dir)?;
                (None, dir, true)
            }
            None => {
                let tmp = TempDir::new("hudson-chrome")?;
                let path = tmp.path().to_path_buf();
                (Some(tmp), path, false)
            }
        };
        let port_file = user_data_dir.join("DevToolsActivePort");
        let pre_spawn_port_file = match std::fs::read_to_string(&port_file) {
            Ok(existing) => match parse_port_file_text(&existing) {
                Some((port, _)) if loopback_port_listening(port).await => Some(existing),
                _ => {
                    let _ = std::fs::remove_file(&port_file);
                    None
                }
            },
            Err(_) => None,
        };
        let xvfb = if cfg!(target_os = "linux")
            && opts.mode == LaunchMode::Headed
            && std::env::var("DISPLAY").map(|v| v.trim().is_empty()).unwrap_or(true)
        {
            Some(XvfbProcess::spawn(opts.window_size.0, opts.window_size.1).await?)
        } else {
            None
        };
        let args = build_launch_args(opts.mode, shell, &user_data_dir, opts.window_size);
        let mut command = tokio::process::Command::new(&binary);
        command
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        if let Some(ref xvfb) = xvfb {
            command.env("DISPLAY", &xvfb.display);
        }
        #[cfg(unix)]
        command.process_group(0);
        let mut child = command
            .spawn()
            .with_context(|| format!("spawning {}", binary.display()))?;
        #[cfg(unix)]
        let pgid = child.id().map(|id| id as libc::pid_t);
        let stderr = child.stderr.take().ok_or_else(|| anyhow!("missing Chrome stderr"))?;
        let mut lines = BufReader::new(stderr).lines();
        let mut seen = Vec::new();
        let read_port_file = || async {
            let text = std::fs::read_to_string(&port_file).ok()?;
            if pre_spawn_port_file.as_deref() == Some(text.as_str()) {
                return None;
            }
            let (port, path) = parse_port_file_text(&text)?;
            if !loopback_port_listening(port).await {
                return None;
            }
            Some(format!("ws://127.0.0.1:{port}{path}"))
        };
        let found = tokio::time::timeout(STARTUP_TIMEOUT, async {
            loop {
                tokio::select! {
                    line = lines.next_line() => match line {
                        Ok(Some(line)) => {
                            if let Some(url) = line.strip_prefix("DevTools listening on ") {
                                return Ok(url.trim().to_string());
                            }
                            if seen.len() < 40 {
                                seen.push(line);
                            }
                        }
                        _ => {
                            if let Some(url) = read_port_file().await {
                                return Ok(url);
                            }
                            if let Ok(Some(status)) = child.try_wait() {
                                return Err(anyhow!("Chrome exited early with {status}; stderr:\n{}", seen.join("\n")));
                            }
                            return Err(anyhow!("Chrome closed stderr before announcing DevTools endpoint; stderr:\n{}", seen.join("\n")));
                        }
                    },
                    _ = tokio::time::sleep(Duration::from_millis(100)) => {
                        if let Some(url) = read_port_file().await {
                            return Ok(url);
                        }
                        if let Ok(Some(status)) = child.try_wait() {
                            return Err(anyhow!("Chrome exited early with {status}; stderr:\n{}", seen.join("\n")));
                        }
                    }
                }
            }
        })
        .await;
        let ws_url = match found {
            Ok(Ok(url)) => url,
            Ok(Err(err)) => {
                kill_process(&mut child, #[cfg(unix)] pgid);
                return Err(err);
            }
            Err(_) => {
                kill_process(&mut child, #[cfg(unix)] pgid);
                bail!(
                    "Chrome did not announce DevTools endpoint within {} s; stderr:\n{}",
                    STARTUP_TIMEOUT.as_secs(),
                    seen.join("\n")
                );
            }
        };
        let child = Arc::new(Mutex::new(Some(child)));
        let browser = child.clone();
        let drain = tokio::spawn(async move {
            while let Ok(Some(_)) = lines.next_line().await {}
            loop {
                {
                    let mut slot = browser.lock().unwrap();
                    let Some(process) = slot.as_mut() else { break };
                    match process.try_wait() {
                        Ok(None) => {}
                        Ok(Some(_)) => {
                            slot.take();
                            break;
                        }
                        Err(_) => break,
                    }
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        });
        Ok(Self {
            ws_url,
            user_data_dir,
            persistent_dir,
            _temp_dir: temp_dir,
            child,
            #[cfg(unix)]
            pgid,
            xvfb: Mutex::new(xvfb),
            stderr_drain: Mutex::new(Some(drain.abort_handle())),
        })
    }

    pub fn ws_url(&self) -> &str {
        &self.ws_url
    }

    pub fn user_data_dir(&self) -> &Path {
        &self.user_data_dir
    }

    pub fn is_persistent(&self) -> bool {
        self.persistent_dir
    }

    pub fn pid(&self) -> Option<u32> {
        self.child.lock().unwrap().as_ref().and_then(tokio::process::Child::id)
    }

    #[cfg(unix)]
    pub fn pgid(&self) -> Option<libc::pid_t> {
        self.pid().and(self.pgid)
    }

    pub async fn shutdown_graceful(&self) {
        let mut child = self.child.lock().unwrap().take();
        if let Some(mut child) = child.take() {
            if tokio::time::timeout(GRACEFUL_EXIT_TIMEOUT, child.wait()).await.is_err() {
                #[cfg(unix)]
                if let Some(pgid) = self.pgid {
                    unsafe {
                        libc::killpg(pgid, libc::SIGTERM);
                    }
                }
                if tokio::time::timeout(TERM_WAIT_TIMEOUT, child.wait()).await.is_err() {
                    #[cfg(unix)]
                    if let Some(pgid) = self.pgid {
                        unsafe {
                            libc::killpg(pgid, libc::SIGKILL);
                        }
                    }
                    let _ = child.start_kill();
                    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
                }
            }
        }
        if let Some(drain) = self.stderr_drain.lock().unwrap().take() {
            drain.abort();
        }
        self.xvfb.lock().unwrap().take();
    }
}

fn kill_process(child: &mut tokio::process::Child, #[cfg(unix)] pgid: Option<libc::pid_t>) {
    #[cfg(unix)]
    if let Some(pgid) = pgid {
        unsafe {
            libc::killpg(pgid, libc::SIGKILL);
        }
    }
    let _ = child.start_kill();
    let _ = child.try_wait();
}

impl Drop for ChromiumProcess {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.lock().unwrap().take() {
            kill_process(&mut child, #[cfg(unix)] self.pgid);
        }
        if let Some(drain) = self.stderr_drain.lock().unwrap().take() {
            drain.abort();
        }
        self.xvfb.lock().unwrap().take();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xvfb_display_slot_skips_locked_and_active_sockets() {
        let tmp = TempDir::new("xvfb-slot").unwrap();
        let x11 = tmp.path().join("x11");
        let lock = tmp.path().join("lock");
        std::fs::create_dir_all(&x11).unwrap();
        std::fs::create_dir_all(&lock).unwrap();

        assert_eq!(pick_free_display_in(&x11, &lock, 99, 102), Some(99));

        std::fs::write(lock.join(".X99-lock"), b"123\n").unwrap();
        assert_eq!(pick_free_display_in(&x11, &lock, 99, 102), Some(100));

        std::fs::write(x11.join("X100"), b"").unwrap();
        assert_eq!(pick_free_display_in(&x11, &lock, 99, 102), Some(101));

        std::fs::write(lock.join(".X101-lock"), b"").unwrap();
        std::fs::write(x11.join("X102"), b"").unwrap();
        assert_eq!(pick_free_display_in(&x11, &lock, 99, 102), None);
    }

    #[test]
    fn xvfb_args_match_1280x800x24() {
        assert_eq!(
            xvfb_args(105, 1280, 800),
            vec![":105", "-screen", "0", "1280x800x24", "-nolisten", "tcp", "-ac"]
        );
    }

    #[test]
    fn launch_args_include_stealth_flags_and_exclude_enable_automation() {
        let args = build_launch_args(LaunchMode::Headless, false, Path::new("/tmp/p1"), (1280, 800));
        assert!(args.contains(&"--remote-debugging-port=0".to_string()));
        assert!(args.contains(&"--user-data-dir=/tmp/p1".to_string()));
        assert!(args.contains(&"--disable-blink-features=AutomationControlled".to_string()));
        assert!(args.contains(&"--no-first-run".to_string()));
        assert!(args.contains(&"--no-default-browser-check".to_string()));
        assert!(args.contains(&"--headless=new".to_string()));
        assert!(!args.iter().any(|a| a.contains("--enable-automation")));

        let headed = build_launch_args(LaunchMode::Headed, false, Path::new("/tmp/p2"), (1280, 800));
        assert!(!headed.iter().any(|a| a.starts_with("--headless")));
        #[cfg(target_os = "macos")]
        assert!(headed.contains(&"--window-position=-32000,-32000".to_string()));
    }
}
