pub mod a11y;
pub mod adb;
pub mod error;
pub mod grpc;
pub mod jwk;

pub use a11y::{A11yLaunchPlan, prepare_a11y_launch_plan, sanitize_a11y_snapshot};
pub use adb::{
    ANDROID_LOCAL_TMP_PREFIX, DEFAULT_ADB_PORT, ShellV2Packet, build_localabstract_command,
    build_shell_v2_command, build_sync_send_header, decode_adb_status_and_payload,
    decode_shell_v2_packet, encode_adb_command, encode_shell_v2_packet, filter_emulator_devices,
    resolve_loopback_adb_socket, validate_emulator_serial,
};
pub use error::AndroidSimError;
pub use grpc::{
    EMULATOR_CONTROLLER_RPCS, EmulatorStatus, MAX_GRPC_MESSAGE_BYTES, RedactedBearerToken,
    build_emulator_endpoint, decode_grpc_frame, encode_grpc_frame, encode_hinge_angle_parameter,
    verify_avd_identity,
};
pub use jwk::{
    ANDROID_STUDIO_ISSUER, EphemeralEs256Signer, PublicP256Jwk, os_pid_alive,
    sweep_stale_jwk_files, validate_seven_key_jwk_json,
};

#[cfg(test)]
mod tests {
    use super::*;
    use android_a11y::{RawAndroidA11yNode, RawBounds};

    #[test]
    fn adb_rejects_physical_devices_and_non_loopback_sockets() {
        assert!(validate_emulator_serial("emulator-5554").is_ok());
        assert!(validate_emulator_serial("R58M123456A").is_err());
        assert!(validate_emulator_serial("192.168.1.42:5555").is_err());

        let filtered = filter_emulator_devices(
            "List of devices attached\nemulator-5554\tdevice\nR58M123456A\tdevice\nemulator-5556\toffline\n",
        );
        assert_eq!(filtered, vec!["emulator-5554"]);

        assert!(resolve_loopback_adb_socket(None).is_ok());
        assert!(resolve_loopback_adb_socket(Some("tcp:127.0.0.1:5037")).is_ok());
        assert!(resolve_loopback_adb_socket(Some("tcp:localhost:5037")).is_ok());
        assert!(resolve_loopback_adb_socket(Some("tcp:10.0.0.5:5037")).is_err());
    }

    #[test]
    fn adb_wire_and_sync_confinement_roundtrip() {
        let cmd = encode_adb_command("host:transport:emulator-5554");
        assert_eq!(&cmd[..4], b"001c");
        assert_eq!(decode_adb_status_and_payload(b"OKAYhello").unwrap(), ("OKAY", b"hello".as_slice()));
        assert!(decode_adb_status_and_payload(b"FAIL0004boom").is_err());

        assert!(build_sync_send_header("/data/local/tmp/hudson-a11y.dex", 0o444).is_ok());
        assert!(build_sync_send_header("/data/local/tmp/../system/bad", 0o444).is_err());
        assert!(build_sync_send_header("/sdcard/bad.dex", 0o444).is_err());

        let pkt = ShellV2Packet::Stdout(b"a11y-ready\n".to_vec());
        let wire = encode_shell_v2_packet(&pkt);
        let (decoded, consumed) = decode_shell_v2_packet(&wire).unwrap();
        assert_eq!(decoded, pkt);
        assert_eq!(consumed, wire.len());
    }

    #[test]
    fn ephemeral_es256_jwk_signs_and_verifies_aud_and_sweeps_dead_pids() {
        let dir = std::env::temp_dir().join(format!("hudson-jwk-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut signer = EphemeralEs256Signer::generate().unwrap();
        let path = signer.write_public_jwk_file(&dir).unwrap();
        let raw = std::fs::read_to_string(&path).unwrap();
        let parsed = validate_seven_key_jwk_json(&raw).unwrap();
        assert_eq!(parsed.alg, "ES256");

        let token = signer.sign_grpc_token(grpc::RPC_GET_STATUS, 1_000, 60).unwrap();
        assert!(signer.verify_grpc_token(&token, grpc::RPC_GET_STATUS, 1_010));
        assert!(!signer.verify_grpc_token(&token, grpc::RPC_GET_SCREENSHOT, 1_010));
        assert!(!signer.verify_grpc_token(&token, grpc::RPC_GET_STATUS, 1_200));

        drop(signer);
        assert!(!path.exists());

        let stale = dir.join("hudson-999999-0123456789abcdef0123456789abcdef.jwk");
        std::fs::write(&stale, &raw).unwrap();
        let swept = sweep_stale_jwk_files(&dir, |_| false);
        assert_eq!(swept, 1);
        assert!(!stale.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn grpc_framing_and_token_redaction_and_port_reuse_guard() {
        let tok = RedactedBearerToken::new("super-secret-grpc-token");
        assert_eq!(format!("{tok}"), "[REDACTED]");
        assert!(!format!("{tok:?}").contains("super-secret-grpc-token"));

        let payload = b"hello-emulator";
        let frame = encode_grpc_frame(payload).unwrap();
        let (decoded, consumed) = decode_grpc_frame(&frame).unwrap();
        assert_eq!(decoded, payload);
        assert_eq!(consumed, frame.len());

        let hinge = encode_hinge_angle_parameter(90.0);
        assert_eq!(hinge[0], 0x08);
        assert_eq!(hinge[1], 10);

        let status = EmulatorStatus {
            booted: true,
            avd_name: "Pixel_Fold_API_35".into(),
            api_level: 35,
        };
        assert!(verify_avd_identity("Pixel_Fold_API_35", &status).is_ok());
        assert!(verify_avd_identity("Pixel_9_Pro", &status).is_err());

        let plan = prepare_a11y_launch_plan("emulator-5554", "hudson-a11y-1234.dex", "uuid-1").unwrap();
        assert!(!plan.app_process_cmd.contains(plan.stdin_secret.trim()));

        let sanitized = sanitize_a11y_snapshot(RawAndroidA11yNode {
            cls: "android.widget.EditText".into(),
            pkg: "app".into(),
            res_id: "pw".into(),
            password: true,
            clickable: true,
            enabled: true,
            focused: true,
            scrollable: false,
            selected: false,
            checked: false,
            txt: Some("hunter2".into()),
            txt_len: None,
            desc: None,
            hint: None,
            bounds: RawBounds { x: 0.0, y: 0.0, w: 10.0, h: 10.0 },
            children: vec![],
        });
        assert_eq!(sanitized.txt, None);
        assert_eq!(sanitized.txt_len, Some(7));
    }
}
