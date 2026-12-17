// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/rust/crates/browse-script/tests/chromium.rs
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
//! execute end to end against a real headless Chromium (skipped when none is installed; set BROWSE_TEST_CHROME):
//! the Playwright-style layer, the helpers and real report-watch scripts that were written for the TypeScript execute.

mod support;

use browse_core::Content;
use serde_json::{Value, json};
use support::{Harness, text_of};

macro_rules! harness {
    () => {
        match Harness::start(false).await {
            Some(h) => h,
            None => {
                eprintln!("no Chromium found; skipping");
                return;
            }
        }
    };
}

impl Harness {
    /// Runs code in the tab the last execute ended in (none at first: `page.goto` opens one), as an agent would.
    async fn run(&self, code: &str) -> (String, browse_core::ToolOutput) {
        let tab = *self.current.lock().unwrap();
        let output = self.call("execute", json!({ "code": code, "timeoutMs": 60000, "tab": tab })).await;
        let text = text_of(&output);
        if let Some(tab) = text.strip_prefix("tab: ").and_then(|rest| rest.split([' ', '\n']).next()).and_then(|id| id.parse().ok()) {
            *self.current.lock().unwrap() = Some(tab);
        }
        (text, output)
    }
    /// The result without its leading `tab: <id>` line.
    async fn script(&self, code: &str) -> String {
        let (text, output) = self.run(code).await;
        assert!(!output.is_error, "execute failed:\n{text}\n--- code:\n{code}");
        match text.split_once("\n\n") {
            Some((head, rest)) if head.starts_with("tab: ") => rest.to_string(),
            _ => text,
        }
    }
    async fn value(&self, code: &str) -> Value {
        let text = self.script(code).await;
        let first = text.split("\n\n").next().unwrap();
        serde_json::from_str(first).unwrap_or_else(|_| Value::String(first.to_string()))
    }
}

const FORM: &str = r###"<!doctype html><html><head><title>Form</title></head><body>
<main>
<h1>Sign up</h1>
<label>Email <input id="email" name="email" placeholder="you@example.com"></label>
<label>Password <input id="pw" type="password"></label>
<label><input type="checkbox" id="terms"> I agree</label>
<select id="plan"><option value="free">Free</option><option value="pro">Pro plan</option></select>
<button id="save" data-testid="save" onclick="document.getElementById('out').textContent = 'saved ' + document.getElementById('email').value">Save</button>
<p id="out">nothing yet</p>
<ul><li class="item">One</li><li class="item">Two</li><li class="item" style="display:none">Three</li></ul>
<input id="search" onkeydown="if (event.key === 'Enter') document.getElementById('out').textContent = 'searched ' + this.value">
<a href="/next">Next page</a>
<iframe title="Pay" srcdoc="<button onclick=&quot;this.textContent='paid'&quot;>Pay now</button>"></iframe>
</main>
</body></html>"###;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn playwright_layer() {
    let h = harness!();
    let url = h.server.page("/form", FORM);
    h.server.page("/next", "<!doctype html><title>Next</title><h1>Second page</h1>");

    let result = h
        .value(&format!(
            r###"
const response = await page.goto({url:?}, {{ waitUntil: "domcontentloaded" }});
await page.getByLabel("Email").fill("a@b.co");
await page.getByPlaceholder("you@example.com").press("End");
await page.locator("#terms").check();
await page.selectOption("#plan", {{ label: "Pro plan" }});
await page.getByRole("button", {{ name: "Save" }}).click();
const items = page.locator("li.item");
await page.locator("#search").fill("cats");
await page.keyboard.press("Enter");
return {{
  status: response.status(),
  ok: response.ok(),
  title: await page.title(),
  url: page.url(),
  out: await page.textContent("#out"),
  email: await page.getByLabel("Email").inputValue(),
  checked: await page.isChecked("#terms"),
  plan: await page.locator("#plan").inputValue(),
  count: await items.count(),
  texts: await items.allTextContents(),
  second: await items.nth(1).innerText(),
  lastVisible: await items.last().isVisible(),
  firstVisible: await items.first().isVisible(),
  missing: await page.locator("#nope").count(),
  testid: await page.getByTestId("save").textContent(),
  eval: await page.evaluate(([a, b]) => a + b + document.querySelectorAll("li").length, [1, 2]),
  evalString: await page.evaluate("1 + 2"),
  dollar: await page.$$eval("li", (els, suffix) => els.map((e) => e.textContent + suffix), "!"),
  frame: await page.frameLocator("iframe[title=Pay]").getByRole("button").textContent(),
  attribute: await page.getAttribute("a", "href"),
  hasContent: (await page.content()).startsWith("<!DOCTYPE html>"),
}}
"###
        ))
        .await;
    assert_eq!(result["status"], 200, "{result}");
    assert_eq!(result["ok"], true);
    assert_eq!(result["title"], "Form");
    assert_eq!(result["url"], url);
    assert_eq!(result["out"], "searched cats", "{result}");
    assert_eq!(result["email"], "a@b.co");
    assert_eq!(result["checked"], true);
    assert_eq!(result["plan"], "pro");
    assert_eq!(result["count"], 3);
    assert_eq!(result["texts"], json!(["One", "Two", "Three"]));
    assert_eq!(result["second"], "Two");
    assert_eq!(result["lastVisible"], false);
    assert_eq!(result["firstVisible"], true);
    assert_eq!(result["missing"], 0);
    assert_eq!(result["testid"], "Save");
    assert_eq!(result["eval"], 6);
    assert_eq!(result["evalString"], 3);
    assert_eq!(result["dollar"], json!(["One!", "Two!", "Three!"]));
    assert_eq!(result["frame"], "Pay now");
    assert_eq!(result["attribute"], "/next");
    assert_eq!(result["hasContent"], true);

    // Save was clicked before the search replaced #out; check the click happened through the frame too.
    let paid = h.value(r###"await page.frameLocator("iframe[title=Pay]").getByRole("button", { name: "Pay now" }).click(); return await page.frameLocator("iframe").locator("button").textContent()"###).await;
    assert_eq!(paid, "paid");

    // Strictness and clear errors.
    let (text, output) = h.run(r###"await page.locator("li.item").click({ timeout: 2000 })"###).await;
    assert!(output.is_error && text.contains("matches 3 elements"), "{text}");
    let (text, output) = h.run(r###"await page.locator("#nope").click({ timeout: 500 })"###).await;
    assert!(output.is_error && text.contains("TimeoutError") || text.contains("No element"), "{text}");
    let caught = h.value(r###"try { await page.waitForSelector("#never", { timeout: 300 }) } catch (e) { return e.name }"###).await;
    assert_eq!(caught, "TimeoutError");

    // Navigation, history and the aftermath.
    let text = h.script(r###"await page.click("text=Next page"); await page.waitForURL("**/next"); const t = await page.title(); await page.goBack(); return t"###).await;
    assert!(text.starts_with("Next") && text.contains("navigation"), "{text}");
    assert_eq!(h.value("page.url()").await, url);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn helpers_tabs_files_and_images() {
    let h = harness!();
    let url = h.server.page("/form", FORM);
    h.server.page("/other", "<!doctype html><title>Other</title><p>other tab</p>");
    h.script(&format!("await page.goto({url:?})")).await;

    // snapshot + ref, the TS way.
    let result = h
        .value(
            r###"
const outline = await snapshot();
const save = outline.split("\n").find((line) => line.includes('button "Save"')).match(/ref=(e\d+)/)[1];
await ref("e1").count();
await page.getByLabel("Email").fill("ref@b.co");
await ref(save).click();
return { out: await page.locator("#out").textContent(), found: (await snapshot({ find: "Save" })).includes("Save") }
"###,
        )
        .await;
    assert_eq!(result["out"], "saved ref@b.co", "{result}");
    assert_eq!(result["found"], true);

    // A screenshot returned is attached; one written to a file isn't.
    let tab = *h.current.lock().unwrap();
    let output = h.call("execute", json!({ "code": "return await page.screenshot()", "tab": tab })).await;
    assert!(!output.is_error, "{}", text_of(&output));
    assert!(matches!(output.content.get(1), Some(Content::Image { mime_type, .. }) if mime_type == "image/png"), "{}", text_of(&output));
    let saved = h.value(r###"const r = await page.screenshot({ path: "shots/a.png" }); return { path: r.path, exists: (await files.read("shots/a.png", "base64")).length > 100 }"###).await;
    assert_eq!(saved["exists"], true, "{saved}");
    assert!(saved["path"].as_str().unwrap().ends_with("shots/a.png"));
    let labelled = h.value("const r = await screenshotWithLabels(); return { n: r.labelCount, image: r.image.type }").await;
    assert!(labelled["n"].as_u64().unwrap() > 3, "{labelled}");

    // files and state.
    let read = h.value(r###"const p = await files.write("notes/a.txt", "hello"); state.note = await files.read(p, "utf8"); return { p, dir: files.dir, roots: files.roots.length }"###).await;
    assert!(read["p"].as_str().unwrap().ends_with("notes/a.txt"), "{read}");
    assert_eq!(h.value("state.note").await, "hello");
    let (text, output) = h.run(r###"await files.write("/etc/x", "no")"###).await;
    assert!(output.is_error && text.contains("outside the file roots"), "{text}");

    // context.newPage() leaves `page` on its tab; pages() lists both (and not the harness's other tab).
    let other = h.server.page("/other", "<!doctype html><title>Other</title><p>other tab</p>");
    let tabs = h
        .value(&format!(
            r###"
const second = await context.newPage();
await second.goto({other:?});
const titles = [];
for (const p of context.pages()) titles.push(await p.title());
const r = {{ first: await page.title(), second: await second.title(), titles }};
await second.close();
r.after = context.pages().length;
return r
"###
        ))
        .await;
    assert_eq!(tabs["first"], "Form", "{tabs}");
    assert_eq!(tabs["second"], "Other");
    assert_eq!(tabs["titles"].as_array().unwrap().len(), 2);
    assert_eq!(tabs["after"], 1);

    // Raw tools, and an unsupported Playwright API naming the alternative.
    let raw = h.value(r###"const r = await browse.eval({ expression: "document.title" }); const w = await browse.waitFor({ text: "Sign up" }); return [r, typeof w]"###).await;
    assert_eq!(raw, json!(["Form", "object"]));
    let (text, output) = h.run("await context.addCookies([])").await;
    assert!(output.is_error && text.contains("not supported") && text.contains("cookies"), "{text}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn upload_through_a_button_and_filechooser_events() {
    let h = harness!();
    let url = h.server.page(
        "/attach",
        r###"<!doctype html><button id="attach" onclick="document.getElementById('file').click()">Attach</button>
<input id="file" type="file" style="display:none" onchange="document.body.dataset.changes = (Number(document.body.dataset.changes) || 0) + 1">"###,
    );
    let result = h
        .value(&format!(
            r###"
await page.goto({url:?});
const path = await files.write("attach.txt", "attached through a button");
await page.locator("#attach").setInputFiles(path);
return {{
  name: await page.evaluate(() => document.getElementById("file").files[0].name),
  content: await page.evaluate(async () => document.getElementById("file").files[0].text()),
  changes: await page.evaluate(() => Number(document.body.dataset.changes) || 0),
}}
"###
        ))
        .await;
    assert_eq!(result["name"], "attach.txt", "{result}");
    assert_eq!(result["content"], "attached through a button", "{result}");
    assert_eq!(result["changes"], 1, "{result}");

    let (text, output) = h.run(r###"await page.waitForEvent("filechooser")"###).await;
    assert!(output.is_error, "{text}");
    assert!(text.contains("not supported") && text.contains("setInputFiles"), "{text}");
    let (text, output) = h.run(r###"page.on("filechooser", () => {})"###).await;
    assert!(output.is_error && text.contains("setInputFiles"), "{text}");
    let (text, output) = h.run(r###"await context.waitForEvent("filechooser")"###).await;
    assert!(output.is_error && text.contains("setInputFiles"), "{text}");
}

const COUNTER: &str = r###"<!doctype html><html><body><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="315" height="100">
<defs><image id="0" href="data:,"/><image id="2" href="data:,"/><image id="6" href="data:,"/></defs>
<use x="270" xlink:href="#6"/><use x="0" xlink:href="#0"/><use x="45" xlink:href="#0"/><use x="90" xlink:href="#0"/><use x="135" xlink:href="#0"/><use x="180" xlink:href="#2"/><use x="225" xlink:href="#2"/>
</svg></body></html>"###;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn report_watch_scripts_run_unchanged() {
    let h = harness!();
    // counter.js, verbatim except for the URL.
    let counter = h.server.page("/get/counter", COUNTER);
    let script = include_str!("scripts/counter.js").replace("https://count.example.com/get/@counter?padding=7", &counter);
    let value = h.value(&script).await;
    assert_eq!(value["digits"], "0000226", "{value}");
    assert_eq!(value["value"], 226);

    // altsearch.js against a lookalike of the site: the URLs point at the test server and waits are shortened.
    h.server.page("/suspended_one", "<!doctype html><body><main>Account suspended</main></body>");
    h.server.page("/missing_one", "<!doctype html><body><main>This account doesn’t exist</main></body>");
    h.server.page("/protected_one", "<!doctype html><body><main>These posts are protected</main></body>");
    h.server.page("/broken_one", "<!doctype html><body><main>Something went wrong. Try reloading.</main></body>");
    h.server.page("/acme_dev", "<!doctype html><body><main>Posts</main></body>");
    h.server.page("/acme_team", "<!doctype html><body><main>Posts</main></body>");
    h.server.page(
        "/search",
        r###"<!doctype html><body><div data-testid="UserCell"><a href="/acme_dev">Acme</a> builds things</div><div data-testid="UserCell"><a href="/acmecat">acme cat</a></div><div style="height:3000px"></div></body>"###,
    );
    let base = format!("http://127.0.0.1:{}", h.server.port);
    let script = format!(
        "page.waitForTimeout = (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20)));\n{}",
        include_str!("scripts/altsearch.js").replace("https://x.com", &base)
    );
    let value = h.value(&script).await;
    assert_eq!(value["status"], json!({ "suspended_one": "suspended", "missing_one": "missing", "protected_one": "protected", "broken_one": "error", "acme_dev": "visible", "acme_team": "visible" }), "{value}");
    assert_eq!(value["errors"], json!([]), "{value}");
    assert_eq!(value["users"].as_array().unwrap().len(), 16, "{value}");
    assert_eq!(value["users"][0]["handle"], "acme_dev");
    assert_eq!(value["users"][1]["handle"], "acmecat");

    // pages.js, with its targets inlined (it read them from process.env, which execute has never had).
    let one = h.server.page("/p1", "<!doctype html><body>first   page\ntext</body>");
    let script = include_str!("scripts/pages.js").replace(r###"JSON.parse(process.env.OC_TARGETS || "[]")"###, &format!("[{one:?}]")).replace("3000", "10");
    let value = h.value(&script).await;
    assert_eq!(value["pages"][0]["text"], "first page text", "{value}");
}

const SCRIPT_CHECKOUT: &str = r#"<!doctype html><html><head><title>Wool Boutique - Checkout</title></head><body>
<main>
  <div data-merchant="Wool Boutique"></div>
  <div id="order-total">Total: $49.99</div>
  <form id="checkout-form" onsubmit="event.preventDefault(); window.__submitted = (window.__submitted || 0) + 1; document.getElementById('out').textContent = 'paid-' + window.__submitted;">
    <input id="email" name="email" type="email">
    <input id="note" name="note">
    <input id="card" autocomplete="cc-number">
    <button type="button" id="non-submit" onclick="window.__nonSubmit = (window.__nonSubmit || 0) + 1;">Details</button>
    <button type="submit" id="pay">Pay $49.99</button>
  </form>
  <div id="out">idle</div>
</main>
</body></html>"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn execute_page_fact_guard_pause_try_catch_state_and_resume() {
    let h = harness!();
    let url = h.server.page("/checkout", SCRIPT_CHECKOUT);

    // 1. Multi-step execute with try/catch must halt BEFORE #pay, NOT enter catch, and preserve state + partial
    let code = format!(
        r###"
await page.goto({url:?}, {{ waitUntil: "domcontentloaded" }});
state.step = 1;
await page.locator("#note").fill("rush");
try {{
  await page.locator("#pay").click();
  state.after = true;
}} catch (e) {{
  window.__caught = true;
}}
return "submitted";
"###
    );
    let (text, out) = h.run(&code).await;
    assert!(!out.is_error, "{text}");
    let sc = out.structured_content.expect("guard structured_content");
    assert_eq!(sc["state"], "guard", "{sc}");
    assert_eq!(sc["fact"]["kind"], "checkout", "{sc}");
    assert_eq!(sc["fact"]["merchant"], "Wool Boutique", "{sc}");
    assert_eq!(sc["fact"]["total"], 4999, "{sc}");
    assert_eq!(sc["fact"]["currency"], "USD", "{sc}");
    assert!(sc["partial"]["completedSteps"].as_array().is_some_and(|s| s.len() >= 2), "{sc}");
    let tab = sc["partial"]["tab"].as_i64().expect("tab in partial");
    *h.current.lock().unwrap() = Some(tab);
    let token = sc["resumeToken"].as_str().expect("resumeToken").to_string();

    // Verify neither #pay nor catch nor state.after ran
    let check = h
        .value("return { out: await page.textContent('#out'), submitted: await page.evaluate(() => window.__submitted || 0, undefined, false), caught: await page.evaluate(() => !!window.__caught, undefined, false), step: state.step, after: state.after || false, note: await page.locator('#note').inputValue() };")
        .await;
    assert_eq!(check["out"], "idle", "{check}");
    assert_eq!(check["submitted"], 0, "{check}");
    assert_eq!(check["caught"], false, "{check}");
    assert_eq!(check["step"], 1, "{check}");
    assert_eq!(check["after"], false, "{check}");
    assert_eq!(check["note"], "rush", "{check}");

    // 2. Price change rejects execute resume
    h.script("await page.evaluate(() => { document.getElementById('order-total').textContent = 'Total: $88.00'; document.getElementById('pay').textContent = 'Pay $88.00'; });").await;
    let bad_out = h
        .call(
            "execute",
            json!({
                "tab": tab,
                "resumeToken": token,
                "code": "await page.locator('#pay').click(); return 'ok';"
            }),
        )
        .await;
    assert!(bad_out.is_error, "price change must reject resume: {}", text_of(&bad_out));
    assert_eq!(h.value("await page.evaluate(() => window.__submitted || 0, undefined, false)").await, 0);

    // 3. Re-guard at $88.00, resume execute with state preserved, and verify $$eval bypass is also guarded
    let pause2 = h
        .call(
            "execute",
            json!({
                "tab": tab,
                "code": "await page.locator('#pay').click(); return state.step;"
            }),
        )
        .await;
    let sc2 = pause2.structured_content.expect("guard2");
    assert_eq!(sc2["state"], "guard");
    assert_eq!(sc2["fact"]["total"], 8800);
    let token2 = sc2["resumeToken"].as_str().unwrap().to_string();

    let ok_out = h
        .call(
            "execute",
            json!({
                "tab": tab,
                "resumeToken": token2,
                "code": "await page.locator('#pay').click(); return { step: state.step, out: await page.textContent('#out') };"
            }),
        )
        .await;
    assert!(!ok_out.is_error, "{}", text_of(&ok_out));
    let ok_text = text_of(&ok_out);
    assert!(ok_text.contains("\"step\":1") && ok_text.contains("paid-1"), "{ok_text}");

    // 4. $$eval submit helper bypass is guarded
    let query_pause = h
        .call(
            "execute",
            json!({
                "tab": tab,
                "code": "await page.$$eval('form', (els) => els[0].requestSubmit()); return 'done';"
            }),
        )
        .await;
    let q_sc = query_pause.structured_content.expect("$$eval guard");
    assert_eq!(q_sc["state"], "guard", "{q_sc}");
    assert_eq!(h.value("await page.evaluate(() => window.__submitted, undefined, false)").await, 1);

    // 5. Full multi-step replay with preceding page.fill() before page.click('#pay')
    let fill_click_code = "await page.fill('#email', 'buyer@example.com'); await page.click('#pay'); return { paid: await page.evaluate(() => window.__submitted, undefined, false), email: await page.locator('#email').inputValue() };";
    let fc_pause = h.call("execute", json!({ "tab": tab, "code": fill_click_code })).await;
    let fc_sc = fc_pause.structured_content.expect("fill+click guard");
    assert_eq!(fc_sc["state"], "guard", "{fc_sc}");
    assert_eq!(h.value("await page.evaluate(() => window.__submitted, undefined, false)").await, 1);
    let fc_tok = fc_sc["resumeToken"].as_str().unwrap().to_string();
    let fc_resumed = h
        .call("execute", json!({ "tab": tab, "resumeToken": fc_tok, "code": fill_click_code }))
        .await;
    assert!(!fc_resumed.is_error, "{}", text_of(&fc_resumed));
    let fc_text = text_of(&fc_resumed);
    assert!(fc_text.contains("\"paid\":2") && fc_text.contains("buyer@example.com"), "{fc_text}");

    // 6. Full multi-step replay with preceding page.evaluate() + non-submit click + guarded click
    let eval_click_code = "await page.evaluate(() => { window.pre = (window.pre || 0) + 1; }, undefined, false); await page.click('#non-submit'); await page.click('#pay'); return { paid: await page.evaluate(() => window.__submitted, undefined, false), pre: await page.evaluate(() => window.pre, undefined, false), ns: await page.evaluate(() => window.__nonSubmit, undefined, false) };";
    let ec_pause = h.call("execute", json!({ "tab": tab, "code": eval_click_code })).await;
    let ec_sc = ec_pause.structured_content.expect("eval+click+click guard");
    assert_eq!(ec_sc["state"], "guard", "{ec_sc}");
    assert_eq!(h.value("await page.evaluate(() => window.__submitted, undefined, false)").await, 2);
    let ec_tok = ec_sc["resumeToken"].as_str().unwrap().to_string();
    let ec_resumed = h
        .call("execute", json!({ "tab": tab, "resumeToken": ec_tok, "code": eval_click_code }))
        .await;
    assert!(!ec_resumed.is_error, "{}", text_of(&ec_resumed));
    let ec_text = text_of(&ec_resumed);
    assert!(ec_text.contains("\"paid\":3") && ec_text.contains("\"pre\":2") && ec_text.contains("\"ns\":2"), "{ec_text}");

    // 7. QuickJS execute calling browse.type({ selector: "#to", text: "bob@example.com", submit: true }) on compose
    let compose_url = h.server.page(
        "/compose-type",
        r#"<!doctype html><html><head><title>Compose Mail</title></head><body>
<main>
  <form id="compose-form" onsubmit="event.preventDefault(); window.__sent = (window.__sent || 0) + 1;">
    <input id="to" name="to" type="email" value="">
    <input id="subj" name="subject" value="Hello">
    <button type="submit" id="send-btn">Send</button>
  </form>
</main>
</body></html>"#,
    );
    h.script(&format!("await page.goto({compose_url:?}, {{ waitUntil: 'domcontentloaded' }});")).await;
    let compose_code = "await browse.type({ selector: '#to', text: 'bob@example.com', submit: true }); return { to: await page.locator('#to').inputValue(), sent: await page.evaluate(() => window.__sent || 0, undefined, false) };";
    let ct_pause = h.call("execute", json!({ "tab": tab, "code": compose_code })).await;
    let ct_sc = ct_pause.structured_content.expect("compose browse.type guard");
    assert_eq!(ct_sc["state"], "guard", "{ct_sc}");
    assert_eq!(ct_sc["fact"]["kind"], "compose", "{ct_sc}");
    assert_eq!(ct_sc["fact"]["recipient"], "bob@example.com", "{ct_sc}");
    assert_eq!(h.value("await page.evaluate(() => window.__sent || 0, undefined, false)").await, 0);
    assert_eq!(h.value("await page.locator('#to').inputValue()").await, "bob@example.com");
    let ct_tok = ct_sc["resumeToken"].as_str().unwrap().to_string();
    let ct_resumed = h
        .call("execute", json!({ "tab": tab, "resumeToken": ct_tok, "code": compose_code }))
        .await;
    assert!(!ct_resumed.is_error, "{}", text_of(&ct_resumed));
    let ct_text = text_of(&ct_resumed);
    assert!(ct_text.contains("\"to\":\"bob@example.com\"") && ct_text.contains("\"sent\":1"), "{ct_text}");
}
