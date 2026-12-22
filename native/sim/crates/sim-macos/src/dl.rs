use crate::error::MacOsSimError;
use std::ffi::{CStr, CString, c_void};
use std::path::{Path, PathBuf};

pub fn simulator_kit_candidate_paths(developer_dir: Option<&Path>) -> Vec<PathBuf> {
    let base = developer_dir.unwrap_or_else(|| Path::new("/Applications/Xcode.app/Contents/Developer"));
    let contents = base.parent().unwrap_or(base);
    vec![
        contents.join("SharedFrameworks/SimulatorKit.framework/SimulatorKit"),
        base.join("Library/PrivateFrameworks/SimulatorKit.framework/SimulatorKit"),
        PathBuf::from("/Library/Developer/PrivateFrameworks/SimulatorKit.framework/SimulatorKit"),
    ]
}

pub fn core_simulator_candidate_paths() -> Vec<PathBuf> {
    vec![
        PathBuf::from("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator"),
        PathBuf::from(
            "/Applications/Xcode.app/Contents/Developer/Library/PrivateFrameworks/CoreSimulator.framework/CoreSimulator",
        ),
    ]
}

pub struct DynamicLibrary {
    handle: *mut c_void,
}

unsafe impl Send for DynamicLibrary {}
unsafe impl Sync for DynamicLibrary {}

impl DynamicLibrary {
    pub fn open(path: &Path) -> Result<Self, MacOsSimError> {
        let c_path = CString::new(path.to_string_lossy().as_bytes())
            .map_err(|_| MacOsSimError::FrameworkUnavailable("invalid path".into()))?;
        #[cfg(unix)]
        {
            let handle = unsafe { libc::dlopen(c_path.as_ptr(), libc::RTLD_NOW | libc::RTLD_GLOBAL) };
            if handle.is_null() {
                let err = unsafe {
                    let p = libc::dlerror();
                    if p.is_null() {
                        "unknown dlopen error".to_string()
                    } else {
                        CStr::from_ptr(p).to_string_lossy().into_owned()
                    }
                };
                return Err(MacOsSimError::FrameworkUnavailable(err));
            }
            Ok(Self { handle })
        }
        #[cfg(not(unix))]
        {
            let _ = c_path;
            Err(MacOsSimError::FrameworkUnavailable("unix only".into()))
        }
    }

    pub fn symbol(&self, name: &str) -> Option<*mut c_void> {
        let c_name = CString::new(name).ok()?;
        #[cfg(unix)]
        {
            let ptr = unsafe { libc::dlsym(self.handle, c_name.as_ptr()) };
            if ptr.is_null() { None } else { Some(ptr) }
        }
        #[cfg(not(unix))]
        {
            let _ = c_name;
            None
        }
    }
}

impl Drop for DynamicLibrary {
    fn drop(&mut self) {
        #[cfg(unix)]
        if !self.handle.is_null() {
            unsafe {
                libc::dlclose(self.handle);
            }
            self.handle = std::ptr::null_mut();
        }
    }
}

pub fn lookup_global_symbol(name: &str) -> Option<*mut c_void> {
    let c_name = CString::new(name).ok()?;
    #[cfg(unix)]
    {
        let ptr = unsafe { libc::dlsym(libc::RTLD_DEFAULT, c_name.as_ptr()) };
        if ptr.is_null() { None } else { Some(ptr) }
    }
    #[cfg(not(unix))]
    {
        let _ = c_name;
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Xpc4SimSymbols {
    pub create_mach_port_4sim: bool,
    pub create_from_endpoint: bool,
    pub enable_sim2host_4sim: bool,
}

pub fn probe_xpc_4sim_symbols() -> Xpc4SimSymbols {
    Xpc4SimSymbols {
        create_mach_port_4sim: lookup_global_symbol("xpc_endpoint_create_mach_port_4sim").is_some(),
        create_from_endpoint: lookup_global_symbol("xpc_connection_create_from_endpoint").is_some(),
        enable_sim2host_4sim: lookup_global_symbol("xpc_connection_enable_sim2host_4sim").is_some(),
    }
}

pub fn load_core_graphics_and_dispatch() -> (Option<DynamicLibrary>, Option<DynamicLibrary>) {
    let cg = DynamicLibrary::open(Path::new(
        "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics",
    ))
    .ok();
    let libsystem = DynamicLibrary::open(Path::new("/usr/lib/system/libdispatch.dylib"))
        .ok()
        .or_else(|| DynamicLibrary::open(Path::new("/usr/lib/libSystem.B.dylib")).ok());
    (cg, libsystem)
}
