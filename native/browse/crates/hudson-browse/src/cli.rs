// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/rust/crates/browse/src/cli.rs
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.

use std::path::PathBuf;

use anyhow::{Context, bail};
use base64::Engine;
use browse_core::{Content, ToolCallRequest, ToolSpec};
use serde_json::{Map, Value};

use crate::{relay, session};

pub const GLOBAL_FLAGS: &[&str] = &["json", "tab", "output", "socket", "data-dir"];

const PRIMARY: &[&str] = &[
    "url",
    "text",
    "value",
    "expression",
    "key",
    "values",
    "files",
    "message",
    "action",
    "to",
    "within",
    "selector",
];

fn env_path(var: &str) -> Option<PathBuf> {
    std::env::var_os(var).filter(|v| !v.is_empty()).map(PathBuf::from)
}

pub fn list(args: &[String]) -> anyhow::Result<i32> {
    let mut socket = env_path("HUDSON_BROWSE_SOCKET");
    let mut data_dir = env_path("HUDSON_BROWSE_DATA_DIR");
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        i += 1;
        let (flag, inline) = match arg.split_once('=') {
            Some((f, v)) => (f, Some(v)),
            None => (arg.as_str(), None),
        };
        let take = |i: &mut usize| -> anyhow::Result<String> {
            if let Some(v) = inline {
                return Ok(v.to_owned());
            }
            let next = args.get(*i).cloned().context("missing flag value")?;
            *i += 1;
            Ok(next)
        };
        match flag {
            "--socket" => socket = Some(PathBuf::from(take(&mut i)?)),
            "--data-dir" => data_dir = Some(PathBuf::from(take(&mut i)?)),
            other => bail!("Unknown option {other} for `tools`"),
        }
    }
    for spec in relay::specs(socket.as_deref(), data_dir.as_deref()) {
        let first = spec.description.lines().next().unwrap_or_default();
        let summary = first.split_once(". ").map_or(first, |(sentence, _)| sentence);
        println!("  {:<18} {summary}", spec.name);
    }
    Ok(0)
}

fn properties(spec: &ToolSpec) -> Map<String, Value> {
    spec.input_schema
        .get("properties")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

fn required(spec: &ToolSpec) -> Vec<String> {
    spec.input_schema
        .get("required")
        .and_then(Value::as_array)
        .map(|r| r.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect())
        .unwrap_or_default()
}

fn camel(kebab: &str) -> String {
    let mut out = String::new();
    let mut upper = false;
    for c in kebab.chars() {
        if c == '-' || c == '_' {
            upper = true;
        } else if upper {
            out.extend(c.to_uppercase());
            upper = false;
        } else {
            out.push(c);
        }
    }
    out
}

fn looks_like_ref(value: &str) -> bool {
    let body = match value.strip_prefix('f') {
        Some(rest) if rest.starts_with(|c: char| c.is_ascii_digit()) => {
            rest.trim_start_matches(|c: char| c.is_ascii_digit())
        }
        _ => value,
    };
    let mut chars = body.chars();
    chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && !chars.as_str().is_empty()
        && chars.all(|c| c.is_ascii_digit())
}

fn slot(spec: &ToolSpec, arguments: &Map<String, Value>, value: &str) -> Option<String> {
    let properties = properties(spec);
    let open = |key: &str| properties.contains_key(key) && !arguments.contains_key(key);
    if looks_like_ref(value) && open("ref") {
        return Some("ref".into());
    }
    if let Some(key) = properties
        .iter()
        .find(|(key, schema)| {
            open(key)
                && schema["enum"]
                    .as_array()
                    .is_some_and(|values| values.iter().any(|v| v == value))
        })
        .map(|(key, _)| key.clone())
    {
        return Some(key);
    }
    let plain =
        |key: &str| open(key) && properties.get(key).is_some_and(|schema| schema.get("enum").is_none());
    required(spec)
        .into_iter()
        .find(|key| open(key))
        .or_else(|| PRIMARY.iter().find(|key| plain(key)).map(|key| (*key).to_owned()))
}

fn usage(spec: &ToolSpec) -> String {
    let properties = properties(spec);
    let mut slots: Vec<String> = required(spec)
        .into_iter()
        .map(|key| format!("<{key}>"))
        .collect();
    if slots.is_empty() {
        if properties.contains_key("ref") {
            slots.push("[ref]".into());
        }
        if let Some(primary) = PRIMARY.iter().find(|key| properties.contains_key(**key)) {
            slots.push(format!("[{primary}]"));
        }
    }
    slots.join(" ")
}

fn help(spec: &ToolSpec) {
    let usage = usage(spec);
    println!(
        "hudson-browse {}{}{} [options]\n\n{}\n",
        spec.name,
        if usage.is_empty() { "" } else { " " },
        usage,
        spec.description
    );
    let required = required(spec);
    let mut boolean = false;
    for (name, schema) in properties(spec) {
        let mark = if required.contains(&name) { " (required)" } else { "" };
        let kinds = kinds(&schema);
        let placeholder = if kinds == ["boolean"] {
            boolean = true;
            String::new()
        } else {
            format!(" <{}>", kinds.join("|"))
        };
        println!(
            "  --{name}{placeholder}{mark}\n      {}",
            schema
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or_default()
        );
    }
    if !usage.is_empty() {
        println!("\n  Positional values fill {usage} in order (a ref like e12 goes to --ref).");
    }
    println!(
        "\n  --socket <path>     Unix domain socket path\n  --data-dir <path>   State directory path\n  --json '<object>'   all arguments as one JSON object\n  --output <path>     where to save images"
    );
    if boolean {
        println!(
            "\n  Boolean options need no value: `--name` turns one on, `--name false` or `--no-name` off."
        );
    }
}

fn variants(schema: &Value) -> Vec<&Value> {
    match schema
        .get("anyOf")
        .or_else(|| schema.get("oneOf"))
        .and_then(Value::as_array)
    {
        Some(list) => list.iter().collect(),
        None => vec![schema],
    }
}

fn types(schema: &Value) -> Vec<&str> {
    match schema.get("type") {
        Some(Value::String(kind)) => vec![kind.as_str()],
        Some(Value::Array(kinds)) => kinds.iter().filter_map(Value::as_str).collect(),
        _ => Vec::new(),
    }
}

fn kinds(schema: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for variant in variants(schema) {
        for kind in types(variant) {
            if !out.iter().any(|k| k == kind) {
                out.push(kind.to_owned());
            }
        }
    }
    if out.is_empty() {
        out.push("json".into());
    }
    out
}

fn matches(schema: &Value, value: &Value) -> bool {
    variants(schema).into_iter().any(|variant| {
        let kinds = types(variant);
        let typed = kinds.is_empty()
            || kinds.iter().any(|kind| match *kind {
                "string" => value.is_string(),
                "integer" => value.is_i64() || value.is_u64(),
                "number" => value.is_number(),
                "boolean" => value.is_boolean(),
                "array" => value.is_array(),
                "object" => value.is_object(),
                "null" => value.is_null(),
                _ => true,
            });
        let listed = variant
            .get("enum")
            .and_then(Value::as_array)
            .is_none_or(|options| options.contains(value));
        typed && listed
    })
}

fn tab_id(value: &str) -> anyhow::Result<Value> {
    if value.is_empty() {
        bail!("--tab takes a tab id or chosen id, not {value:?}");
    }
    Ok(match browse_core::tab_argument(&Value::String(value.to_owned()))? {
        browse_core::TabArg::Id(tab) => Value::from(tab),
        browse_core::TabArg::Chosen(chosen) => Value::String(chosen),
    })
}

fn coerce(key: &str, schema: &Value, raw: String) -> anyhow::Result<Value> {
    if let Ok(parsed) = serde_json::from_str::<Value>(&raw)
        && matches(schema, &parsed)
    {
        return Ok(parsed);
    }
    let text = Value::String(raw);
    if matches(schema, &text) {
        return Ok(text);
    }
    let raw = text.as_str().unwrap_or_default();
    let options: Vec<String> = variants(schema)
        .iter()
        .filter_map(|v| v.get("enum")?.as_array())
        .flatten()
        .map(|v| v.to_string())
        .collect();
    if options.is_empty() {
        bail!("--{key} takes {}, not {raw:?}", kinds(schema).join(" or "));
    }
    bail!("--{key} is one of {}, not {raw:?}", options.join(", "));
}

fn check(name: &str, properties: &Map<String, Value>, arguments: &Map<String, Value>) -> anyhow::Result<()> {
    for (key, value) in arguments {
        if let Some(schema) = properties.get(key)
            && !matches(schema, value)
        {
            bail!(
                "{name}: {key} takes {}, not {value}; see `hudson-browse {name} --help`",
                kinds(schema).join(" or ")
            );
        }
    }
    Ok(())
}

pub fn split_globals(args: &[String]) -> (Vec<String>, Vec<String>) {
    let mut globals = Vec::new();
    let mut i = 0;
    while let Some(flag) = args.get(i).and_then(|a| a.strip_prefix("--")) {
        let name = flag.split_once('=').map_or(flag, |(name, _)| name);
        if !GLOBAL_FLAGS.contains(&name) {
            break;
        }
        globals.push(args[i].clone());
        i += 1;
        if !flag.contains('=')
            && let Some(value) = args.get(i)
        {
            globals.push(value.clone());
            i += 1;
        }
    }
    (globals, args[i..].to_vec())
}

struct ParsedCall {
    arguments: Map<String, Value>,
    output: Option<PathBuf>,
    socket: Option<PathBuf>,
    data_dir: Option<PathBuf>,
}

enum ParseResult {
    Help,
    Call(ParsedCall),
}

fn parse(spec: &ToolSpec, args: &[String]) -> anyhow::Result<ParseResult> {
    let name = spec.name.as_str();
    let properties = properties(spec);
    let resolve = |flag: &str| -> anyhow::Result<String> {
        [flag.to_owned(), flag.replace('-', "_"), camel(flag)]
            .into_iter()
            .find(|c| properties.contains_key(c))
            .with_context(|| format!("{name} has no option --{flag}; see `hudson-browse {name} --help`"))
    };
    let mut arguments = Map::new();
    let (mut tab, mut output, mut positional) = (None, None, Vec::new());
    let mut socket = env_path("HUDSON_BROWSE_SOCKET");
    let mut data_dir = env_path("HUDSON_BROWSE_DATA_DIR");
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        i += 1;
        let Some(flag) = arg.strip_prefix("--").filter(|f| !f.is_empty()) else {
            positional.push(arg.clone());
            continue;
        };
        let (flag, inline) = match flag.split_once('=') {
            Some((f, v)) => (f, Some(v.to_owned())),
            None => (flag, None),
        };
        let take = |i: &mut usize| -> Option<String> {
            let next = args.get(*i).filter(|n| !n.starts_with("--")).cloned();
            if next.is_some() {
                *i += 1;
            }
            next
        };
        match flag {
            "help" | "h" => {
                return Ok(ParseResult::Help);
            }
            "file" if name == "execute" && !properties.contains_key("file") => {
                let path = inline.or_else(|| take(&mut i)).context("--file needs a path")?;
                let code = if path == "-" {
                    let mut code = String::new();
                    std::io::Read::read_to_string(&mut std::io::stdin(), &mut code)
                        .context("can't read the code from stdin")?;
                    code
                } else {
                    std::fs::read_to_string(&path).with_context(|| format!("can't read {path}"))?
                };
                arguments.insert("code".into(), Value::String(code));
            }
            "json" | "tab" | "output" | "socket" | "data-dir" => {
                let value = inline
                    .or_else(|| take(&mut i))
                    .with_context(|| format!("--{flag} needs a value"))?;
                match flag {
                    "json" => {
                        match serde_json::from_str(&value).context("--json must be a JSON object")? {
                            Value::Object(map) => arguments.extend(map),
                            _ => bail!("--json must be a JSON object"),
                        }
                    }
                    "tab" => tab = Some(tab_id(&value)?),
                    "output" => output = Some(PathBuf::from(value)),
                    "socket" => socket = Some(PathBuf::from(value)),
                    "data-dir" => data_dir = Some(PathBuf::from(value)),
                    _ => unreachable!(),
                }
            }
            _ => {
                if let Some(negated) = flag.strip_prefix("no-").filter(|_| inline.is_none())
                    && let Ok(key) = resolve(negated)
                {
                    arguments.insert(key, Value::Bool(false));
                    continue;
                }
                let key = resolve(flag)?;
                let schema = &properties[&key];
                let boolean = kinds(schema) == ["boolean"];
                let literal = if boolean && inline.is_none() {
                    args.get(i)
                        .filter(|next| matches!(next.as_str(), "true" | "false"))
                        .cloned()
                } else {
                    None
                };
                let value = match inline {
                    Some(raw) => coerce(flag, schema, raw)?,
                    None if boolean => match literal {
                        Some(raw) => {
                            i += 1;
                            Value::Bool(raw == "true")
                        }
                        None => Value::Bool(true),
                    },
                    None => match take(&mut i) {
                        Some(raw) => coerce(flag, schema, raw)?,
                        None => bail!("--{flag} needs a value; see `hudson-browse {name} --help`"),
                    },
                };
                arguments.insert(key, value);
            }
        }
    }
    if let Some(tab) = tab {
        if !properties.contains_key("tab") {
            bail!("{name} doesn't act on a tab; leave out --tab");
        }
        arguments.insert("tab".into(), tab);
    }
    for value in positional {
        let key = slot(spec, &arguments, &value)
            .with_context(|| format!("unexpected argument {value:?}; see `hudson-browse {name} --help`"))?;
        let parsed = coerce(&key, &properties[&key], value)?;
        arguments.insert(key, parsed);
    }
    Ok(ParseResult::Call(ParsedCall {
        arguments,
        output,
        socket,
        data_dir,
    }))
}

pub fn call(name: &str, args: &[String]) -> anyhow::Result<i32> {
    let local = relay::specs(None, None);
    let Some(spec) = local
        .iter()
        .find(|s| s.name == name)
        .or_else(|| local.iter().find(|s| s.name == name.replace('-', "_")))
    else {
        eprintln!("Unknown command or tool: {name}. Run `hudson-browse --help`.");
        return Ok(2);
    };
    let name = spec.name.as_str();
    let parsed = match parse(spec, args)? {
        ParseResult::Help => {
            help(spec);
            return Ok(0);
        }
        ParseResult::Call(parsed) => parsed,
    };
    check(name, &properties(spec), &parsed.arguments)?;
    let socket = parsed
        .socket
        .context("calling a tool requires --socket <path> (or HUDSON_BROWSE_SOCKET)")?;
    let data_dir = parsed
        .data_dir
        .context("calling a tool requires --data-dir <path> (or HUDSON_BROWSE_DATA_DIR)")?;

    if let Some(dir) = parsed
        .output
        .as_ref()
        .and_then(|p| p.parent())
        .filter(|d| !d.as_os_str().is_empty())
    {
        std::fs::create_dir_all(dir)
            .with_context(|| format!("can't create {} for --output", dir.display()))?;
    }
    let request = ToolCallRequest {
        name: name.into(),
        arguments: Value::Object(parsed.arguments),
    };
    let result = match relay::call(&socket, &data_dir, &request) {
        Ok(result) => result,
        Err(error) => {
            eprintln!("hudson-browse: {error:#}");
            return Ok(4);
        }
    };
    let mut images = 0;
    for content in &result.content {
        match content {
            Content::Text { text } => println!("{text}"),
            Content::Image { data, mime_type } => {
                let ext = mime_type.rsplit('/').next().unwrap_or("png").replace("jpeg", "jpg");
                let file = match &parsed.output {
                    Some(path) if images == 0 => path.clone(),
                    Some(path) => path.with_extension(format!("{images}.{ext}")),
                    None => {
                        let dir = data_dir.join("output");
                        std::fs::create_dir_all(&dir)
                            .with_context(|| format!("can't create {}", dir.display()))?;
                        dir.join(format!("{name}-{:x}.{ext}", session::random_u64() as u32))
                    }
                };
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(data)
                    .context("bad image data")?;
                std::fs::write(&file, bytes)
                    .with_context(|| format!("can't write {}", file.display()))?;
                println!("{}", file.display());
                images += 1;
            }
        }
    }
    Ok(i32::from(result.is_error))
}
