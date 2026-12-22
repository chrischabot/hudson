pub mod a11y;
pub mod dl;
pub mod error;
pub mod screen;
pub mod xpc;

pub use a11y::{MacOsA11yNode, SimctlDeviceInfo, discover_local_simulators, parse_simctl_devices_json};
pub use dl::{
    DynamicLibrary, Xpc4SimSymbols, core_simulator_candidate_paths, load_core_graphics_and_dispatch,
    lookup_global_symbol, probe_xpc_4sim_symbols, simulator_kit_candidate_paths,
};
pub use error::MacOsSimError;
pub use screen::{
    FoldableDisplayMode, ScreenEncoder, exif_orientation_for, read_main_screen_scale_f32,
    select_foldable_display, synthesize_minimal_jpeg,
};
pub use xpc::{
    COVER_MAX_ANGLE, ColorSpaceGuard, DTUHIDD_SERVICE_NAME, DispatchQueueGuard,
    HID_BARRIER_BACKOFF_MS, HID_BARRIER_MAX_ATTEMPTS, HINGE_USAGE, HINGE_USAGE_PAGE,
    HidHealthState, IndigoKeyboardBarrierEvent, IndigoVendorDefinedEvent,
    XPC_SEND_BARRIER_TIMEOUT_MS, active_native_handle_counts, build_hinge_angle_event,
    connect_hid_port, raw_touch_ratios,
};

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn fifty_cycle_dispatch_and_colorspace_guards_release_cleanly() {
        let _libs = load_core_graphics_and_dispatch();
        let before = active_native_handle_counts();
        for i in 0..50 {
            let queue = DispatchQueueGuard::create(&format!("ai.hudson.simulator.hid.{i}")).unwrap();
            let encoder = ScreenEncoder::new(i % 2 == 0).unwrap();
            let frame = encoder.encode_if_watched(i as u64, 390, 844);
            assert_eq!(frame.is_some(), i % 2 == 0);
            drop(encoder);
            drop(queue);
        }
        assert_eq!(active_native_handle_counts(), before);
    }

    #[test]
    fn foldable_cover_threshold_and_exif_touch_unrotation() {
        assert_eq!(select_foldable_display(0.0), FoldableDisplayMode::Cover);
        assert_eq!(select_foldable_display(36.0), FoldableDisplayMode::Cover);
        assert_eq!(select_foldable_display(36.1), FoldableDisplayMode::Inner);

        let event = build_hinge_angle_event(120.0);
        assert_eq!(event.usage_page, HINGE_USAGE_PAGE);
        assert_eq!(event.usage, HINGE_USAGE);
        assert!(event.binary_plist_payload.starts_with(b"bplist00"));

        assert_eq!(exif_orientation_for(1179, 2556, 90), 6);
        assert_eq!(exif_orientation_for(2556, 1179, 90), 1);

        let (rx, ry) = raw_touch_ratios(0.25, 0.75, 6);
        assert!((rx - 0.25).abs() < 1e-6);
        assert!((ry - 0.25).abs() < 1e-6);

        assert!((read_main_screen_scale_f32(3.0) - 3.0).abs() < 1e-6);
        assert!((read_main_screen_scale_f32(0.0) - 1.0).abs() < 1e-6);
    }

    #[test]
    fn hid_port_zero_returns_input_unavailable_and_simkit_paths_prioritize_shared() {
        let err = connect_hid_port(0).unwrap_err();
        assert!(matches!(err, MacOsSimError::InputUnavailable(_)));
        assert_eq!(connect_hid_port(42).unwrap(), HidHealthState::Connected);

        let paths = simulator_kit_candidate_paths(Some(Path::new("/Applications/Xcode.app/Contents/Developer")));
        assert!(paths[0].to_string_lossy().contains("SharedFrameworks/SimulatorKit.framework"));
        assert!(paths[1].to_string_lossy().contains("PrivateFrameworks/SimulatorKit.framework"));
    }

    #[test]
    fn simctl_json_parses_foldables_and_available_devices() {
        let sample = br#"{
            "devices": {
                "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
                    {"udid": "UDID-1", "name": "iPhone 17 Pro", "state": "Booted", "isAvailable": true},
                    {"udid": "UDID-2", "name": "iPhone Duo", "state": "Shutdown", "isAvailable": true},
                    {"udid": "UDID-3", "name": "Old", "state": "Shutdown", "isAvailable": false}
                ]
            }
        }"#;
        let parsed = parse_simctl_devices_json(sample).unwrap();
        assert_eq!(parsed.len(), 2);
        assert!(!parsed[0].foldable);
        assert!(parsed[1].foldable);
    }
}
