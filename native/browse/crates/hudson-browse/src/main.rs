// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/rust/crates/browse/src/main.rs
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.

mod cli;
mod http;
mod relay;
mod serve;
mod session;

pub const VERSION: &str = match option_env!("BROWSE_VERSION") {
    Some(version) => version,
    None => env!("CARGO_PKG_VERSION"),
};

const COMMANDS: &[&str] = &["version", "serve", "tools"];

fn asked_for_help(command: &str, args: &[String]) -> bool {
    COMMANDS.contains(&command)
        && args
            .iter()
            .take_while(|arg| arg.as_str() != "--")
            .any(|arg| arg == "--help" || arg == "-h")
}

const HELP: &str = "hudson-browse is Hudson's native browser engine serving broker RPC on a Unix domain socket.

COMMANDS
  serve                       Run the relay on a private Unix domain socket
    --socket <path>           Unix domain socket path (required; mode 0600)
    --data-dir <path>         State directory path (required; mode 0700)
    --extension-port <port>   Optional loopback-only (127.0.0.1) extension WS port, or `auto`
                              for 19988, then 19990-19997 (the ports the extension scans)
  tools                       List the browser tools
  version                     Print the version
  <tool> [value]... [--arg value]...
                              Call a browser tool over --socket <path> --data-dir <path>
    --socket <path>           Unix domain socket path (or HUDSON_BROWSE_SOCKET)
    --data-dir <path>         State directory path (or HUDSON_BROWSE_DATA_DIR)
    --tab <id>                Tab id
    --json '<object>'         Arguments as one JSON object
    --output <path>           Where to save images
  <tool> --help               The tool's options
";

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (globals, mut args) = cli::split_globals(&args);
    if !globals.is_empty() && args.first().is_some_and(|a| !a.starts_with('-')) {
        let tail = args.split_off(1);
        args.extend(globals);
        args.extend(tail);
    } else if !globals.is_empty() {
        eprintln!(
            "{} goes with a tool, e.g. `hudson-browse snapshot {}`. Run `hudson-browse --help`.",
            globals[0],
            globals.join(" ")
        );
        std::process::exit(2);
    }
    let command = args.first().map(String::as_str).unwrap_or("--help");
    #[cfg(unix)]
    if command != "serve" {
        unsafe {
            libc::signal(libc::SIGPIPE, libc::SIG_DFL);
        }
    }
    let rest = args.get(1..).unwrap_or_default();
    let result = match command {
        "--help" | "-h" | "help" => {
            print!("{HELP}");
            Ok(0)
        }
        command if asked_for_help(command, rest) => {
            print!("{HELP}");
            Ok(0)
        }
        "--version" | "-v" | "version" => {
            println!("{VERSION}");
            Ok(0)
        }
        "serve" => serve::run(rest),
        "tools" => cli::list(rest),
        "install" | "uninstall" | "set" | "update" | "restart" | "runtime-switch" | "mcp"
        | "pair" | "extension" | "firefox" | "disconnect" | "status" | "show" => {
            eprintln!("Unsupported command: {command}. Run `hudson-browse --help`.");
            Ok(2)
        }
        tool if !tool.starts_with('-') => cli::call(tool, rest),
        other => {
            eprintln!("Unknown option {other}. Run `hudson-browse --help`.");
            Ok(2)
        }
    };
    let code = result.unwrap_or_else(|error| {
        eprintln!("hudson-browse: {error:#}");
        1
    });
    std::process::exit(code);
}
