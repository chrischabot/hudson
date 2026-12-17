// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/rust/crates/browse/src/serve.rs
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.

use std::path::PathBuf;

use browse_relay::ServeOptions;
use browse_relay::paths::Paths;

use crate::{VERSION, relay};

pub const BUILD_ID: &str = match option_env!("BROWSE_BUILD_ID") {
    Some(id) => id,
    None => VERSION,
};

async fn signalled() {
    #[cfg(unix)]
    {
        let Ok(mut term) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        else {
            return std::future::pending().await;
        };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
}

struct ServeArgs {
    socket_path: PathBuf,
    data_dir: PathBuf,
    extension_port: Option<u16>,
    extension_fallbacks: Vec<u16>,
}

fn extension_port_choice(raw: &str) -> Option<(u16, Vec<u16>)> {
    let value = raw.trim();
    if value.eq_ignore_ascii_case("auto") {
        return Some((
            browse_relay::protocol::DEFAULT_PORT,
            browse_relay::protocol::FALLBACK_PORTS.to_vec(),
        ));
    }
    value.parse::<u16>().ok().map(|port| (port, Vec::new()))
}

fn parse_serve_args(args: &[String]) -> Result<ServeArgs, String> {
    let mut socket_path: Option<PathBuf> = std::env::var_os("HUDSON_BROWSE_SOCKET")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let mut data_dir: Option<PathBuf> = std::env::var_os("HUDSON_BROWSE_DATA_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let mut extension: Option<(u16, Vec<u16>)> = match std::env::var("HUDSON_BROWSE_EXTENSION_PORT") {
        Ok(raw) if !raw.trim().is_empty() => Some(
            extension_port_choice(&raw)
                .ok_or_else(|| format!("Invalid HUDSON_BROWSE_EXTENSION_PORT: {raw}"))?,
        ),
        _ => None,
    };

    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        i += 1;
        let (flag, inline) = match arg.split_once('=') {
            Some((f, v)) => (f, Some(v)),
            None => (arg.as_str(), None),
        };
        let mut take = |name: &str| -> Result<String, String> {
            if let Some(v) = inline {
                return Ok(v.to_owned());
            }
            let Some(next) = args.get(i) else {
                return Err(format!("{name} requires a value"));
            };
            i += 1;
            Ok(next.clone())
        };
        match flag {
            "--socket" => {
                let value = take("--socket")?;
                if value.is_empty() {
                    return Err("--socket cannot be empty".into());
                }
                socket_path = Some(PathBuf::from(value));
            }
            "--data-dir" => {
                let value = take("--data-dir")?;
                if value.is_empty() {
                    return Err("--data-dir cannot be empty".into());
                }
                data_dir = Some(PathBuf::from(value));
            }
            "--extension-port" => {
                let value = take("--extension-port")?;
                extension = Some(
                    extension_port_choice(&value)
                        .ok_or_else(|| format!("Invalid --extension-port: {value}"))?,
                );
            }
            other => return Err(format!("Unknown serve option: {other}")),
        }
    }

    let socket_path = socket_path
        .ok_or_else(|| "serve requires --socket <path> (or HUDSON_BROWSE_SOCKET)".to_owned())?;
    let data_dir = data_dir
        .ok_or_else(|| "serve requires --data-dir <path> (or HUDSON_BROWSE_DATA_DIR)".to_owned())?;
    Ok(ServeArgs {
        socket_path,
        data_dir,
        extension_port: extension.as_ref().map(|(port, _)| *port),
        extension_fallbacks: extension.map(|(_, fallbacks)| fallbacks).unwrap_or_default(),
    })
}

pub fn run(args: &[String]) -> anyhow::Result<i32> {
    let parsed = match parse_serve_args(args) {
        Ok(parsed) => parsed,
        Err(message) => {
            eprintln!("hudson-browse serve: {message}");
            return Ok(2);
        }
    };

    let paths = Paths::from_data_dir(parsed.data_dir)?;
    let options = ServeOptions {
        socket_path: Some(parsed.socket_path.clone()),
        extension_port: parsed.extension_port,
        port_candidates: (!parsed.extension_fallbacks.is_empty())
            .then(|| parsed.extension_fallbacks.clone()),
        paths,
        version: VERSION.into(),
        build_id: BUILD_ID.into(),
        auto_update: None,
        firefox: None,
        installed: None,
        ..ServeOptions::default()
    };

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    runtime.block_on(async move {
        let handle = browse_relay::start(options, relay::local_tools()).await?;
        eprintln!(
            "hudson-browse listening on unix://{}",
            parsed.socket_path.display()
        );
        if let Some(ext_addr) = handle.extension_addr {
            eprintln!("hudson-browse extension listening on http://{ext_addr}");
        }
        let stop = signalled();
        tokio::pin!(stop);
        loop {
            let stopped = handle.relay.stopped.notified();
            tokio::pin!(stopped);
            stopped.as_mut().enable();
            if handle.relay.is_stopping() {
                break;
            }
            tokio::select! {
                _ = &mut stop => break,
                _ = &mut stopped => break,
            }
        }
        handle.stop();
        handle.wait().await;
        anyhow::Ok(())
    })?;
    Ok(0)
}
