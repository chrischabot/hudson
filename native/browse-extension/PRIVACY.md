# Hudson Browse privacy policy

Effective 28 November 2026. This policy covers the Hudson Browse extension for Chrome and other Chromium browsers, published by the Hudson project.

## What the extension is for

Hudson Browse has a single purpose: it lets Hudson, the personal agent platform you run on your own computers, use your own browser on your behalf. With it, Hudson's agents can open and drive their own tabs, read and screenshot the pages they open, and hand a page back to you when a step needs a person, such as a login, a passkey, a CAPTCHA or a payment confirmation.

## Where data goes

The extension talks to exactly one program: `hudson-browse`, the browser engine of the Hudson installation on the same computer. It connects to it over a WebSocket on the loopback address (`ws://127.0.0.1:<port>/extension`, port 19988 by default, or one of a small fixed set of fallback ports), and checks whether it is running with a request to `http://127.0.0.1:<port>/version`. Hudson's engine accepts those connections only from loopback and only from Hudson Browse's own extension origins. The extension connects to a different address only if you type one yourself under Advanced in its settings.

The extension does not send anything to the Hudson project, to its authors, to an analytics or advertising service, or to any other third party. It contains no analytics, telemetry, crash reporting, advertising or remote code, and it loads no scripts from the network.

What travels over the local connection is what your Hudson agents ask for while they work in a tab: page structure and text, screenshots, the page's network and console activity, and the results of the clicks, typing and navigation they perform. Your Hudson installation receives that data on your own computer. What Hudson then does with it (for example, sending page text to the AI model behind your own ChatGPT subscription so an agent can decide its next step, or relaying it to Hudson on your other devices over Hudson's end-to-end encrypted connection) is governed by Hudson, which you run and configure yourself, and not by this extension.

## Pairing

Before it will drive anything, the extension must be paired with Hudson on your computer. You start pairing in Hudson under Settings → Browser → Connect Chrome. Hudson creates a one-time, eight-character code that expires after ten minutes and stores only a slow (PBKDF2) hash of it. The extension and Hudson then run an ephemeral elliptic-curve Diffie-Hellman (P-256) exchange, prove to each other that both hold the code, and Hudson issues the browser a random token of its own, sent wrapped under the session key. On every later connection both sides prove possession of that token with HMACs over fresh random values, so the token itself never crosses the connection again. Revoking the browser in Hudson deletes the token, and the extension can no longer connect until it is paired again.

## What the extension stores

Everything the extension keeps is stored in your browser's own extension storage (`chrome.storage.local`, and `chrome.storage.session` for data that is cleared when the browser closes). None of it is synchronised to your Google account or sent anywhere.

- The pairing token for Hudson on this computer, the most recently used one-time code until it is spent or expires, and the codes already spent.
- A random identifier for this browser profile, the name you give the browser for agents, and the address and port of Hudson's engine.
- Your settings: where agent tabs open, tab grouping and collapsing, idle tab closing, muting, human-like input, handoff notifications and experimental features.
- Bookkeeping for the agents' own tabs and tab groups, so they can be found and tidied after the browser restarts.
- A diagnostic log of up to 500 connection and tab events in session storage, cleared when the browser closes. It records events such as "connected" or "tab attached", never page contents, form values or passwords, and leaves your computer only if you copy it yourself with Copy diagnostics.

The extension never records what you type. Values typed during a handoff, including passwords, one-time codes and card numbers, are not stored, logged or sent by the extension. When Hudson fills a saved login or payment card for an agent, it does so through the browser's debugging protocol from Hudson on your computer; the extension passes the command along and keeps nothing.

Uninstalling the extension removes everything it stored.

## Permissions and why each is needed

- **debugger**: Hudson's agents drive tabs through the Chrome DevTools Protocol: navigating, reading the accessibility tree and page text, clicking, typing, taking screenshots and reading network and console activity. This is the extension's core function, and it is used only on tabs the agents opened themselves or tabs you lend to Hudson by clicking the toolbar button. While a tab is attached, Chrome shows its "started debugging this browser" bar.
- **tabs**: to open, find, activate, move and close the agents' own tabs, to adopt pop-up windows an agent's page opens, and to show the toolbar badge and title that say whether Hudson is using a tab.
- **tabGroups**: to keep the agents' tabs together in a labelled group, one shared group or one per task as you choose, collapsed out of your way when you are not looking at them.
- **storage**: to keep the pairing token, your settings and the bookkeeping listed above.
- **alarms**: to reconnect to Hudson on a schedule after the browser or Hudson restarts, and to close agent tabs that have been idle longer than the limit you set.
- **scripting**: to show the in-page card that tells you an agent is waiting for you (for a login or a payment confirmation, for example) with a Continue button, and the small status pill on pages Hudson is using.
- **webNavigation**: to notice when a page an agent is driving opens a new tab or window, so the agent can follow it.
- **notifications**: to tell you, when you choose, that an agent is waiting for you on a page, and to explain why a tab could not be shared.
- **Host permission for all sites (`<all_urls>`)**: your agents work on whatever sites you send them to, and the in-page handoff card and status pill must be able to appear on those pages. The extension does not read or change any page unless Hudson is using that tab.

## Children

Hudson Browse is not directed at children and collects no information from anyone beyond what is described above.

## Changes and contact

Changes to this policy are published with the extension's source in the Hudson repository, under `native/browse-extension/PRIVACY.md`, and take effect with the extension version that carries them. Questions about this policy can be raised on the Hudson project's issue tracker.
