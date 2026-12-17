use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use browse_cdp_direct::{CdpBrowserDriver, ChromiumLaunch, LaunchMode, find_chromium};
use browse_core::{
    BrowserDriver, CallOptions, ConsoleEvent, Evaluated, LoadState, NetworkEvent, NetworkOptions, PageEvent, Realm,
    Returns, TabDriver, TabOptions, World,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

struct TestServer {
    port: u16,
    routes: Arc<Mutex<HashMap<String, (&'static str, String)>>>,
}

impl TestServer {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let routes: Arc<Mutex<HashMap<String, (&'static str, String)>>> = Arc::default();
        let served = routes.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else { break };
                let routes = served.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req
                        .split_whitespace()
                        .nth(1)
                        .unwrap_or("/")
                        .split('?')
                        .next()
                        .unwrap_or("/")
                        .to_string();
                    let found = routes.lock().unwrap().get(&path).cloned();
                    let response = match found {
                        Some((ctype, body)) => format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        ),
                        None => "HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\nConnection: close\r\n\r\nnot found".to_string(),
                    };
                    let _ = stream.write_all(response.as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        Self { port, routes }
    }

    fn set(&self, path: &str, content_type: &'static str, body: impl Into<String>) {
        self.routes
            .lock()
            .unwrap()
            .insert(path.to_string(), (content_type, body.into()));
    }
}

async fn wait_for_load(tab: &Arc<dyn TabDriver>, main_frame: &browse_core::FrameId) {
    let mut events = tab.events();
    if let Ok(frames) = tab.frames().await
        && frames.first().is_some_and(|f| !f.url.is_empty() && f.url != "about:blank")
    {
        return;
    }
    let _ = tokio::time::timeout(Duration::from_secs(10), async {
        while let Ok(ev) = events.recv().await {
            if let PageEvent::Loaded { frame, state: LoadState::Load, .. } = ev
                && &frame == main_frame
            {
                break;
            }
        }
    })
    .await;
}

#[tokio::test]
async fn direct_chromium_launch_navigate_capture_oopif_and_teardown() {
    if find_chromium().is_none() {
        eprintln!("skipping direct_chromium test: no Chromium binary found");
        return;
    }

    let server = TestServer::start().await;
    let port = server.port;
    server.set(
        "/api/ping",
        "application/json",
        r#"{"ok":true}"#,
    );
    server.set(
        "/frame.html",
        "text/html; charset=utf-8",
        "<!doctype html><title>Inner Frame</title><p id=\"inner\">oopif-ok</p>",
    );
    server.set(
        "/index.html",
        "text/html; charset=utf-8",
        format!(
            r#"<!doctype html>
<html>
<head><title>Direct Test</title></head>
<body>
  <h1>Hello Direct</h1>
  <button id="btn">Click me</button>
  <iframe id="oopif" src="http://localhost:{port}/frame.html"></iframe>
  <script>
    console.log("hello-direct");
    fetch("/api/ping").catch(() => {{}});
  </script>
</body>
</html>"#
        ),
    );
    server.set(
        "/tab2.html",
        "text/html; charset=utf-8",
        r#"<!doctype html><title>Tab Two</title><script>console.log("hello-tab2");</script><p>second</p>"#,
    );

    let driver = CdpBrowserDriver::launch(ChromiumLaunch {
        mode: LaunchMode::Headless,
        user_data_dir: None,
        executable_path: None,
        window_size: (1280, 800),
    })
    .await
    .expect("launch headless Chromium");

    assert_eq!(driver.info().protocol, "cdp");
    assert_eq!(driver.info().transport, "ws");
    assert_eq!(driver.info().id, "cdp+ws");
    let user_data_dir = driver.user_data_dir().expect("temp user_data_dir");
    assert!(user_data_dir.exists());
    #[cfg(unix)]
    let pgid = driver.pgid().expect("pgid");

    let t1 = driver.open(None, &TabOptions::default()).await.expect("open tab1");
    let tab1 = driver.attach(&t1).await.expect("attach tab1");
    let frames1 = tab1.frames().await.expect("frames1");
    let main1 = frames1[0].id.clone();

    let mut console1 = tab1.capture().console().await.expect("console1");
    let mut net1 = tab1
        .capture()
        .network(NetworkOptions::default())
        .await
        .expect("network1");

    let url1 = format!("http://127.0.0.1:{port}/index.html");
    let mut events1 = tab1.events();
    tab1.navigate(&url1, None).await.expect("navigate tab1");
    let _ = tokio::time::timeout(Duration::from_secs(10), async {
        while let Ok(ev) = events1.recv().await {
            if let PageEvent::Loaded { frame, state: LoadState::Load, .. } = ev
                && frame == main1
            {
                break;
            }
        }
    })
    .await;

    let opts = CallOptions {
        returns: Returns::Json,
        await_promise: false,
        user_activation: false,
    };
    let eval_res = tab1
        .evaluate(
            &Realm {
                frame: main1.clone(),
                world: World::Isolated,
            },
            "[document.title, document.querySelector('h1')?.textContent, document.querySelector('#btn')?.textContent, navigator.webdriver]",
            opts,
        )
        .await
        .unwrap()
        .unwrap();
    let Evaluated::Json(val) = eval_res else {
        panic!("expected JSON eval result");
    };
    assert_eq!(val[0], "Direct Test");
    assert_eq!(val[1], "Hello Direct");
    assert_eq!(val[2], "Click me");
    assert_eq!(val[3], false, "AutomationControlled must be disabled");

    // Wait for console log & /api/ping network capture
    let mut saw_console1 = false;
    let mut saw_ping_req = false;
    let mut saw_ping_resp = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline && (!saw_console1 || !saw_ping_req || !saw_ping_resp) {
        tokio::select! {
            Some(ev) = console1.recv() => {
                if let ConsoleEvent::Entry(entry) = ev && entry.text.contains("hello-direct") {
                    saw_console1 = true;
                }
            }
            Some(ev) = net1.recv() => {
                match ev {
                    NetworkEvent::Request(req) if req.url.contains("/api/ping") => saw_ping_req = true,
                    NetworkEvent::Response { head, .. } if head.status == 200 => saw_ping_resp = true,
                    _ => {}
                }
            }
            _ = tokio::time::sleep(Duration::from_millis(50)) => {}
        }
    }
    assert!(saw_console1, "expected console log hello-direct");
    assert!(saw_ping_req && saw_ping_resp, "expected /api/ping request & 200 response");

    // Verify OOPIF child frame attached and isolated-world eval works independently
    let mut oopif_frame = None;
    let mut last_frames = Vec::new();
    let frame_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < frame_deadline {
        let frames = tab1.frames().await.unwrap();
        if let Some(child) = frames.iter().find(|f| f.url.contains("localhost") && f.url.contains("/frame.html")) {
            oopif_frame = Some(child.id.clone());
            break;
        }
        last_frames = frames;
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let oopif_frame = oopif_frame.unwrap_or_else(|| {
        let diag = futures_util::future::join_all(vec![futures_util::future::ready(())]);
        let _ = diag;
        panic!("OOPIF frame on localhost must attach; frames = {last_frames:?}")
    });
    let child_eval = tab1
        .evaluate(
            &Realm {
                frame: oopif_frame,
                world: World::Isolated,
            },
            "[location.hostname, document.querySelector('#inner')?.textContent]",
            opts,
        )
        .await
        .unwrap()
        .unwrap();
    let Evaluated::Json(child_val) = child_eval else {
        panic!("expected JSON eval from OOPIF");
    };
    assert_eq!(child_val[0], "localhost");
    assert_eq!(child_val[1], "oopif-ok");

    // Multi-tab isolation on the same BrowserWs
    let t2 = driver.open(None, &TabOptions::default()).await.expect("open tab2");
    let tab2 = driver.attach(&t2).await.expect("attach tab2");
    let main2 = tab2.frames().await.unwrap()[0].id.clone();
    let mut console2 = tab2.capture().console().await.expect("console2");
    tab2.navigate(&format!("http://127.0.0.1:{port}/tab2.html"), None)
        .await
        .expect("navigate tab2");
    wait_for_load(&tab2, &main2).await;

    let mut saw_console2 = false;
    let deadline2 = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline2 && !saw_console2 {
        if let Ok(Some(ConsoleEvent::Entry(entry))) =
            tokio::time::timeout(Duration::from_millis(200), console2.recv()).await
            && entry.text.contains("hello-tab2")
        {
            saw_console2 = true;
        }
    }
    assert!(saw_console2, "tab2 must receive its own console message");
    while let Some(ev) = console1.try_recv() {
        if let ConsoleEvent::Entry(entry) = ev {
            assert!(
                !entry.text.contains("hello-tab2"),
                "tab1 leaked tab2 console message: {}",
                entry.text
            );
        }
    }

    driver.close(&t2).await.expect("close tab2");
    driver.quit().await.expect("quit Chromium");

    #[cfg(unix)]
    {
        let dead_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            let alive = unsafe { libc::kill(-pgid, 0) } == 0;
            if !alive {
                break;
            }
            assert!(
                tokio::time::Instant::now() < dead_deadline,
                "process group {pgid} still alive after quit"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    assert!(
        !user_data_dir.exists(),
        "ephemeral user_data_dir {} must be removed on quit",
        user_data_dir.display()
    );
}

struct PersistentDirGuard(std::path::PathBuf);

impl Drop for PersistentDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test]
async fn persistent_user_data_dir_relaunches_after_clean_quit_and_sigkill_crash() {
    if find_chromium().is_none() {
        eprintln!("skipping persistent_user_data_dir test: no Chromium binary found");
        return;
    }

    let server = TestServer::start().await;
    let port = server.port;
    server.set(
        "/step1.html",
        "text/html; charset=utf-8",
        "<!doctype html><title>Step One</title><p>one</p>",
    );
    server.set(
        "/step2.html",
        "text/html; charset=utf-8",
        "<!doctype html><title>Step Two</title><p>two</p>",
    );
    server.set(
        "/step3.html",
        "text/html; charset=utf-8",
        "<!doctype html><title>Step Three</title><p>three</p>",
    );

    let profile_dir = std::env::temp_dir().join(format!(
        "hudson-cdp-persist-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _guard = PersistentDirGuard(profile_dir.clone());
    let opts = CallOptions {
        returns: Returns::Json,
        await_promise: false,
        user_activation: false,
    };

    // 1. Initial launch -> navigate -> persist localStorage -> clean quit
    let driver1 = CdpBrowserDriver::launch(ChromiumLaunch {
        mode: LaunchMode::Headless,
        user_data_dir: Some(profile_dir.clone()),
        executable_path: None,
        window_size: (1280, 800),
    })
    .await
    .expect("first launch on persistent user_data_dir");
    assert_eq!(driver1.user_data_dir(), Some(profile_dir.clone()));

    let t1 = driver1.open(None, &TabOptions::default()).await.unwrap();
    let tab1 = driver1.attach(&t1).await.unwrap();
    let main1 = tab1.frames().await.unwrap()[0].id.clone();
    tab1.navigate(&format!("http://127.0.0.1:{port}/step1.html"), None)
        .await
        .unwrap();
    wait_for_load(&tab1, &main1).await;
    let eval1 = tab1
        .evaluate(
            &Realm {
                frame: main1,
                world: World::Isolated,
            },
            "(localStorage.setItem('persist', 'v1'), document.title)",
            opts,
        )
        .await
        .unwrap()
        .unwrap();
    let Evaluated::Json(val1) = eval1 else {
        panic!("expected json");
    };
    assert_eq!(val1, "Step One");
    driver1.quit().await.expect("clean quit driver1");
    assert!(profile_dir.exists(), "persistent user_data_dir must remain after quit");

    // 2. Relaunch on the SAME user_data_dir after clean quit
    let driver2 = CdpBrowserDriver::launch(ChromiumLaunch {
        mode: LaunchMode::Headless,
        user_data_dir: Some(profile_dir.clone()),
        executable_path: None,
        window_size: (1280, 800),
    })
    .await
    .expect("second launch on same persistent user_data_dir after clean quit");
    #[cfg(unix)]
    let pgid2 = driver2.pgid().expect("pgid2");

    let t2 = driver2.open(None, &TabOptions::default()).await.unwrap();
    let tab2 = driver2.attach(&t2).await.unwrap();
    let main2 = tab2.frames().await.unwrap()[0].id.clone();
    tab2.navigate(&format!("http://127.0.0.1:{port}/step2.html"), None)
        .await
        .unwrap();
    wait_for_load(&tab2, &main2).await;
    let eval2 = tab2
        .evaluate(
            &Realm {
                frame: main2,
                world: World::Isolated,
            },
            "[document.title, localStorage.getItem('persist')]",
            opts,
        )
        .await
        .unwrap()
        .unwrap();
    let Evaluated::Json(val2) = eval2 else {
        panic!("expected json");
    };
    assert_eq!(val2[0], "Step Two");
    assert_eq!(val2[1], "v1");

    // 3. Simulate SIGKILL crash on Chrome process group, then relaunch on the SAME user_data_dir
    #[cfg(unix)]
    {
        unsafe {
            libc::killpg(pgid2, libc::SIGKILL);
        }
        let dead_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            let alive = unsafe { libc::kill(-pgid2, 0) } == 0;
            if !alive && driver2.pid().is_none() && driver2.pgid().is_none() {
                break;
            }
            assert!(
                tokio::time::Instant::now() < dead_deadline,
                "after SIGKILL, process group {pgid2} present: {alive}, driver pid {:?}, pgid {:?}",
                driver2.pid(),
                driver2.pgid(),
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        drop(driver2);
    }
    #[cfg(not(unix))]
    driver2.quit().await.expect("quit driver2");

    let driver3 = CdpBrowserDriver::launch(ChromiumLaunch {
        mode: LaunchMode::Headless,
        user_data_dir: Some(profile_dir.clone()),
        executable_path: None,
        window_size: (1280, 800),
    })
    .await
    .expect("third launch on same persistent user_data_dir after SIGKILL crash");
    let t3 = driver3.open(None, &TabOptions::default()).await.unwrap();
    let tab3 = driver3.attach(&t3).await.unwrap();
    let main3 = tab3.frames().await.unwrap()[0].id.clone();
    tab3.navigate(&format!("http://127.0.0.1:{port}/step3.html"), None)
        .await
        .unwrap();
    wait_for_load(&tab3, &main3).await;
    let eval3 = tab3
        .evaluate(
            &Realm {
                frame: main3,
                world: World::Isolated,
            },
            "[document.title, localStorage.getItem('persist')]",
            opts,
        )
        .await
        .unwrap()
        .unwrap();
    let Evaluated::Json(val3) = eval3 else {
        panic!("expected json");
    };
    assert_eq!(val3[0], "Step Three");
    assert_eq!(val3[1], "v1");

    driver3.quit().await.expect("clean quit driver3");
}
