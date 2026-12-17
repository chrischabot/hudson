// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/rust/crates/browse-relay/src/secrets.rs
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
//! The relay token, in the data root and readable only by this user: every HTTP API request carries it.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;

use anyhow::anyhow;
use browse_core::{
    Arg, Browser, CallOptions, DriverError, Evaluated, Frame, KeyEvent, Modifiers, Realm, Receiver, RemoteRef,
    Returns, TabArg, TabDriver, TabId, World,
};
use bytes::Bytes;
use http_body_util::Full;
use hyper::{Response, StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};
use zeroize::{Zeroize, Zeroizing};

use crate::browser::RelayBrowser;
use crate::paths::{self, Paths};
use crate::relay::Relay;
use crate::serve::json_response;
use crate::util::{b64url, random_bytes};

fn valid_token(value: &str) -> bool {
    value.len() == 43 && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// This install's relay token, created on first use (atomically: a concurrent creator's file wins).
pub fn relay_token(paths: &Paths) -> anyhow::Result<String> {
    let file = paths.relay_token();
    let read = |file: &Path| -> Option<String> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Ok(meta) = std::fs::metadata(file)
                && meta.permissions().mode() & 0o077 != 0 {
                    let _ = std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600));
                }
        }
        std::fs::read_to_string(file).ok().map(|text| text.trim().to_string())
    };
    if let Some(existing) = read(&file).filter(|t| valid_token(t)) {
        return Ok(existing);
    }
    let token = b64url(&random_bytes::<32>());
    let temporary = file.with_extension(format!("{}.tmp", crate::util::random_hex(6)));
    paths::write_private(&temporary, format!("{token}\n").as_bytes())?;
    let linked = std::fs::hard_link(&temporary, &file);
    if linked.is_err() {
        if read(&file).is_some_and(|t| valid_token(&t)) {
            let _ = std::fs::remove_file(&temporary);
        } else {
            std::fs::rename(&temporary, &file)?;
        }
    } else {
        let _ = std::fs::remove_file(&temporary);
    }
    read(&file).filter(|t| valid_token(t)).ok_or_else(|| anyhow!("Could not create {}", file.display()))
}

/// Site secrets were removed in browse 0.0.17: delete what earlier versions stored (site secrets, secret profiles).
pub fn remove_stored_secrets(paths: &Paths) {
    for folder in ["site-secrets", "secrets"] {
        let _ = std::fs::remove_dir_all(paths.data.join(folder));
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FillSecretKind {
    Login,
    Password,
    Totp,
    Card,
    Identity,
}

impl FillSecretKind {
    fn as_str(self) -> &'static str {
        match self {
            FillSecretKind::Login => "login",
            FillSecretKind::Password => "password",
            FillSecretKind::Totp => "totp",
            FillSecretKind::Card => "card",
            FillSecretKind::Identity => "identity",
        }
    }
}

fn deserialize_zeroizing_string<'de, D>(deserializer: D) -> Result<Zeroizing<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    struct ZeroizingVisitor;
    impl<'de> serde::de::Visitor<'de> for ZeroizingVisitor {
        type Value = Zeroizing<String>;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("a string")
        }

        fn visit_str<E>(self, v: &str) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(Zeroizing::new(v.to_owned()))
        }

        fn visit_string<E>(self, v: String) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(Zeroizing::new(v))
        }
    }
    deserializer.deserialize_string(ZeroizingVisitor)
}

#[derive(Deserialize)]
struct FillSecretField {
    role: String,
    #[serde(deserialize_with = "deserialize_zeroizing_string")]
    value: Zeroizing<String>,
    #[serde(default)]
    selector: Option<String>,
}

#[derive(Deserialize)]
struct FillSecretRequest {
    tab: Value,
    #[serde(rename = "expectedOrigin")]
    expected_origin: String,
    kind: FillSecretKind,
    fields: Vec<FillSecretField>,
    #[serde(default)]
    submit: bool,
}

fn fill_err(status: StatusCode, code: &str, message: &str) -> Response<Full<Bytes>> {
    json_response(status, &json!({ "error": message, "code": code }))
}

fn normalize_expected_origin(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    let parsed = url::Url::parse(trimmed).map_err(|_| "expectedOrigin must be a valid http(s) origin")?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("expectedOrigin must use http or https");
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("expectedOrigin must be a bare origin without credentials, query, or fragment");
    }
    if !matches!(parsed.path(), "" | "/") {
        return Err("expectedOrigin must not contain a path");
    }
    let origin = parsed.origin().ascii_serialization();
    if origin == "null" {
        return Err("expectedOrigin must not be opaque");
    }
    Ok(origin)
}

fn is_allowed_role(role: &str) -> bool {
    if matches!(
        role,
        "username"
            | "email"
            | "password"
            | "totp"
            | "cc-number"
            | "cc-exp"
            | "cc-exp-month"
            | "cc-exp-year"
            | "cc-csc"
            | "cc-name"
    ) {
        return true;
    }
    let rest = role.strip_prefix("shipping-").or_else(|| role.strip_prefix("billing-"));
    match rest {
        Some(suffix) if !suffix.is_empty() => suffix
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'),
        _ => false,
    }
}

fn origin_of_http_url(raw: &str) -> Option<String> {
    let parsed = url::Url::parse(raw).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let origin = parsed.origin().ascii_serialization();
    (origin != "null").then_some(origin)
}

fn is_payment_processor_host(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    const EXACT_OR_SUB: &[&str] = &[
        "stripe.com",
        "stripe.network",
        "braintreegateway.com",
        "braintree-api.com",
        "adyen.com",
        "shop.app",
        "shopify.com",
        "shopifyinc.com",
        "squareup.com",
        "squarecdn.com",
        "paypal.com",
        "verygoodsecurity.com",
        "cardinalcommerce.com",
    ];
    EXACT_OR_SUB
        .iter()
        .any(|pat| host == *pat || host.ends_with(&format!(".{pat}")))
}

fn frame_rank(frame: &Frame, is_main: bool, expected_origin: &str, kind: FillSecretKind) -> Option<u8> {
    if crate::guardrails::is_restricted_url(&frame.url) || frame.url.starts_with("chrome-error://") {
        return None;
    }
    if is_main {
        return Some(0);
    }
    if let Some(origin) = origin_of_http_url(&frame.url) {
        if origin == expected_origin {
            return Some(1);
        }
        if kind == FillSecretKind::Card
            && let Ok(parsed) = url::Url::parse(&frame.url)
            && parsed.host_str().is_some_and(is_payment_processor_host)
        {
            return Some(2);
        }
        return Some(3);
    }
    if frame.url.is_empty() || frame.url.starts_with("about:") {
        return Some(4);
    }
    None
}

fn check_tab_writable(relay: &Relay, tab: TabId) -> Result<(), (StatusCode, &'static str, String)> {
    let st = relay.st();
    let Some(entry) = st.tabs.get(&tab) else {
        return Err((StatusCode::NOT_FOUND, "tab-not-found", format!("Tab {tab} is not available")));
    };
    if entry.options.read_only {
        return Err((
            StatusCode::FORBIDDEN,
            "read-only",
            browse_core::read_only_refusal("fill-secret"),
        ));
    }
    if entry.owner_in_control {
        return Err((
            StatusCode::CONFLICT,
            "owner_in_control",
            format!("owner_in_control: the owner is currently controlling tab {tab}"),
        ));
    }
    if st.handoffs.contains_key(&tab) {
        return Err((
            StatusCode::CONFLICT,
            "handoff_active",
            format!("a handoff is waiting on the user in tab {tab}"),
        ));
    }
    Ok(())
}

const FIND_FIELDS_FN: &str = r#"function (spec) {
  const kind = spec.kind;
  const reqFields = Array.isArray(spec.fields) ? spec.fields : [];
  const hasExplicitEmail = reqFields.some((f) => f.role === "email");

  const collectControls = (root, out, seen) => {
    const nodes = root.querySelectorAll("input, textarea, select, [contenteditable], *");
    for (const node of nodes) {
      if (!seen.has(node)) {
        const tag = node.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || node.isContentEditable) {
          seen.add(node);
          out.push(node);
        }
      }
      if (node.shadowRoot) {
        collectControls(node.shadowRoot, out, seen);
      }
    }
  };

  const isVisibleEnabled = (el) => {
    if (el.disabled) return false;
    if (el.closest && el.closest("[aria-hidden='true']")) return false;
    const tag = el.tagName;
    if (tag === "INPUT") {
      const t = (el.type || "text").toLowerCase();
      if (t === "hidden" || t === "submit" || t === "button" || t === "reset" || t === "image" || t === "checkbox" || t === "radio" || t === "file" || t === "range" || t === "color") {
        return false;
      }
    }
    if (tag !== "SELECT" && el.readOnly) return false;
    if (typeof el.checkVisibility === "function") {
      if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
    } else {
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity || "1") <= 0) return false;
    }
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    return true;
  };

  const labelText = (el) => {
    const parts = [];
    if (el.getAttribute("aria-label")) parts.push(el.getAttribute("aria-label"));
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      for (const id of labelledBy.split(/\s+/)) {
        const ref = document.getElementById(id);
        if (ref && ref.textContent) parts.push(ref.textContent);
      }
    }
    if (el.labels) {
      for (const lbl of el.labels) {
        if (lbl && lbl.textContent) parts.push(lbl.textContent);
      }
    } else if (el.id) {
      try {
        const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lbl && lbl.textContent) parts.push(lbl.textContent);
      } catch {}
    }
    const parentLabel = el.closest && el.closest("label");
    if (parentLabel && parentLabel.textContent) parts.push(parentLabel.textContent);
    if (el.placeholder) parts.push(el.placeholder);
    return parts.join(" ").trim().toLowerCase();
  };

  const identText = (el) => {
    return [
      el.name || "",
      el.id || "",
      el.getAttribute("data-elements-stable-field-name") || "",
      el.getAttribute("data-testid") || "",
      el.getAttribute("data-qa") || "",
    ].join(" ").trim().toLowerCase();
  };

  const acInfo = (el) => {
    const raw = (el.getAttribute("autocomplete") || "").trim().toLowerCase();
    if (!raw) return { section: "", token: "" };
    const parts = raw.split(/\s+/);
    let section = "";
    for (const p of parts) {
      if (p === "shipping" || p === "billing") section = p;
    }
    const token = parts[parts.length - 1] || "";
    return { section, token };
  };

  const mapAddressRole = (suffix) => {
    switch (suffix) {
      case "name": return { ac: ["name"], re: /(?:full.?name|recipient|your.?name|^name$)/i };
      case "first-name":
      case "given-name": return { ac: ["given-name"], re: /(?:first.?name|given.?name|fname)/i };
      case "last-name":
      case "family-name": return { ac: ["family-name"], re: /(?:last.?name|family.?name|surname|lname)/i };
      case "address":
      case "street":
      case "address-line1":
      case "street-address": return { ac: ["street-address", "address-line1"], re: /(?:street|address.?1|address.?line.?1|addr1|^address$)/i };
      case "address-line2":
      case "apt": return { ac: ["address-line2"], re: /(?:address.?2|address.?line.?2|apt|suite|unit)/i };
      case "city":
      case "address-level2": return { ac: ["address-level2"], re: /(?:city|town|locality)/i };
      case "state":
      case "province":
      case "region":
      case "address-level1": return { ac: ["address-level1"], re: /(?:state|province|region)/i };
      case "zip":
      case "postal":
      case "postal-code": return { ac: ["postal-code"], re: /(?:zip|postal|postcode)/i };
      case "country": return { ac: ["country", "country-name"], re: /(?:country)/i };
      case "phone":
      case "tel": return { ac: ["tel", "tel-national"], re: /(?:phone|tel|mobile)/i };
      case "email": return { ac: ["email"], re: /(?:email|e-mail)/i };
      default: return { ac: [suffix], re: new RegExp(suffix.replace(/[-_]+/g, ".?"), "i") };
    }
  };

  const scoreRole = (el, role) => {
    const tag = el.tagName;
    const type = tag === "INPUT" ? (el.type || "text").toLowerCase() : "";
    const { section, token } = acInfo(el);
    const idn = identText(el);
    const lbl = labelText(el);
    const combo = idn + " " + lbl;

    if (role === "password") {
      if (token === "current-password" || token === "new-password") return 100;
      if (token === "one-time-code" || token === "cc-csc" || token === "cc-number") return 0;
      if (type === "password") return 80;
      if (/(?:password|passwd|passphrase)/i.test(combo)) return 50;
      return 0;
    }
    const isMaskedDigitRole = role === "cc-csc" || role === "totp" || role === "cc-number";
    if (type === "password" && !isMaskedDigitRole) return 0;
    if (isMaskedDigitRole) {
      if (token === "current-password" || token === "new-password") return 0;
      if (type === "password" && /(?:password|passwd|passphrase)/i.test(combo)) {
        const stableName = el.getAttribute("data-elements-stable-field-name");
        const hasExplicitMaskedSignal =
          (role === "cc-csc" && (token === "cc-csc" || stableName === "cardCvc" || /(?:cc[-_]?csc|cvv|cvc|csc|cardcvc|security.?code|verification.?code)/i.test(combo))) ||
          (role === "totp" && (token === "one-time-code" || /(?:totp|otp|2fa|mfa|verification.?code|auth.?code|passcode|one.?time|authenticator|6-digit)/i.test(combo))) ||
          (role === "cc-number" && (token === "cc-number" || stableName === "cardNumber" || /(?:card.?num|cc[-_]?num|cardnumber|ccnum|card.?number|credit.?card|debit.?card)/i.test(combo)));
        if (!hasExplicitMaskedSignal) return 0;
      }
    }

    if (role === "email") {
      if (token === "email") return 100;
      if (type === "email") return 80;
      if (/(?:e-?mail|email.?address)/i.test(idn)) return 50;
      if (/(?:e-?mail|email.?address)/i.test(lbl)) return 35;
      return 0;
    }

    if (role === "username") {
      if (token === "username") return 100;
      if (/(?:user.?name|userid|login|account|handle)/i.test(idn)) return 55;
      if (/(?:user.?name|login|account)/i.test(lbl)) return 38;
      if (!hasExplicitEmail) {
        if (token === "email") return 45;
        if (type === "email") return 40;
        if (/(?:e-?mail)/i.test(combo)) return 32;
      }
      if ((kind === "login") && (type === "text" || type === "") && !/(?:search|query|filter|otp|totp|code|card|cvv|cvc)/i.test(combo)) {
        return 10;
      }
      return 0;
    }

    if (role === "totp") {
      if (token === "one-time-code") return 100;
      if (/(?:totp|otp|2fa|mfa|verification.?code|auth.?code|passcode|one.?time)/i.test(idn)) return 60;
      if (/(?:totp|otp|2fa|mfa|verification.?code|authenticator|one.?time.?code|6-digit)/i.test(lbl)) return 45;
      if (el.maxLength === 1 && el.getAttribute("inputmode") === "numeric") return 25;
      return 0;
    }

    if (role === "cc-number") {
      if (/(?:cvv|cvc|csc|security.?code|expir|exp.?month|exp.?year|zip|postal)/i.test(combo) && token !== "cc-number") return 0;
      if (token === "cc-number") return 100;
      if (el.getAttribute("data-elements-stable-field-name") === "cardNumber") return 90;
      if (/(?:card.?num|cc[-_]?num|cardnumber|ccnum)/i.test(idn)) return 65;
      if (/(?:card.?number|credit.?card|debit.?card)/i.test(lbl)) return 50;
      return 0;
    }

    if (role === "cc-exp") {
      if (/(?:month|year|cvv|cvc|csc)/i.test(combo) && token !== "cc-exp") return 0;
      if (token === "cc-exp") return 100;
      if (el.getAttribute("data-elements-stable-field-name") === "cardExpiry") return 90;
      if (/(?:cc[-_]?exp|expir|exp[-_]?date|cardexpiry)/i.test(idn)) return 65;
      if (/(?:expir|mm\s*\/\s*yy)/i.test(lbl)) return 50;
      return 0;
    }

    if (role === "cc-exp-month") {
      if (token === "cc-exp-month") return 100;
      if (/(?:exp[-_]?month|cc[-_]?exp[-_]?month|month)/i.test(idn)) return 60;
      if (/(?:expir.*month|month)/i.test(lbl)) return 40;
      return 0;
    }

    if (role === "cc-exp-year") {
      if (token === "cc-exp-year") return 100;
      if (/(?:exp[-_]?year|cc[-_]?exp[-_]?year|year)/i.test(idn)) return 60;
      if (/(?:expir.*year|year)/i.test(lbl)) return 40;
      return 0;
    }

    if (role === "cc-csc") {
      if (token === "cc-csc") return 100;
      if (el.getAttribute("data-elements-stable-field-name") === "cardCvc") return 90;
      if (/(?:cc[-_]?csc|cvv|cvc|csc|cardcvc|security.?code)/i.test(idn)) return 65;
      if (/(?:cvv|cvc|csc|security.?code|verification.?code)/i.test(lbl)) return 50;
      return 0;
    }

    if (role === "cc-name") {
      if (token === "cc-name") return 100;
      if (/(?:cc[-_]?name|card.?holder|name.?on.?card)/i.test(idn)) return 60;
      if (/(?:name.?on.?card|card.?holder)/i.test(lbl)) return 45;
      return 0;
    }

    if (role.startsWith("shipping-") || role.startsWith("billing-")) {
      const wantSection = role.startsWith("shipping-") ? "shipping" : "billing";
      const suffix = role.slice(wantSection.length + 1);
      const mapped = mapAddressRole(suffix);
      let s = 0;
      if (mapped.ac.includes(token)) s += 90;
      else if (mapped.re.test(idn)) s += 55;
      else if (mapped.re.test(lbl)) s += 40;
      if (s > 0 && section === wantSection) s += 20;
      else if (s > 0 && idn.includes(wantSection)) s += 10;
      else if (s > 0 && section && section !== wantSection) s = Math.max(1, s - 30);
      return s;
    }

    return 0;
  };

  const all = [];
  collectControls(document, all, new Set());
  const visible = all.filter(isVisibleEnabled);

  const elements = [];
  const elemIndexMap = new Map();
  const register = (el) => {
    if (elemIndexMap.has(el)) return elemIndexMap.get(el);
    const idx = elements.length;
    elements.push(el);
    elemIndexMap.set(el, idx);
    return idx;
  };

  const matched = [];
  for (const req of reqFields) {
    if (req.selector) {
      let chosen = [];
      try {
        chosen = Array.from(document.querySelectorAll(req.selector)).filter(isVisibleEnabled);
      } catch {}
      if (chosen.length === 0) {
        chosen = visible.filter((el) => {
          try { return el.matches(req.selector); } catch { return false; }
        });
      }
      for (const el of chosen) {
        const elemIndex = register(el);
        matched.push({
          fieldIndex: req.index,
          elemIndex,
          score: 1000,
          isSelect: el.tagName === "SELECT",
          maxLen1: el.tagName === "INPUT" && el.maxLength === 1,
        });
      }
      continue;
    }
    for (const el of visible) {
      const score = scoreRole(el, req.role);
      if (score > 0) {
        const elemIndex = register(el);
        matched.push({
          fieldIndex: req.index,
          elemIndex,
          score,
          isSelect: el.tagName === "SELECT",
          maxLen1: el.tagName === "INPUT" && el.maxLength === 1,
        });
      }
    }
  }
  return { matched, elements };
}"#;

#[derive(Deserialize)]
struct JsMatch {
    #[serde(rename = "fieldIndex")]
    field_index: usize,
    #[serde(rename = "elemIndex")]
    elem_index: usize,
    score: i64,
    #[serde(rename = "isSelect")]
    is_select: bool,
    #[serde(rename = "maxLen1")]
    max_len_1: bool,
}

struct Candidate {
    frame_id: browse_core::FrameId,
    frame_rank: u8,
    field_index: usize,
    score: i64,
    elem: RemoteRef,
    is_select: bool,
    max_len_1: bool,
}

fn ascii_char_key_def(c: char) -> Option<(String, String, Modifiers)> {
    let s = c.to_string();
    if c.is_ascii_lowercase() {
        return Some((s, format!("Key{}", c.to_ascii_uppercase()), Modifiers::NONE));
    }
    if c.is_ascii_uppercase() {
        return Some((s, format!("Key{c}"), Modifiers::SHIFT));
    }
    if c.is_ascii_digit() {
        return Some((s, format!("Digit{c}"), Modifiers::NONE));
    }
    let shifted_digits = [(')', '0'), ('!', '1'), ('@', '2'), ('#', '3'), ('$', '4'), ('%', '5'), ('^', '6'), ('&', '7'), ('*', '8'), ('(', '9')];
    if let Some((_, digit)) = shifted_digits.iter().find(|(sym, _)| *sym == c) {
        return Some((s, format!("Digit{digit}"), Modifiers::SHIFT));
    }
    let punctuation: [(char, char, &str); 11] = [
        ('`', '~', "Backquote"),
        ('-', '_', "Minus"),
        ('=', '+', "Equal"),
        ('[', '{', "BracketLeft"),
        (']', '}', "BracketRight"),
        ('\\', '|', "Backslash"),
        (';', ':', "Semicolon"),
        ('\'', '"', "Quote"),
        (',', '<', "Comma"),
        ('.', '>', "Period"),
        ('/', '?', "Slash"),
    ];
    for (plain, shifted, code) in punctuation {
        if c == plain {
            return Some((s, code.to_string(), Modifiers::NONE));
        }
        if c == shifted {
            return Some((s, code.to_string(), Modifiers::SHIFT));
        }
    }
    if c == ' ' {
        return Some((" ".into(), "Space".into(), Modifiers::NONE));
    }
    None
}

async fn type_secret_via_keys(driver: &Arc<dyn TabDriver>, text: &str) -> Result<(), DriverError> {
    for ch in text.chars() {
        if let Some((key, code, modifiers)) = ascii_char_key_def(ch) {
            let key_str = Zeroizing::new(key);
            let text_str = key_str.clone();
            driver
                .key(KeyEvent {
                    down: true,
                    key: (*key_str).clone(),
                    code: code.clone(),
                    text: (*text_str).clone(),
                    modifiers,
                    mac: cfg!(target_os = "macos"),
                })
                .await?;
            driver
                .key(KeyEvent {
                    down: false,
                    key: (*key_str).clone(),
                    code,
                    text: String::new(),
                    modifiers,
                    mac: cfg!(target_os = "macos"),
                })
                .await?;
        } else {
            let mut buf = [0u8; 4];
            let s = ch.encode_utf8(&mut buf);
            driver.insert_text(s).await?;
            buf.zeroize();
        }
    }
    Ok(())
}

async fn press_enter(driver: &Arc<dyn TabDriver>) -> Result<(), DriverError> {
    driver
        .key(KeyEvent {
            down: true,
            key: "Enter".into(),
            code: "Enter".into(),
            text: "\r".into(),
            modifiers: Modifiers::NONE,
            mac: cfg!(target_os = "macos"),
        })
        .await?;
    driver
        .key(KeyEvent {
            down: false,
            key: "Enter".into(),
            code: "Enter".into(),
            text: String::new(),
            modifiers: Modifiers::NONE,
            mac: cfg!(target_os = "macos"),
        })
        .await
}

fn map_driver_err_status(err: &DriverError) -> (StatusCode, &'static str) {
    match err {
        DriverError::Refused(msg) if msg.contains("owner_in_control") => (StatusCode::CONFLICT, "owner_in_control"),
        DriverError::Refused(msg) if msg.contains("handoff") => (StatusCode::CONFLICT, "handoff_active"),
        DriverError::Refused(_) => (StatusCode::FORBIDDEN, "read-only"),
        DriverError::Closed(_) => (StatusCode::GONE, "tab-closed"),
        DriverError::Stale => (StatusCode::CONFLICT, "stale-frame"),
        DriverError::Timeout(_) => (StatusCode::GATEWAY_TIMEOUT, "timeout"),
        _ => (StatusCode::INTERNAL_SERVER_ERROR, "driver-error"),
    }
}

pub(crate) async fn handle_fill_secret(relay: &Arc<Relay>, raw: Zeroizing<Vec<u8>>) -> Response<Full<Bytes>> {
    let parsed: Result<FillSecretRequest, _> = serde_json::from_slice(&raw);
    drop(raw);
    let mut req = match parsed {
        Ok(req) => req,
        Err(_) => return fill_err(StatusCode::BAD_REQUEST, "invalid-request", "Invalid fill-secret JSON request"),
    };

    let expected_origin = match normalize_expected_origin(&req.expected_origin) {
        Ok(origin) => origin,
        Err(msg) => return fill_err(StatusCode::BAD_REQUEST, "invalid-request", msg),
    };
    if req.fields.is_empty() {
        return fill_err(StatusCode::BAD_REQUEST, "invalid-request", "fields must not be empty");
    }
    for field in &req.fields {
        if !is_allowed_role(&field.role) {
            return fill_err(
                StatusCode::BAD_REQUEST,
                "invalid-request",
                &format!("Unsupported secret field role: {}", field.role),
            );
        }
        if field.value.is_empty() {
            return fill_err(
                StatusCode::BAD_REQUEST,
                "invalid-request",
                &format!("Secret field value for {} must not be empty", field.role),
            );
        }
        if let Some(sel) = &field.selector
            && sel.trim().is_empty()
        {
            return fill_err(StatusCode::BAD_REQUEST, "invalid-request", "selector must not be blank");
        }
    }

    let tab = match browse_core::tab_argument(&req.tab) {
        Ok(TabArg::Id(id)) => id,
        Ok(TabArg::Chosen(name)) => match relay.resolve_chosen_tab(&name) {
            Ok(id) => id,
            Err(err) => return fill_err(StatusCode::NOT_FOUND, "tab-not-found", &format!("{err:#}")),
        },
        Err(err) => return fill_err(StatusCode::BAD_REQUEST, "invalid-request", &format!("{err:#}")),
    };

    relay.await_tab(tab).await;
    if let Err(err) = relay.usable_tab(tab) {
        return fill_err(StatusCode::NOT_FOUND, "tab-not-found", &format!("{err:#}"));
    }
    if let Err((status, code, msg)) = check_tab_writable(relay, tab) {
        return fill_err(status, code, &msg);
    }

    let driver = match RelayBrowser(relay.clone()).tab_driver(tab).await {
        Ok(driver) => driver,
        Err(err) => return fill_err(StatusCode::NOT_FOUND, "tab-not-found", &format!("{err:#}")),
    };

    let frames = match driver.frames().await {
        Ok(frames) if !frames.is_empty() => frames,
        Ok(_) => return fill_err(StatusCode::CONFLICT, "no-frames", "Tab has no active frames"),
        Err(err) => {
            let (status, code) = map_driver_err_status(&err);
            return fill_err(status, code, &err.to_string());
        }
    };

    let main_frame = &frames[0];
    let origin_eval = driver
        .evaluate(
            &Realm {
                frame: main_frame.id.clone(),
                world: World::Isolated,
            },
            "[location.origin, location.href]",
            CallOptions {
                returns: Returns::Json,
                await_promise: false,
                user_activation: false,
            },
        )
        .await;

    let (live_origin, live_href) = match origin_eval {
        Ok(Ok(Evaluated::Json(Value::Array(arr)))) if arr.len() >= 2 => (
            arr[0].as_str().unwrap_or_default().to_string(),
            arr[1].as_str().unwrap_or_default().to_string(),
        ),
        Ok(Err(js)) => {
            return fill_err(
                StatusCode::FORBIDDEN,
                "origin-mismatch",
                &format!("Could not verify live tab origin: {}", js.message),
            );
        }
        Err(err) => {
            let (status, code) = map_driver_err_status(&err);
            return fill_err(status, code, &err.to_string());
        }
        _ => {
            return fill_err(
                StatusCode::FORBIDDEN,
                "origin-mismatch",
                "Could not verify live tab origin",
            );
        }
    };

    if !(live_href.starts_with("http://") || live_href.starts_with("https://")) {
        return fill_err(
            StatusCode::FORBIDDEN,
            "origin-mismatch",
            "Refusing to fill secrets on non-http(s) document",
        );
    }
    let Some(parsed_live_origin) = origin_of_http_url(&live_href) else {
        return fill_err(StatusCode::FORBIDDEN, "origin-mismatch", "Live tab URL has opaque origin");
    };
    if live_origin != expected_origin || parsed_live_origin != expected_origin {
        return fill_err(
            StatusCode::FORBIDDEN,
            "origin-mismatch",
            &format!("Tab origin {parsed_live_origin} does not match expectedOrigin {expected_origin}"),
        );
    }
    if !main_frame.url.is_empty()
        && let Some(cached_origin) = origin_of_http_url(&main_frame.url)
        && cached_origin != expected_origin
    {
        return fill_err(
            StatusCode::FORBIDDEN,
            "origin-mismatch",
            "Cached frame origin does not match expectedOrigin",
        );
    }

    let mut ranked_frames: Vec<(u8, usize, &Frame)> = frames
        .iter()
        .enumerate()
        .filter_map(|(idx, frame)| frame_rank(frame, idx == 0, &expected_origin, req.kind).map(|rank| (rank, idx, frame)))
        .collect();
    ranked_frames.sort_by_key(|(rank, idx, _)| (*rank, *idx));

    let fields_spec: Vec<Value> = req
        .fields
        .iter()
        .enumerate()
        .map(|(index, field)| {
            json!({
                "index": index,
                "role": field.role,
                "selector": field.selector,
            })
        })
        .collect();
    let spec_arg = Arg::Json(json!({
        "kind": req.kind.as_str(),
        "fields": fields_spec,
    }));

    let mut transient_refs: Vec<RemoteRef> = Vec::new();
    let mut candidates: Vec<Candidate> = Vec::new();

    for (rank, _, frame) in ranked_frames {
        let realm = Realm {
            frame: frame.id.clone(),
            world: World::Isolated,
        };
        let eval_res = driver
            .call(
                &Receiver::Global(realm),
                FIND_FIELDS_FN,
                std::slice::from_ref(&spec_arg),
                CallOptions {
                    returns: Returns::Ref,
                    await_promise: false,
                    user_activation: false,
                },
            )
            .await;
        let Ok(Ok(Evaluated::Object(obj_ref))) = eval_res else {
            continue;
        };
        let matched_json = driver
            .call(
                &Receiver::Ref(obj_ref.clone()),
                "function() { return this.matched; }",
                &[],
                CallOptions {
                    returns: Returns::Json,
                    await_promise: false,
                    user_activation: false,
                },
            )
            .await;
        let Ok(Ok(Evaluated::Json(matched_val))) = matched_json else {
            driver.release(vec![obj_ref]).await;
            continue;
        };
        let Ok(matches) = serde_json::from_value::<Vec<JsMatch>>(matched_val) else {
            driver.release(vec![obj_ref]).await;
            continue;
        };
        let mut frame_elems: HashMap<usize, RemoteRef> = HashMap::new();
        for m in matches {
            if m.field_index >= req.fields.len() {
                continue;
            }
            let elem = if let Some(existing) = frame_elems.get(&m.elem_index) {
                existing.clone()
            } else {
                let elem_res = driver
                    .call(
                        &Receiver::Ref(obj_ref.clone()),
                        "function(i) { return this.elements[i]; }",
                        &[Arg::Json(json!(m.elem_index))],
                        CallOptions {
                            returns: Returns::Ref,
                            await_promise: false,
                            user_activation: false,
                        },
                    )
                    .await;
                let Ok(Ok(Evaluated::Node(elem_ref) | Evaluated::Object(elem_ref))) = elem_res else {
                    continue;
                };
                transient_refs.push(elem_ref.clone());
                frame_elems.insert(m.elem_index, elem_ref.clone());
                elem_ref
            };
            candidates.push(Candidate {
                frame_id: frame.id.clone(),
                frame_rank: rank,
                field_index: m.field_index,
                score: m.score,
                elem,
                is_select: m.is_select,
                max_len_1: m.max_len_1,
            });
        }
        driver.release(vec![obj_ref]).await;
    }

    candidates.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then_with(|| a.frame_rank.cmp(&b.frame_rank))
            .then_with(|| a.field_index.cmp(&b.field_index))
    });

    let mut assigned: Vec<Option<Candidate>> = (0..req.fields.len()).map(|_| None).collect();
    let mut used_elems: HashSet<(browse_core::FrameId, String)> = HashSet::new();
    for cand in candidates {
        let field_index = cand.field_index;
        if assigned[field_index].is_some() {
            continue;
        }
        let elem_key = (cand.frame_id.clone(), cand.elem.token().to_string());
        if !used_elems.insert(elem_key) {
            continue;
        }
        assigned[field_index] = Some(cand);
    }

    let matched_count = assigned.iter().filter(|a| a.is_some()).count();
    if matched_count == 0 {
        driver.release(transient_refs).await;
        return fill_err(
            StatusCode::UNPROCESSABLE_ENTITY,
            "no-matching-fields",
            "No visible, enabled form fields matched the requested roles",
        );
    }

    if let Err((status, code, msg)) = check_tab_writable(relay, tab) {
        driver.release(transient_refs).await;
        return fill_err(status, code, &msg);
    }

    let last_filled_idx = assigned.iter().rposition(|a| a.is_some());
    let mut filled_roles: Vec<String> = Vec::new();
    let mut frames_touched: HashSet<browse_core::FrameId> = HashSet::new();

    for (idx, maybe_cand) in assigned.into_iter().enumerate() {
        let Some(cand) = maybe_cand else {
            req.fields[idx].value.zeroize();
            continue;
        };
        let is_last = Some(idx) == last_filled_idx;
        let scroll_res = driver
            .call(
                &Receiver::Ref(cand.elem.clone()),
                "function() { this.scrollIntoView({ block: 'center', inline: 'nearest' }); }",
                &[],
                CallOptions {
                    returns: Returns::Json,
                    await_promise: false,
                    user_activation: false,
                },
            )
            .await;
        if let Err(err) = scroll_res {
            driver.release(transient_refs).await;
            let (status, code) = map_driver_err_status(&err);
            return fill_err(status, code, &err.to_string());
        }

        if cand.is_select {
            let select_res = driver
                .call(
                    &Receiver::Ref(cand.elem.clone()),
                    r#"function(val) {
  const needle = String(val).trim().toLowerCase();
  const opts = Array.from(this.options || []);
  let idx = opts.findIndex((o) => String(o.value).trim().toLowerCase() === needle);
  if (idx < 0) idx = opts.findIndex((o) => String(o.textContent || o.label || "").trim().toLowerCase() === needle);
  if (idx < 0) return false;
  this.selectedIndex = idx;
  this.dispatchEvent(new Event("input", { bubbles: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}"#,
                    &[Arg::Json(Value::String(req.fields[idx].value.to_string()))],
                    CallOptions {
                        returns: Returns::Json,
                        await_promise: false,
                        user_activation: true,
                    },
                )
                .await;
            req.fields[idx].value.zeroize();
            match select_res {
                Ok(Ok(Evaluated::Json(Value::Bool(true)))) => {
                    filled_roles.push(req.fields[idx].role.clone());
                    frames_touched.insert(cand.frame_id);
                }
                Ok(Ok(_)) => continue,
                Ok(Err(js)) => {
                    driver.release(transient_refs).await;
                    return fill_err(StatusCode::UNPROCESSABLE_ENTITY, "fill-failed", &js.message);
                }
                Err(err) => {
                    driver.release(transient_refs).await;
                    let (status, code) = map_driver_err_status(&err);
                    return fill_err(status, code, &err.to_string());
                }
            }
            continue;
        }

        if let Err(err) = driver.focus(&cand.elem).await {
            req.fields[idx].value.zeroize();
            driver.release(transient_refs).await;
            let (status, code) = map_driver_err_status(&err);
            return fill_err(status, code, &err.to_string());
        }
        let prep_res = driver
            .call(
                &Receiver::Ref(cand.elem.clone()),
                r#"function() {
  if (typeof this.focus === "function") this.focus();
  if (typeof this.select === "function" && this.value && this.value.length > 0) {
    this.select();
  } else if (this.isContentEditable) {
    const r = document.createRange();
    r.selectNodeContents(this);
    const s = window.getSelection();
    if (s) { s.removeAllRanges(); s.addRange(r); }
  }
}"#,
                &[],
                CallOptions {
                    returns: Returns::Json,
                    await_promise: false,
                    user_activation: true,
                },
            )
            .await;
        if let Err(err) = prep_res {
            req.fields[idx].value.zeroize();
            driver.release(transient_refs).await;
            let (status, code) = map_driver_err_status(&err);
            return fill_err(status, code, &err.to_string());
        }

        let use_keys = (req.fields[idx].role == "totp"
            || req.fields[idx].role.starts_with("cc-")
            || cand.max_len_1)
            && req.fields[idx].value.is_ascii();
        let type_res = if use_keys {
            type_secret_via_keys(&driver, &req.fields[idx].value).await
        } else {
            driver.insert_text(&req.fields[idx].value).await
        };
        req.fields[idx].value.zeroize();
        if let Err(err) = type_res {
            driver.release(transient_refs).await;
            let (status, code) = map_driver_err_status(&err);
            return fill_err(status, code, &err.to_string());
        }

        if !(is_last && req.submit) {
            let _ = driver
                .call(
                    &Receiver::Ref(cand.elem.clone()),
                    r#"function() {
  this.dispatchEvent(new Event("change", { bubbles: true }));
  if (typeof this.blur === "function") this.blur();
}"#,
                    &[],
                    CallOptions {
                        returns: Returns::Json,
                        await_promise: false,
                        user_activation: false,
                    },
                )
                .await;
        }

        filled_roles.push(req.fields[idx].role.clone());
        frames_touched.insert(cand.frame_id);
    }

    if req.submit
        && !filled_roles.is_empty()
        && let Err(err) = press_enter(&driver).await
    {
        driver.release(transient_refs).await;
        let (status, code) = map_driver_err_status(&err);
        return fill_err(status, code, &err.to_string());
    }

    driver.release(transient_refs).await;
    if filled_roles.is_empty() {
        return fill_err(
            StatusCode::UNPROCESSABLE_ENTITY,
            "no-matching-fields",
            "No matching form fields could be filled",
        );
    }

    crate::rlog!(
        "secrets.fill",
        tabId = tab,
        kind = req.kind.as_str(),
        filled = filled_roles.len(),
        framesTouched = frames_touched.len()
    );

    json_response(
        StatusCode::OK,
        &json!({
            "filled": filled_roles.len(),
            "roles": filled_roles,
            "origin": parsed_live_origin,
            "framesTouched": frames_touched.len(),
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relay_token_is_stable() {
        let paths = Paths::rooted(std::env::temp_dir().join(format!("browse-relay-token-{}", crate::util::random_hex(6))));
        let first = relay_token(&paths).unwrap();
        assert_eq!(first, relay_token(&paths).unwrap());
        assert_eq!(first.len(), 43);
        let _ = std::fs::remove_dir_all(&paths.data);
    }

    #[test]
    fn leftover_secrets_are_deleted() {
        let paths = Paths::rooted(std::env::temp_dir().join(format!("browse-relay-old-secrets-{}", crate::util::random_hex(6))));
        std::fs::create_dir_all(paths.data.join("site-secrets")).unwrap();
        std::fs::write(paths.data.join("site-secrets/github.json"), "{}").unwrap();
        remove_stored_secrets(&paths);
        assert!(!paths.data.join("site-secrets").exists());
        let _ = std::fs::remove_dir_all(&paths.data);
    }
}
