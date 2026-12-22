pub mod protocol;
pub mod server;

#[cfg(test)]
mod tests {
    use super::protocol::{SimRpcRequest, SimRpcResponse, read_framed, write_framed};
    use super::server::serve_uds;
    use std::time::Duration;
    use tokio::net::UnixStream;

    #[tokio::test]
    async fn uds_daemon_handles_boot_fold_screenshot_and_password_redaction() {
        let dir = std::env::temp_dir().join(format!("hudson-sim-daemon-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("sim.sock");
        let sock_srv = sock.clone();
        let server_task = tokio::spawn(async move {
            let _ = serve_uds(&sock_srv).await;
        });

        let mut stream = None;
        for _ in 0..40 {
            if let Ok(s) = UnixStream::connect(&sock).await {
                stream = Some(s);
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        let stream = stream.expect("connected to sim-daemon uds");
        let (mut reader, mut writer) = stream.into_split();

        let call = async |id: u64, method: &str, params: serde_json::Value, w: &mut tokio::net::unix::OwnedWriteHalf, r: &mut tokio::net::unix::OwnedReadHalf| -> SimRpcResponse {
            let req = SimRpcRequest {
                id,
                method: method.into(),
                params,
            };
            write_framed(w, &serde_json::to_vec(&req).unwrap()).await.unwrap();
            let raw = read_framed(r).await.unwrap().unwrap();
            serde_json::from_slice(&raw).unwrap()
        };

        let r1 = call(1, "boot", serde_json::json!({ "udid": "IOS-DUO-1", "name": "iPhone Duo", "platform": "ios", "foldable": true }), &mut writer, &mut reader).await;
        assert!(r1.ok);

        let r2 = call(2, "fold", serde_json::json!({ "udid": "IOS-DUO-1", "angle": 24.0 }), &mut writer, &mut reader).await;
        assert!(r2.ok);
        assert_eq!(r2.result.as_ref().unwrap()["display"], "cover");

        let r3 = call(3, "screenshot", serde_json::json!({ "udid": "IOS-DUO-1" }), &mut writer, &mut reader).await;
        assert!(r3.ok);
        assert!(r3.result.as_ref().unwrap()["dataBase64"].as_str().unwrap().len() > 8);

        let r4 = call(4, "boot", serde_json::json!({ "udid": "emulator-5554", "platform": "android" }), &mut writer, &mut reader).await;
        assert!(r4.ok);

        let r5 = call(
            5,
            "inspect",
            serde_json::json!({
                "udid": "emulator-5554",
                "rawAndroidNode": {
                    "cls": "android.widget.EditText",
                    "pkg": "app",
                    "resId": "pin",
                    "password": true,
                    "clickable": true,
                    "enabled": true,
                    "focused": true,
                    "scrollable": false,
                    "txt": "secret-pin",
                    "bounds": { "x": 0.0, "y": 0.0, "w": 100.0, "h": 40.0 },
                    "children": []
                }
            }),
            &mut writer,
            &mut reader,
        ).await;
        assert!(r5.ok);
        let tree = &r5.result.as_ref().unwrap()["tree"];
        assert!(tree.get("txt").is_none());
        assert_eq!(tree["txtLen"], 10);

        let r6 = call(6, "health", serde_json::json!({}), &mut writer, &mut reader).await;
        assert!(r6.ok);
        assert_eq!(r6.result.as_ref().unwrap()["activeHandles"]["dispatchQueues"], 0);
        assert_eq!(r6.result.as_ref().unwrap()["activeHandles"]["colorSpaces"], 0);

        server_task.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
