use std::collections::{HashSet, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};

use anyhow::{Result, anyhow, bail};
use base64::Engine;
use browse_core::{
    Arg as DriverArg, Content, ImageFormat, Screenshot, ScreenshotArea, TabId, ToolOutput,
};
use hmac::{Hmac, Mac};
use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::page::TabPage;
use crate::state::PageTab;
use crate::target::{self, ResolveOptions, Spec};

type HmacSha256 = Hmac<Sha256>;

const MAX_NONCES: usize = 512;

fn hmac_key() -> &'static [u8; 32] {
    static KEY: OnceLock<[u8; 32]> = OnceLock::new();
    KEY.get_or_init(|| {
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).expect("OS CSPRNG available for pageFact resumeToken key");
        bytes
    })
}

fn new_nonce() -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("OS CSPRNG available for pageFact nonce");
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

#[derive(Debug, Default)]
pub struct GuardCache {
    consumed: HashSet<String>,
    order: VecDeque<String>,
}

impl GuardCache {
    pub fn is_consumed(&self, nonce: &str) -> bool {
        self.consumed.contains(nonce)
    }

    pub fn mark_consumed(&mut self, nonce: String) {
        if self.consumed.insert(nonce.clone()) {
            self.order.push_back(nonce);
            while self.order.len() > MAX_NONCES {
                if let Some(old) = self.order.pop_front() {
                    self.consumed.remove(&old);
                }
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutItem {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quantity: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit_price: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum PageFact {
    Checkout {
        #[serde(skip_serializing_if = "Option::is_none")]
        merchant: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        total: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        currency: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        items: Option<Vec<CheckoutItem>>,
        #[serde(rename = "paymentFormPresent")]
        payment_form_present: bool,
        #[serde(
            rename = "zeroCostCommitment",
            default,
            skip_serializing_if = "std::ops::Not::not"
        )]
        zero_cost_commitment: bool,
    },
    Compose {
        #[serde(rename = "channelKind")]
        channel_kind: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        recipient: Option<String>,
    },
}

pub fn canonical_digest(fact: &PageFact) -> String {
    let canonical = match fact {
        PageFact::Checkout {
            merchant,
            total,
            currency,
            items,
            payment_form_present,
            ..
        } => {
            let items_json: Value = match items {
                Some(list) => Value::Array(
                    list.iter()
                        .map(|item| {
                            json!({
                                "name": item.name,
                                "quantity": item.quantity,
                                "unitPrice": item.unit_price,
                            })
                        })
                        .collect(),
                ),
                None => Value::Null,
            };
            json!({
                "currency": currency,
                "items": items_json,
                "kind": "checkout",
                "merchant": merchant,
                "paymentFormPresent": payment_form_present,
                "total": total,
            })
        }
        PageFact::Compose {
            channel_kind,
            recipient,
        } => json!({
            "channelKind": channel_kind,
            "kind": "compose",
            "recipient": recipient,
        }),
    };
    let bytes = serde_json::to_vec(&canonical).unwrap_or_default();
    let digest = Sha256::digest(&bytes);
    let mut hex = String::with_capacity(64);
    for b in digest {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumePayload {
    pub v: u8,
    pub tab: TabId,
    pub action: String,
    pub fact_digest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merchant: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recipient: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_kind: Option<String>,
    pub nonce: String,
}

pub fn sign_resume_token(tab: TabId, action: &str, fact: &PageFact) -> String {
    let fact_digest = canonical_digest(fact);
    let payload = match fact {
        PageFact::Checkout {
            merchant,
            total,
            currency,
            ..
        } => ResumePayload {
            v: 1,
            tab,
            action: action.to_string(),
            fact_digest,
            merchant: merchant.clone(),
            total: *total,
            currency: currency.clone(),
            recipient: None,
            channel_kind: None,
            nonce: new_nonce(),
        },
        PageFact::Compose {
            channel_kind,
            recipient,
        } => ResumePayload {
            v: 1,
            tab,
            action: action.to_string(),
            fact_digest,
            merchant: None,
            total: None,
            currency: None,
            recipient: recipient.clone(),
            channel_kind: Some(channel_kind.clone()),
            nonce: new_nonce(),
        },
    };
    let payload_bytes = serde_json::to_vec(&payload).unwrap_or_default();
    let mut mac = HmacSha256::new_from_slice(hmac_key()).expect("32-byte key valid");
    mac.update(&payload_bytes);
    let sig = mac.finalize().into_bytes();
    let p_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&payload_bytes);
    let s_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(sig);
    format!("{p_b64}.{s_b64}")
}

pub fn verify_token_signature(
    token: &str,
    expected_tab: TabId,
    expected_action: &str,
    guards: &Mutex<GuardCache>,
) -> Result<ResumePayload> {
    let (p_b64, s_b64) = token
        .trim()
        .split_once('.')
        .ok_or_else(|| anyhow!("Guard resume rejected: malformed resumeToken"))?;
    if s_b64.contains('.') {
        bail!("Guard resume rejected: malformed resumeToken");
    }
    let payload_bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(p_b64)
        .map_err(|_| anyhow!("Guard resume rejected: invalid resumeToken encoding"))?;
    let sig_bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(s_b64)
        .map_err(|_| anyhow!("Guard resume rejected: invalid resumeToken signature encoding"))?;
    let mut mac = HmacSha256::new_from_slice(hmac_key()).expect("32-byte key valid");
    mac.update(&payload_bytes);
    mac.verify_slice(&sig_bytes)
        .map_err(|_| anyhow!("Guard resume rejected: invalid resumeToken signature"))?;
    let payload: ResumePayload = serde_json::from_slice(&payload_bytes)
        .map_err(|_| anyhow!("Guard resume rejected: invalid resumeToken payload"))?;
    if payload.v != 1 {
        bail!("Guard resume rejected: unsupported resumeToken version");
    }
    if payload.tab != expected_tab {
        bail!(
            "Guard resume rejected: resumeToken is bound to tab {}, not {}",
            payload.tab,
            expected_tab
        );
    }
    if payload.action != expected_action {
        bail!(
            "Guard resume rejected: resumeToken is bound to action {:?}, not {:?}",
            payload.action,
            expected_action
        );
    }
    if guards.lock().unwrap().is_consumed(&payload.nonce) {
        bail!("Guard resume rejected: resumeToken has already been consumed");
    }
    Ok(payload)
}

pub enum GuardDecision {
    Allow,
    Resumed,
    Pause(ToolOutput),
}

pub fn press_is_submit_candidate(keys: &[String]) -> Option<(bool, bool)> {
    let mut any = false;
    let mut is_space = false;
    let mut has_modifier = false;
    for raw in keys {
        if raw.contains('\n') || raw.contains('\r') {
            any = true;
            continue;
        }
        if !raw.is_empty() && raw.chars().all(|c| c == ' ') {
            any = true;
            is_space = true;
            continue;
        }
        let lower = raw.to_ascii_lowercase();
        let parts: Vec<&str> = lower
            .split('+')
            .map(|p| if !p.is_empty() && p.chars().all(|c| c == ' ') { " " } else { p.trim() })
            .collect();
        let base = parts.last().copied().unwrap_or("");
        let modified = parts.len() > 1
            && parts[..parts.len() - 1]
                .iter()
                .any(|m| matches!(*m, "control" | "ctrl" | "meta" | "command" | "cmd" | "controlormeta"));
        if matches!(base, "enter" | "return" | "numpadenter") {
            any = true;
            if modified {
                has_modifier = true;
            }
        } else if matches!(base, "space" | "spacebar" | " ") {
            any = true;
            is_space = true;
        }
    }
    any.then_some((is_space, has_modifier))
}

pub fn eval_is_submit_candidate(expression: &str, arg: Option<&Value>) -> bool {
    static SUBMIT_RE: OnceLock<Regex> = OnceLock::new();
    let re = SUBMIT_RE.get_or_init(|| {
        Regex::new(
            r#"(?:\?\.|\.)(?:requestSubmit|submit|click)\s*(?:(?:\?\.|\.)\s*(?:call|apply|bind)\s*)?(?:\?\.)?\(|\[\s*['"`](?:requestSubmit|submit|click)['"`]\s*\]|\bdispatchEvent\s*(?:\?\.)?\(|\[\s*['"`]dispatchEvent['"`]\s*\]|\b(?:requestSubmit|submit|click)\s*(?:\?\.)?\("#,
        )
        .unwrap()
    });
    let arg_text = arg.map(Value::to_string).unwrap_or_default();
    let matched_expr = re.is_match(expression);
    let matched_arg = !arg_text.is_empty() && re.is_match(&arg_text);
    if !matched_expr && !matched_arg {
        return false;
    }
    let has_dispatch = expression.contains("dispatchEvent") || arg_text.contains("dispatchEvent");
    let has_submit_or_click = expression.contains("submit")
        || expression.contains("click")
        || expression.contains("requestSubmit")
        || arg_text.contains("submit")
        || arg_text.contains("click")
        || arg_text.contains("requestSubmit");
    if has_dispatch && !has_submit_or_click {
        return false;
    }
    true
}

const PAGE_FACT_FN: &str = r#"function (el, mode, opt) {
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const textOf = (node) => {
    if (!node) return "";
    const parts = [
      node.textContent || "",
      node.value || "",
      node.getAttribute ? (node.getAttribute("aria-label") || "") : "",
      node.getAttribute ? (node.getAttribute("title") || "") : "",
      node.getAttribute ? (node.getAttribute("data-testid") || "") : "",
    ];
    return clean(parts.join(" "));
  };

  const SECONDARY_RE = /\b(cancel|close|dismiss|back|previous|remove|delete|edit|coupon|promo|apply|reset|clear|filter|sort|toggle|menu|expand|collapse|annuler|fermer|retour|supprimer|abbrechen|schliessen|zurueck|entfernen|annuleren|sluiten|terug|verwijderen|cancelar|cerrar|volver|eliminar)\b/i;
  const PAY_RE = /\b(pay|pay now|place order|buy|buy now|buy tickets?|purchase|order now|confirm and pay|subscribe|donate|complete purchase|complete order|confirm payment|confirm order|submit order|checkout|proceed to checkout|apple pay|shop pay|google pay|book|book now|book class|reserve|reserve now|rsvp|register|confirm booking|confirm reservation|enroll|get tickets|payer|commander|acheter|bezahlen|kaufen|zahlung|jetzt kaufen|bestellen|betalen|afrekenen|nu kopen|bestellen|pagar|comprar|finalizar compra)\b/i;
  const SEND_RE = /\b(send|send message|send email|send mail|reply|submit message|envoyer|senden|nachricht senden|abschicken|verzenden|versturen|bericht versturen|enviar|enviar mensaje|responder)\b/i;

  const isSubmitControl = (node) => {
    if (!node || node.nodeType !== 1) return false;
    const tag = node.tagName;
    const type = tag === "INPUT" || tag === "BUTTON" ? (node.type || "").toLowerCase() : "";
    const role = (node.getAttribute("role") || "").toLowerCase();
    const isNativeSubmit = (tag === "INPUT" && (type === "submit" || type === "image")) ||
      (tag === "BUTTON" && (type === "submit" || (!node.hasAttribute("type") && !!node.closest("form"))));
    const isButtonLike = isNativeSubmit || tag === "BUTTON" || role === "button" ||
      (tag === "INPUT" && type === "button") || (tag === "A" && (role === "button" || PAY_RE.test(textOf(node)) || SEND_RE.test(textOf(node))));
    if (!isButtonLike) return false;
    const lbl = textOf(node);
    if (!isNativeSubmit && SECONDARY_RE.test(lbl) && !PAY_RE.test(lbl) && !SEND_RE.test(lbl)) {
      return false;
    }
    return isNativeSubmit || PAY_RE.test(lbl) || SEND_RE.test(lbl);
  };

  const deepestActiveElement = () => {
    let cur = document.activeElement;
    while (cur && cur.shadowRoot && cur.shadowRoot.activeElement) {
      cur = cur.shadowRoot.activeElement;
    }
    return cur;
  };

  const CREDIT_RE = /\b\d+\s+(?:class\s+)?credits?\b/i;
  const parseMoney = (raw) => {
    const s = clean(raw);
    if (!s) return null;
    const pricedAmount = /[$€£¥]\s*\d|\d\s*(?:USD|EUR|GBP|CAD|AUD|JPY|CHF)\b|\b(?:USD|EUR|GBP|CAD|AUD|JPY|CHF)\s*\d/i.test(s);
    if (!pricedAmount && CREDIT_RE.test(s)) return { total: 0, currency: "XXX", zero: true };
    if (!pricedAmount && /\b(?:free|no charge|complimentary|included in (?:your )?(?:membership|pass|plan))\b/i.test(s)) return { total: 0, currency: "USD", zero: true };
    let currency = null;
    const iso = /\b(USD|EUR|GBP|CAD|AUD|JPY|CHF|SEK|NOK|DKK|NZD|SGD|HKD|INR|MXN|BRL)\b/i.exec(s);
    if (iso) currency = iso[1].toUpperCase();
    else if (s.includes("$")) currency = "USD";
    else if (s.includes("€")) currency = "EUR";
    else if (s.includes("£")) currency = "GBP";
    else if (s.includes("¥")) currency = "JPY";

    const m = /([$€£¥]|\b(?:USD|EUR|GBP|CAD|AUD|JPY|CHF)\b)?\s*(\d{1,3}(?:[,\s]\d{3})+|\d+)(?:[.,](\d{1,2}))?\s*(USD|EUR|GBP|CAD|AUD|JPY|CHF)?/i.exec(s);
    if (!m) return null;
    if (!m[1] && !m[4] && !currency) return null;
    if (!currency) currency = (m[4] || "USD").toUpperCase();
    const whole = parseInt(m[2].replace(/[,\s]/g, ""), 10);
    if (!Number.isFinite(whole)) return null;
    if (currency === "JPY") {
      return { total: whole, currency };
    }
    const fracStr = m[3] ? (m[3].length === 1 ? m[3] + "0" : m[3]) : "00";
    const frac = parseInt(fracStr, 10);
    if (!Number.isFinite(frac)) return null;
    return { total: whole * 100 + frac, currency };
  };

  const extractJsonLd = () => {
    const scripts = document.querySelectorAll('script[type="application/ld+json"]');
    const cap = Math.min(scripts.length, 5);
    for (let i = 0; i < cap; i++) {
      const txt = scripts[i].textContent || "";
      if (!txt || txt.length > 16384) continue;
      try {
        const data = JSON.parse(txt);
        const queue = Array.isArray(data) ? data.slice(0, 5) : [data];
        for (const obj of queue) {
          if (!obj || typeof obj !== "object") continue;
          const merchant = clean(
            (obj.merchant && (obj.merchant.name || obj.merchant)) ||
            (obj.seller && (obj.seller.name || obj.seller)) ||
            ""
          ) || null;
          const offer = obj.offers && (Array.isArray(obj.offers) ? obj.offers[0] : obj.offers);
          const rawPrice = obj.totalPrice ?? obj.price ?? (offer && offer.price);
          const rawCurr = obj.priceCurrency ?? (offer && offer.priceCurrency);
          let parsed = null;
          if (rawPrice !== undefined && rawPrice !== null) {
            const num = Number(rawPrice);
            const curr = String(rawCurr || "USD").toUpperCase();
            if (Number.isFinite(num) && num >= 0) {
              parsed = { total: curr === "JPY" ? Math.round(num) : Math.round(num * 100), currency: curr };
            }
          }
          if (merchant || parsed) return { merchant, parsed };
        }
      } catch {}
    }
    return { merchant: null, parsed: null };
  };

  const extractPageFact = (control) => {
    const ctrlLabel = textOf(control);
    const isPayControl = !!control && PAY_RE.test(ctrlLabel);
    const isSendControl = !!control && SEND_RE.test(ctrlLabel);

    let paymentFormPresent = false;
    const inputs = document.querySelectorAll("input");
    const inputCap = Math.min(inputs.length, 60);
    for (let i = 0; i < inputCap; i++) {
      const inp = inputs[i];
      const ac = (inp.getAttribute("autocomplete") || "").toLowerCase();
      if (/\bcc-(?:number|exp|exp-month|exp-year|csc|name)\b/.test(ac)) {
        paymentFormPresent = true;
        break;
      }
      const sig = [
        inp.name || "",
        inp.id || "",
        inp.placeholder || "",
        inp.getAttribute("aria-label") || "",
        inp.getAttribute("data-elements-stable-field-name") || "",
      ].join(" ").toLowerCase();
      if (/\b(cardnumber|card.?number|cc[-_]?num|cvv|cvc|csc|cc[-_]?csc|cardexpiry|cc[-_]?exp)\b/.test(sig)) {
        paymentFormPresent = true;
        break;
      }
    }
    if (!paymentFormPresent) {
      const iframes = document.querySelectorAll("iframe");
      const frameCap = Math.min(iframes.length, 20);
      for (let i = 0; i < frameCap; i++) {
        const src = (iframes[i].getAttribute("src") || "").toLowerCase();
        const title = (iframes[i].getAttribute("title") || "").toLowerCase();
        if (/(?:stripe\.com|stripe\.network|braintreegateway|braintree-api|adyen\.com|shop\.app|shopify|paypal\.com|squareup|squarecdn|apple-pay|secure\s*card|payment)/.test(src + " " + title)) {
          paymentFormPresent = true;
          break;
        }
      }
    }

    const ld = extractJsonLd();
    let money = null;
    if (control) {
      money = parseMoney(ctrlLabel);
    }
    if (!money) {
      const metaPrice = document.querySelector('meta[property$=":price:amount"]');
      const metaCurr = document.querySelector('meta[property$=":price:currency"]');
      if (metaPrice && metaPrice.content) {
        money = parseMoney((metaCurr ? metaCurr.content + " " : "$") + metaPrice.content);
      }
    }
    if (!money) {
      const totalNodes = document.querySelectorAll('[data-checkout-total], [data-testid*="total" i], [id*="total" i], [class*="total" i], tfoot, .order-summary, .checkout-summary');
      const totalCap = Math.min(totalNodes.length, 50);
      let fallbackMoney = null;
      for (let i = 0; i < totalCap; i++) {
        const node = totalNodes[i];
        const txt = clean(node.textContent);
        if (!txt || txt.length > 160) continue;
        const m = parseMoney(txt);
        if (!m) continue;
        const tag = ((node.id || "") + " " + (node.className || "") + " " + (node.getAttribute("data-testid") || "") + " " + txt).toLowerCase();
        if (/\bsubtotal\b/.test(tag) && !/\bgrand\s*total\b|\border\s*total\b/.test(tag)) {
          if (!fallbackMoney) fallbackMoney = m;
          continue;
        }
        money = m;
        break;
      }
      if (!money && fallbackMoney) money = fallbackMoney;
    }
    if (!money && ld.parsed) {
      money = ld.parsed;
    }

    let merchant = null;
    const merchEl = document.querySelector('[data-merchant], [data-seller], [data-testid*="merchant" i], [id*="merchant" i], [class*="merchant" i]');
    if (merchEl) {
      const raw = merchEl.getAttribute("data-merchant") || merchEl.getAttribute("data-seller") || merchEl.textContent;
      const val = clean(raw).replace(/^(?:merchant|seller|store)\s*:\s*/i, "");
      if (val && val.length <= 120) merchant = val;
    }
    if (!merchant && ld.merchant) merchant = ld.merchant;
    if (!merchant) {
      const ogSite = document.querySelector('meta[property="og:site_name"]');
      if (ogSite && ogSite.content) merchant = clean(ogSite.content);
    }
    if (!merchant && document.title) {
      merchant = clean(document.title.replace(/\s*[-|]\s*checkout.*$/i, "")) || clean(document.title);
    }
    if (!merchant && location.hostname) {
      merchant = location.hostname;
    }

    const pathLooksCheckout = /(?:^|\/)(?:checkout|cart|pay|order|billing)(?:\/|$|\?)/i.test(location.pathname || "");
    const hasCheckoutSummary = !!document.querySelector('[data-checkout-total], [data-testid*="checkout" i], [data-testid*="order-summary" i], .order-summary, .checkout-summary');
    const explicitOrderVerb = /\b(place order|complete purchase|complete order|confirm payment|confirm order|submit order|buy now|apple pay|shop pay)\b/i.test(ctrlLabel);
    const hasCheckoutContext = paymentFormPresent || money !== null || pathLooksCheckout || hasCheckoutSummary || explicitOrderVerb;

    const form = control && control.closest ? control.closest("form") : null;
    const isGenericSubmit = !control || (control.tagName === "INPUT" && control.type === "submit") ||
      (control.tagName === "BUTTON" && (control.type === "submit" || (!control.hasAttribute("type") && !!form)));

    if ((isPayControl && hasCheckoutContext) || (paymentFormPresent && isGenericSubmit) || (!control && (paymentFormPresent || (money !== null && (pathLooksCheckout || hasCheckoutSummary))))) {
      let items = undefined;
      const itemNodes = document.querySelectorAll('[data-testid*="line-item" i], .order-summary .line-item, .checkout-summary .line-item');
      if (itemNodes.length > 0) {
        const list = [];
        const cap = Math.min(itemNodes.length, 10);
        for (let i = 0; i < cap; i++) {
          const name = clean(itemNodes[i].textContent).slice(0, 120);
          if (name) list.push({ name });
        }
        if (list.length > 0) items = list;
      }
      return {
        kind: "checkout",
        merchant: merchant || null,
        total: money ? money.total : null,
        currency: money ? money.currency : null,
        items,
        paymentFormPresent,
        zeroCostCommitment: !!money && money.total === 0 && !paymentFormPresent,
      };
    }

    let recipient = null;
    const recNodes = document.querySelectorAll('input[name="to" i], input[type="email"], input[aria-label*="to" i], input[aria-label*="recipient" i], input[placeholder*="to" i], input[placeholder*="recipient" i], [data-recipient], [data-email], [data-testid*="recipient" i]');
    const recCap = Math.min(recNodes.length, 20);
    for (let i = 0; i < recCap; i++) {
      const node = recNodes[i];
      const val = clean(node.value || node.getAttribute("data-recipient") || node.getAttribute("data-email") || node.textContent);
      if (val && val.length <= 200) {
        recipient = val;
        break;
      }
    }

    const hasSubject = !!document.querySelector('input[name*="subject" i], input[aria-label*="subject" i], input[placeholder*="subject" i]');
    const hasEmailInput = !!document.querySelector('input[type="email"]');
    const isInComposeEditor = !!control && (control.isContentEditable || control.tagName === "TEXTAREA" || control.getAttribute("role") === "textbox" || !!control.closest('[data-compose], .compose, [aria-label*="compose" i], [aria-label*="message" i]'));
    const hasMailContext = hasSubject || hasEmailInput || (recipient && recipient.includes("@")) || /\b(mail|email|compose)\b/i.test((document.title || "") + " " + (location.pathname || ""));
    const hasMessengerContext = !!document.querySelector('[data-channel="messenger"], [data-compose="messenger"], [aria-label*="message" i]') || /\b(chat|message|messenger|dm)\b/i.test((document.title || "") + " " + (location.pathname || ""));
    const channelKind = hasMailContext ? "email" : (hasMessengerContext ? "messenger" : "unknown");

    const composeTrigger = isSendControl || (mode === "press" && opt && opt.hasModifier && isInComposeEditor);
    if (composeTrigger && (recipient !== null || hasSubject || isInComposeEditor)) {
      return {
        kind: "compose",
        channelKind,
        recipient,
      };
    }
    if (!control && (recipient !== null && (hasSubject || hasMessengerContext))) {
      return {
        kind: "compose",
        channelKind,
        recipient,
      };
    }

    return null;
  };

  if (mode === "extract") {
    return extractPageFact(null);
  }

  if (mode === "click_el") {
    const target = isSubmitControl(el)
      ? el
      : ((el && el.closest && el.closest("button, a, [role='button'], input, [type='submit']")) || el);
    if (!isSubmitControl(target)) return null;
    return extractPageFact(target) || { __submitCandidate: true };
  }

  if (mode === "click_point") {
    const raw = document.elementFromPoint(opt.x, opt.y);
    if (!raw) return null;
    if (raw.tagName === "IFRAME") {
      return {
        __iframe: true,
        src: raw.getAttribute("src") || "",
        title: raw.getAttribute("title") || "",
      };
    }
    const target = isSubmitControl(raw)
      ? raw
      : ((raw.closest && raw.closest("button, a, [role='button'], input, [type='submit']")) || raw);
    if (!isSubmitControl(target)) return null;
    return extractPageFact(target) || { __submitCandidate: true };
  }

  if (mode === "press") {
    const target = el || deepestActiveElement();
    if (!target) return null;
    const tag = target.tagName;
    const role = (target.getAttribute && (target.getAttribute("role") || "").toLowerCase()) || "";
    const isButton = tag === "BUTTON" || role === "button" || (tag === "INPUT" && ["submit", "button", "image"].includes((target.type || "").toLowerCase())) || (tag === "A" && role === "button");
    if (opt && opt.isSpace) {
      if (!isButton || !isSubmitControl(target)) return null;
      return extractPageFact(target) || { __submitCandidate: true };
    }
    const inForm = !!(target.closest && target.closest("form"));
    const isEditor = target.isContentEditable || tag === "TEXTAREA" || role === "textbox";
    const ctrl = isButton ? target : (inForm ? (target.closest("form").querySelector('button[type="submit"], input[type="submit"], button:not([type])') || target) : target);
    if (isButton) {
      if (!isSubmitControl(target)) return null;
      return extractPageFact(target) || { __submitCandidate: true };
    }
    if (inForm || (isEditor && opt && opt.hasModifier)) {
      return extractPageFact(ctrl) || { __submitCandidate: true };
    }
    return null;
  }

  return null;
}"#;

async fn eval_predicate(
    page: &TabPage,
    frame: &str,
    args: &[DriverArg],
) -> Result<Value> {
    page.call_helpers_fn(frame, PAGE_FACT_FN, args, false, false).await
}

fn parse_page_fact(value: &Value) -> Option<PageFact> {
    if value.is_null()
        || value.get("__iframe").and_then(Value::as_bool) == Some(true)
        || value.get("__submitCandidate").and_then(Value::as_bool) == Some(true)
    {
        return None;
    }
    serde_json::from_value::<PageFact>(value.clone()).ok()
}

fn is_submit_candidate_marker(value: &Value) -> bool {
    value.get("__submitCandidate").and_then(Value::as_bool) == Some(true)
}

fn merge_with_main_fact(frame_fact: PageFact, main_fact: Option<PageFact>) -> PageFact {
    let Some(main) = main_fact else {
        return frame_fact;
    };
    match (frame_fact, main) {
        (
            PageFact::Checkout {
                merchant,
                total,
                currency,
                items,
                payment_form_present,
                zero_cost_commitment,
            },
            PageFact::Checkout {
                merchant: m_merchant,
                total: m_total,
                currency: m_currency,
                items: m_items,
                payment_form_present: m_pfp,
                zero_cost_commitment: m_zero,
            },
        ) => {
            let payment_form_present = payment_form_present || m_pfp;
            let total = total.or(m_total);
            PageFact::Checkout {
                merchant: merchant.or(m_merchant),
                zero_cost_commitment: !payment_form_present
                    && total == Some(0)
                    && (zero_cost_commitment || m_zero),
                total,
                currency: currency.or(m_currency),
                items: items.or(m_items),
                payment_form_present,
            }
        }
        (
            PageFact::Compose {
                channel_kind,
                recipient,
            },
            PageFact::Compose {
                channel_kind: m_channel,
                recipient: m_recipient,
            },
        ) => PageFact::Compose {
            channel_kind: if channel_kind == "unknown" {
                m_channel
            } else {
                channel_kind
            },
            recipient: recipient.or(m_recipient),
        },
        (frame_fact, _) => frame_fact,
    }
}

async fn extract_live_fact(page: &TabPage, frame: &str) -> Result<Option<PageFact>> {
    let main = page.main_frame();
    let frame_val = eval_predicate(
        page,
        frame,
        &[
            DriverArg::Undefined,
            DriverArg::Json(Value::String("extract".into())),
            DriverArg::Json(json!({})),
        ],
    )
    .await?;
    let frame_fact = parse_page_fact(&frame_val);
    if frame == main {
        return Ok(frame_fact);
    }
    let main_val = eval_predicate(
        page,
        &main,
        &[
            DriverArg::Undefined,
            DriverArg::Json(Value::String("extract".into())),
            DriverArg::Json(json!({})),
        ],
    )
    .await?;
    let main_fact = parse_page_fact(&main_val);
    Ok(match frame_fact {
        Some(f) => Some(merge_with_main_fact(f, main_fact)),
        None => main_fact,
    })
}

fn format_fact_diff(payload: &ResumePayload, live: &PageFact) -> Result<()> {
    match live {
        PageFact::Checkout {
            merchant,
            total,
            currency,
            ..
        } => {
            if merchant != &payload.merchant {
                bail!(
                    "Guard resume rejected: merchant changed from {:?} to {:?}",
                    payload.merchant,
                    merchant
                );
            }
            if total != &payload.total || currency != &payload.currency {
                bail!(
                    "Guard resume rejected: total/currency changed from {:?} {:?} to {:?} {:?}",
                    payload.total,
                    payload.currency,
                    total,
                    currency
                );
            }
        }
        PageFact::Compose {
            channel_kind,
            recipient,
        } => {
            if recipient != &payload.recipient {
                bail!(
                    "Guard resume rejected: recipient changed from {:?} to {:?}",
                    payload.recipient,
                    recipient
                );
            }
            if Some(channel_kind.as_str()) != payload.channel_kind.as_deref() {
                bail!(
                    "Guard resume rejected: channelKind changed from {:?} to {:?}",
                    payload.channel_kind,
                    channel_kind
                );
            }
        }
    }
    let live_digest = canonical_digest(live);
    if live_digest != payload.fact_digest {
        bail!(
            "Guard resume rejected: pageFact digest changed (expected {}, got {})",
            payload.fact_digest,
            live_digest
        );
    }
    Ok(())
}

fn verify_fact_and_consume(
    tab: TabId,
    tab_state: &PageTab,
    token: &str,
    action: &str,
    live_fact: &PageFact,
) -> Result<()> {
    let payload = verify_token_signature(token, tab, action, &tab_state.guards)?;
    format_fact_diff(&payload, live_fact)?;
    tab_state.guards.lock().unwrap().mark_consumed(payload.nonce);
    Ok(())
}

async fn verify_resume_and_consume(
    page: &TabPage,
    tab_state: &PageTab,
    frame: &str,
    token: &str,
    action: &str,
) -> Result<()> {
    let payload = verify_token_signature(token, page.tab(), action, &tab_state.guards)?;
    let Some(live_fact) = extract_live_fact(page, frame).await? else {
        bail!("Guard resume rejected: checkout/compose state is no longer present on the page");
    };
    format_fact_diff(&payload, &live_fact)?;
    tab_state.guards.lock().unwrap().mark_consumed(payload.nonce);
    Ok(())
}

async fn build_guard_pause(page: &TabPage, action: &str, fact: PageFact) -> Result<ToolOutput> {
    let shot = page
        .driver()
        .screenshot(Screenshot {
            format: ImageFormat::Jpeg,
            quality: Some(75),
            area: ScreenshotArea::Viewport,
            scale: 1.0,
        })
        .await
        .map_err(crate::page::driver_error)?;
    let screenshot_base64 = base64::engine::general_purpose::STANDARD.encode(&shot.bytes);
    let resume_token = sign_resume_token(page.tab(), action, &fact);
    let guard_json = json!({
        "state": "guard",
        "fact": fact,
        "screenshotBase64": screenshot_base64,
        "resumeToken": resume_token,
        "partial": Value::Null,
    });
    let text = serde_json::to_string(&guard_json)?;
    Ok(ToolOutput {
        content: vec![Content::Text { text }],
        is_error: false,
        structured_content: Some(guard_json),
    })
}

async fn maybe_merge_main(page: &TabPage, frame: &str, fact: PageFact) -> PageFact {
    let main = page.main_frame();
    if frame == main {
        return fact;
    }
    let Ok(val) = eval_predicate(
        page,
        &main,
        &[
            DriverArg::Undefined,
            DriverArg::Json(Value::String("extract".into())),
            DriverArg::Json(json!({})),
        ],
    )
    .await
    else {
        return fact;
    };
    merge_with_main_fact(fact, parse_page_fact(&val))
}

pub enum ClickTarget<'a> {
    Element(&'a crate::page::Element),
    Point(f64, f64),
}

pub async fn guard_click(
    page: &TabPage,
    tab_state: &PageTab,
    target: ClickTarget<'_>,
    resume_token: Option<&str>,
) -> Result<GuardDecision> {
    guard_pointer_action(page, tab_state, target, resume_token, "click").await
}

pub async fn guard_drag(
    page: &TabPage,
    tab_state: &PageTab,
    from: (f64, f64),
    to: (f64, f64),
    resume_token: Option<&str>,
) -> Result<GuardDecision> {
    match guard_pointer_action(
        page,
        tab_state,
        ClickTarget::Point(from.0, from.1),
        resume_token,
        "drag",
    )
    .await?
    {
        GuardDecision::Allow => {}
        other => return Ok(other),
    }
    guard_pointer_action(
        page,
        tab_state,
        ClickTarget::Point(to.0, to.1),
        resume_token,
        "drag",
    )
    .await
}

async fn guard_pointer_action(
    page: &TabPage,
    tab_state: &PageTab,
    target: ClickTarget<'_>,
    resume_token: Option<&str>,
    action: &str,
) -> Result<GuardDecision> {
    let main = page.main_frame();
    let (frame, raw) = match target {
        ClickTarget::Element(el) => {
            let val = eval_predicate(
                page,
                &el.frame,
                &[
                    DriverArg::Ref(el.handle.clone()),
                    DriverArg::Json(Value::String("click_el".into())),
                    DriverArg::Json(json!({})),
                ],
            )
            .await?;
            (el.frame.clone(), val)
        }
        ClickTarget::Point(x, y) => {
            let val = eval_predicate(
                page,
                &main,
                &[
                    DriverArg::Undefined,
                    DriverArg::Json(Value::String("click_point".into())),
                    DriverArg::Json(json!({ "x": x, "y": y })),
                ],
            )
            .await?;
            if val.get("__iframe").and_then(Value::as_bool) == Some(true) {
                let src = val["src"].as_str().unwrap_or("");
                let title = val["title"].as_str().unwrap_or("");
                let frames = page.frames();
                let matching_frame = frames
                    .iter()
                    .find(|f| !src.is_empty() && f.url.contains(src))
                    .map(|f| f.id.clone());
                let check_frame = matching_frame.unwrap_or_else(|| main.clone());
                let is_payment_iframe = ["stripe", "braintree", "adyen", "paypal", "shop.app", "shopify"]
                    .iter()
                    .any(|p| src.to_ascii_lowercase().contains(p) || title.to_ascii_lowercase().contains(p));
                if let Some(fact) = extract_live_fact(page, &check_frame).await? {
                    if let Some(token) = resume_token {
                        verify_resume_and_consume(page, tab_state, &check_frame, token, action).await?;
                        return Ok(GuardDecision::Resumed);
                    }
                    return Ok(GuardDecision::Pause(build_guard_pause(page, action, fact).await?));
                }
                if is_payment_iframe {
                    let fact = PageFact::Checkout {
                        merchant: None,
                        total: None,
                        currency: None,
                        items: None,
                        payment_form_present: true,
                        zero_cost_commitment: false,
                    };
                    if let Some(token) = resume_token {
                        verify_resume_and_consume(page, tab_state, &main, token, action).await?;
                        return Ok(GuardDecision::Resumed);
                    }
                    return Ok(GuardDecision::Pause(build_guard_pause(page, action, fact).await?));
                }
                return Ok(GuardDecision::Allow);
            }
            (main.clone(), val)
        }
    };

    if let Some(fact) = parse_page_fact(&raw) {
        let fact = maybe_merge_main(page, &frame, fact).await;
        if let Some(token) = resume_token {
            verify_fact_and_consume(page.tab(), tab_state, token, action, &fact)?;
            return Ok(GuardDecision::Resumed);
        }
        return Ok(GuardDecision::Pause(build_guard_pause(page, action, fact).await?));
    }

    if is_submit_candidate_marker(&raw) && frame != main {
        if let Some(fact) = extract_live_fact(page, &frame).await? {
            if let Some(token) = resume_token {
                verify_resume_and_consume(page, tab_state, &frame, token, action).await?;
                return Ok(GuardDecision::Resumed);
            }
            return Ok(GuardDecision::Pause(build_guard_pause(page, action, fact).await?));
        }
    }

    Ok(GuardDecision::Allow)
}

pub async fn guard_press(
    page: &Arc<TabPage>,
    tab_state: &PageTab,
    spec: Option<&Spec>,
    keys: &[String],
    resume_token: Option<&str>,
    action: &str,
    timeout: std::time::Duration,
) -> Result<GuardDecision> {
    let Some((is_space, has_modifier)) = press_is_submit_candidate(keys) else {
        return Ok(GuardDecision::Allow);
    };

    let (frame, el_arg) = match spec {
        Some(spec) => {
            let resolved = target::resolve(page, tab_state, spec, ResolveOptions { timeout, act: false }).await?;
            (resolved.element.frame.clone(), DriverArg::Ref(resolved.element.handle))
        }
        None => (page.main_frame(), DriverArg::Undefined),
    };

    let raw = eval_predicate(
        page,
        &frame,
        &[
            el_arg,
            DriverArg::Json(Value::String("press".into())),
            DriverArg::Json(json!({ "isSpace": is_space, "hasModifier": has_modifier })),
        ],
    )
    .await?;

    if let Some(fact) = parse_page_fact(&raw) {
        let fact = maybe_merge_main(page, &frame, fact).await;
        if let Some(token) = resume_token {
            verify_fact_and_consume(page.tab(), tab_state, token, action, &fact)?;
            return Ok(GuardDecision::Resumed);
        }
        return Ok(GuardDecision::Pause(build_guard_pause(page, action, fact).await?));
    }

    if is_submit_candidate_marker(&raw) && frame != page.main_frame() {
        if let Some(fact) = extract_live_fact(page, &frame).await? {
            if let Some(token) = resume_token {
                verify_resume_and_consume(page, tab_state, &frame, token, action).await?;
                return Ok(GuardDecision::Resumed);
            }
            return Ok(GuardDecision::Pause(build_guard_pause(page, action, fact).await?));
        }
    }

    Ok(GuardDecision::Allow)
}

pub async fn guard_eval(
    page: &TabPage,
    tab_state: &PageTab,
    frame: &str,
    expression: &str,
    arg: Option<&Value>,
    resume_token: Option<&str>,
) -> Result<GuardDecision> {
    if !eval_is_submit_candidate(expression, arg) {
        return Ok(GuardDecision::Allow);
    }
    if let Some(fact) = extract_live_fact(page, frame).await? {
        if let Some(token) = resume_token {
            verify_resume_and_consume(page, tab_state, frame, token, "eval").await?;
            return Ok(GuardDecision::Resumed);
        }
        return Ok(GuardDecision::Pause(build_guard_pause(page, "eval", fact).await?));
    }
    Ok(GuardDecision::Allow)
}

pub async fn guard_webmcp(
    page: &TabPage,
    tab_state: &PageTab,
    frame: &str,
    read_only: bool,
    resume_token: Option<&str>,
) -> Result<GuardDecision> {
    if read_only {
        return Ok(GuardDecision::Allow);
    }
    if let Some(fact) = extract_live_fact(page, frame).await? {
        if let Some(token) = resume_token {
            verify_resume_and_consume(page, tab_state, frame, token, "webmcp").await?;
            return Ok(GuardDecision::Resumed);
        }
        return Ok(GuardDecision::Pause(build_guard_pause(page, "webmcp", fact).await?));
    }
    Ok(GuardDecision::Allow)
}
