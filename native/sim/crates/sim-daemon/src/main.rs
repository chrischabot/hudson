use sim_daemon::server::serve_uds;
use std::path::PathBuf;

#[tokio::main]
async fn main() {
    let mut args = std::env::args().skip(1);
    let mut socket_path: Option<PathBuf> = None;
    while let Some(arg) = args.next() {
        if arg == "--socket" {
            socket_path = args.next().map(PathBuf::from);
        }
    }
    let path = socket_path
        .or_else(|| std::env::var("HUDSON_SIM_SOCKET").ok().map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("/tmp/hudson-sim-daemon.sock"));
    if let Err(err) = serve_uds(&path).await {
        eprintln!("sim-daemon error: {err}");
        std::process::exit(1);
    }
}
