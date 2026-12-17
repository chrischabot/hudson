# Chrome Web Store listing: Hudson Browse

The text and assets to enter in the Chrome Web Store developer dashboard when publishing `release/hudson-browse-<version>.zip` (built by `bun run pack`).

## Store listing

- **Name:** Hudson Browse
- **Summary (132 characters at most):** Lets your Hudson agents use your real Chrome: open their own tabs, take screenshots, and hand logins and payments back to you.
- **Category:** Productivity → Tools
- **Language:** English
- **Icon:** `public/icons/icon-128.png`
- **Small promotional tile (440×280):** `store/promo-small.png`
- **Screenshots (1280×800):** `store/screenshot-setup-light.png` (pairing), `store/screenshot-settings-dark.png` (settings)
- **Homepage and support:** the Hudson project's repository and issue tracker
- **Privacy policy:** the published copy of `PRIVACY.md`

### Description

Hudson Browse connects Chrome to Hudson, the personal agent platform you run on your own computers, so Hudson's agents can do their web work in your real browser, with your own sign-ins, extensions and payment methods, instead of a blank browser in a data centre.

With Hudson Browse, an agent can:

- open its own tabs, kept together in a labelled tab group and out of your way;
- read pages, fill forms, click through flows and take screenshots;
- use a tab you lend it by clicking the toolbar button, and give it back when you click again;
- hand a page back to you for anything only you should do, such as a passkey, a CAPTCHA, a two-factor prompt or a payment confirmation, with a card on the page and a notification if you want one.

Pairing takes one click. In Hudson, open Settings → Browser → Connect Chrome: Hudson opens this extension with a one-time code, and the two pair over an encrypted exchange. Agents on your other Hudson hosts reach this browser through Hudson on this computer, never directly.

The extension talks only to Hudson on the same computer, over the loopback address. It sends nothing to Hudson's authors or to anyone else, contains no analytics or advertising, and never records what you type.

Hudson Browse is open source under the MIT licence and derives from the `browse` extension by opencode.

## Privacy practices tab

### Single purpose

Hudson Browse lets the user's own Hudson installation, running on the same computer, drive browser tabs on the user's behalf and hand steps back to the user when a person is needed.

### Permission justifications

- **debugger:** Hudson's agents drive tabs through the Chrome DevTools Protocol (navigation, reading the page, clicks and typing, screenshots, network and console activity). Used only on tabs the agents opened or tabs the user lends with the toolbar button.
- **tabs:** Opening, finding, activating and closing the agents' own tabs, adopting pop-ups their pages open, and showing the per-tab toolbar badge and title.
- **tabGroups:** Keeping the agents' tabs in a labelled, collapsible tab group.
- **storage:** Keeping the pairing token, the user's settings and the bookkeeping for the agents' tabs.
- **alarms:** Reconnecting to Hudson after restarts and closing agent tabs that have been idle longer than the user's limit.
- **scripting:** Showing the in-page card that asks the user to take over a step, and the status pill on pages Hudson is using.
- **webNavigation:** Noticing when a page an agent drives opens a new tab or window, so the agent can follow it.
- **notifications:** Telling the user that an agent is waiting for them, when the user turns that on, and explaining why a tab could not be shared.
- **Host permission `<all_urls>`:** Agents work on whichever sites the user sends them to, and the handoff card must be able to appear on those pages. No page is read or changed unless Hudson is using that tab.

### Remote code

No. All code is packaged in the extension; it loads no scripts from the network.

### Data usage

The extension handles website content (page text, structure and screenshots of the tabs agents use) and passes it only to Hudson on the same computer, for the extension's single purpose. It collects no personally identifiable information, health, financial, authentication, personal communications, location or web history data for the developer, does not sell or transfer data to third parties, does not use or transfer data for purposes unrelated to its single purpose, and does not use or transfer data to determine creditworthiness or for lending.

## Before each submission

1. `bun run build` and `bun run pack` in `native/browse-extension`; note the printed SHA-256.
2. Upload `release/hudson-browse-<version>.zip`. The packer removes the manifest `key` field, which the store rejects.
3. After the first publication, set the store item's id as `HUDSON_BROWSE_STORE_ID` when building `hudson-browse` (or in the daemon's environment) so Hudson accepts the store build as well as the unpacked one.
