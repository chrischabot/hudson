use thiserror::Error;

#[derive(Debug, Error)]
pub enum AndroidSimError {
    #[error("invalid emulator serial (physical devices forbidden): {0}")]
    InvalidEmulatorSerial(String),
    #[error("non-loopback ADB_SERVER_SOCKET rejected: {0}")]
    NonLoopbackAdbSocket(String),
    #[error("ADB sync path must stay inside /data/local/tmp/: {0}")]
    UnsafeSyncPath(String),
    #[error("ADB protocol error: {0}")]
    AdbProtocol(String),
    #[error("gRPC framing error: {0}")]
    GrpcProtocol(String),
    #[error("JWK error: {0}")]
    Jwk(String),
    #[error("AVD port reuse detected: expected {expected}, got {actual}")]
    PortReuse { expected: String, actual: String },
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}
