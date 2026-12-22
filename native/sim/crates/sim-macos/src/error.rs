use thiserror::Error;

#[derive(Debug, Error)]
pub enum MacOsSimError {
    #[error("simulator input unavailable (Xcode 27+ required): {0}")]
    InputUnavailable(String),
    #[error("dynamic framework load failed: {0}")]
    FrameworkUnavailable(String),
    #[error("core simulator error: {0}")]
    CoreSimulator(String),
    #[error("command timed out after {0}ms")]
    Timeout(u64),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}
