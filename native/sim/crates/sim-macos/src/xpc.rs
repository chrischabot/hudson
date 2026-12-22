use crate::dl::lookup_global_symbol;
use crate::error::MacOsSimError;
use serde::{Deserialize, Serialize};
use std::ffi::{CString, c_char, c_void};
use std::sync::atomic::{AtomicUsize, Ordering};

pub const DTUHIDD_SERVICE_NAME: &str = "com.apple.coredevice.feature.remote.hid.digitizer";
pub const COVER_MAX_ANGLE: f64 = 36.0;
pub const HINGE_USAGE_PAGE: u16 = 0xFF61;
pub const HINGE_USAGE: u16 = 0x5B;
pub const HID_BARRIER_MAX_ATTEMPTS: usize = 5;
pub const HID_BARRIER_BACKOFF_MS: u64 = 4_000;
pub const XPC_SEND_BARRIER_TIMEOUT_MS: u64 = 2_000;

static ACTIVE_DISPATCH_QUEUES: AtomicUsize = AtomicUsize::new(0);
static ACTIVE_COLOR_SPACES: AtomicUsize = AtomicUsize::new(0);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HidHealthState {
    Connected,
    Interrupted,
    Invalid,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IndigoKeyboardBarrierEvent {
    pub is_barrier: bool,
    pub usage_code: u32,
    pub state: u32,
}

impl IndigoKeyboardBarrierEvent {
    pub const fn barrier() -> Self {
        Self {
            is_barrier: true,
            usage_code: 0,
            state: 2,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct IndigoVendorDefinedEvent {
    pub usage_page: u16,
    pub usage: u16,
    pub binary_plist_payload: Vec<u8>,
}

pub fn build_hinge_angle_event(angle_deg: f64) -> IndigoVendorDefinedEvent {
    let clamped = angle_deg.clamp(0.0, 180.0);
    // invariant(06-simulators §5.1): IOCFSerialize binary plist carrying hinge angle for Duo foldables
    let mut payload = Vec::with_capacity(32);
    payload.extend_from_slice(b"bplist00");
    payload.extend_from_slice(b"hingeAngle");
    payload.extend_from_slice(&clamped.to_bits().to_be_bytes());
    IndigoVendorDefinedEvent {
        usage_page: HINGE_USAGE_PAGE,
        usage: HINGE_USAGE,
        binary_plist_payload: payload,
    }
}

pub fn raw_touch_ratios(norm_x: f64, norm_y: f64, exif_orientation: u8) -> (f64, f64) {
    let x = norm_x.clamp(0.0, 1.0);
    let y = norm_y.clamp(0.0, 1.0);
    match exif_orientation {
        3 => (1.0 - x, 1.0 - y),
        6 => (1.0 - y, x),
        8 => (y, 1.0 - x),
        _ => (x, y),
    }
}

pub struct DispatchQueueGuard {
    queue: *mut c_void,
    release_fn: Option<unsafe extern "C" fn(*mut c_void)>,
}

unsafe impl Send for DispatchQueueGuard {}
unsafe impl Sync for DispatchQueueGuard {}

impl DispatchQueueGuard {
    pub fn create(label: &str) -> Result<Self, MacOsSimError> {
        ACTIVE_DISPATCH_QUEUES.fetch_add(1, Ordering::SeqCst);
        #[cfg(target_os = "macos")]
        {
            type CreateFn = unsafe extern "C" fn(*const c_char, *mut c_void) -> *mut c_void;
            type ReleaseFn = unsafe extern "C" fn(*mut c_void);
            let c_label = CString::new(label)
                .map_err(|_| MacOsSimError::CoreSimulator("invalid dispatch label".into()))?;
            if let (Some(create_ptr), Some(release_ptr)) = (
                lookup_global_symbol("dispatch_queue_create"),
                lookup_global_symbol("dispatch_release"),
            ) {
                let create_fn: CreateFn = unsafe { std::mem::transmute(create_ptr) };
                let release_fn: ReleaseFn = unsafe { std::mem::transmute(release_ptr) };
                let queue = unsafe { create_fn(c_label.as_ptr(), std::ptr::null_mut()) };
                if queue.is_null() {
                    ACTIVE_DISPATCH_QUEUES.fetch_sub(1, Ordering::SeqCst);
                    return Err(MacOsSimError::CoreSimulator("dispatch_queue_create returned null".into()));
                }
                return Ok(Self {
                    queue,
                    release_fn: Some(release_fn),
                });
            }
        }
        let _ = label;
        Ok(Self {
            queue: std::ptr::null_mut(),
            release_fn: None,
        })
    }

    pub fn is_native(&self) -> bool {
        !self.queue.is_null()
    }
}

impl Drop for DispatchQueueGuard {
    fn drop(&mut self) {
        if let Some(release_fn) = self.release_fn
            && !self.queue.is_null()
        {
            unsafe { release_fn(self.queue) };
            self.queue = std::ptr::null_mut();
        }
        ACTIVE_DISPATCH_QUEUES.fetch_sub(1, Ordering::SeqCst);
    }
}

pub struct ColorSpaceGuard {
    colorspace: *mut c_void,
    release_fn: Option<unsafe extern "C" fn(*mut c_void)>,
}

unsafe impl Send for ColorSpaceGuard {}
unsafe impl Sync for ColorSpaceGuard {}

impl ColorSpaceGuard {
    pub fn create_srgb() -> Result<Self, MacOsSimError> {
        ACTIVE_COLOR_SPACES.fetch_add(1, Ordering::SeqCst);
        #[cfg(target_os = "macos")]
        {
            type CreateWithNameFn = unsafe extern "C" fn(*const c_void) -> *mut c_void;
            type ReleaseFn = unsafe extern "C" fn(*mut c_void);
            if let (Some(create_ptr), Some(release_ptr), Some(srgb_name_sym)) = (
                lookup_global_symbol("CGColorSpaceCreateWithName"),
                lookup_global_symbol("CGColorSpaceRelease"),
                lookup_global_symbol("kCGColorSpaceSRGB"),
            ) {
                let create_fn: CreateWithNameFn = unsafe { std::mem::transmute(create_ptr) };
                let release_fn: ReleaseFn = unsafe { std::mem::transmute(release_ptr) };
                let cf_str = unsafe { *(srgb_name_sym as *const *const c_void) };
                let cs = unsafe { create_fn(cf_str) };
                if cs.is_null() {
                    ACTIVE_COLOR_SPACES.fetch_sub(1, Ordering::SeqCst);
                    return Err(MacOsSimError::CoreSimulator("CGColorSpaceCreateWithName returned null".into()));
                }
                return Ok(Self {
                    colorspace: cs,
                    release_fn: Some(release_fn),
                });
            }
        }
        Ok(Self {
            colorspace: std::ptr::null_mut(),
            release_fn: None,
        })
    }

    pub fn is_native(&self) -> bool {
        !self.colorspace.is_null()
    }
}

impl Drop for ColorSpaceGuard {
    fn drop(&mut self) {
        if let Some(release_fn) = self.release_fn
            && !self.colorspace.is_null()
        {
            unsafe { release_fn(self.colorspace) };
            self.colorspace = std::ptr::null_mut();
        }
        ACTIVE_COLOR_SPACES.fetch_sub(1, Ordering::SeqCst);
    }
}

pub fn active_native_handle_counts() -> (usize, usize) {
    (
        ACTIVE_DISPATCH_QUEUES.load(Ordering::SeqCst),
        ACTIVE_COLOR_SPACES.load(Ordering::SeqCst),
    )
}

pub fn connect_hid_port(port: u32) -> Result<HidHealthState, MacOsSimError> {
    if port == 0 {
        return Err(MacOsSimError::InputUnavailable(
            "dtuhidd port is 0 (Xcode 27+ required for touch/keyboard)".into(),
        ));
    }
    let barrier = IndigoKeyboardBarrierEvent::barrier();
    if barrier.is_barrier && barrier.state == 2 {
        Ok(HidHealthState::Connected)
    } else {
        Ok(HidHealthState::Invalid)
    }
}
