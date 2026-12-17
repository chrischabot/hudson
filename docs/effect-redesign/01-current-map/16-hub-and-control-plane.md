# Hudson atlas 16 · Hub and control plane

## 1. Hub and control-plane architecture

The control Worker provides Hudson's public HTTP, email, and WebSocket entry point. An owner can deploy the Worker into their own Cloudflare account. The same object contracts run in local workerd scenarios. Bun packages releases and runs repository tooling. The accountless host and its local placement authority are a separate runtime path outside this slice. Preserve the choice of local or account authority at that boundary. [Deployment design](../../../design/04-control-plane-identity-sync.md) · [Worker entry point](../../../apps/control/src/worker.ts#L571) · [Wrangler bindings](../../../apps/control/wrangler.jsonc) · [Local placement](../../../packages/protocol/src/trust/local-placement.ts).

| Component | Authority and state |
| --- | --- |
| Control Worker | Origin, optional Cloudflare Access, jurisdiction, edge limits, public discovery, JWT and ticket signing, provider ingress, and blob authorization. It supplies trusted proof headers. [Worker router](../../../apps/control/src/worker.ts#L123) · [Authorization](../../../apps/control/src/authorization.ts#L26) |
| AccountHub | Account SQLite, signed membership and projections, writer epochs, hibernating sockets, sealed directory and mail, push and event queues. HubAccount composes repositories and starts recovery. [AccountHub](../../../packages/hub/src/hub.ts#L69) · [HubAccount](../../../packages/hub/src/account.ts#L77) |
| ChannelGateway | Per-account provider connections, webhook and identity projection, delivery ledger, media, listeners, cards, and notices. Provider identities and adapter authentication live in the channels package. [Object factory](../../../packages/hub/src/channels/index.ts#L47) · [Service](../../../packages/hub/src/channels/service.ts#L88) |
| IngestShard | Per-hook high-volume configuration replica and accumulator. The SHARD namespace also hosts inbound email address routes under different object names. AccountHub owns source authority, placement, and held events. [Shard](../../../packages/hub/src/event-shard.ts#L432) · [Email route object](../../../packages/hub/src/ingress/email-routes.ts#L84) |
| Sentinel | Durable cloud checks and GitHub delivery reconciliation, with per-job generation and receipts. [Account adapter](../../../packages/hub/src/events/sentinel-account.ts#L100) · [Scheduler](../../../packages/hub/src/events/sentinel.ts#L150) |
| SandboxKeeper | Per-keeper machine state, provider effects, checkpoint and restore references, successor and release evidence. Fly is the configured provider here. [Worker binding](../../../apps/control/src/keeper-object.ts#L18) · [Keeper](../../../packages/hub/src/keeper/index.ts#L101) |
| Secondary apps Worker | Isolated MCP Apps and HTML frame responses on HTTPS and a different registrable domain. The control router rejects requests at that origin and /v1 requests carrying it. [Origin check](../../../apps/control/src/apps-origin.ts#L3) · [Apps Worker](../../../apps/control/src/apps-sandbox.ts#L5) |

The relay forwards encrypted peer DATA and stores opaque owner ciphertext. Routing metadata has its own visibility. Public ingress verifies or seals provider plaintext where the adapter requires it. Keeper can open a provider grant with its deployment key. Owner mail, transcripts, host account keys, provider secrets, staging, and session records each have distinct encryption and storage contracts. [Sealed registry](../../../packages/hub/src/sealed-registry.ts) · [Keeper deployment key](../../../apps/control/src/deployment-keys.ts#L94) · [Notification seal](../../../packages/protocol/src/hub/notification-seal.ts) · [Ingress staging](../../../packages/hub/src/ingress/staging.ts).

## 2. Complete file-by-file index

[Source index](#6-source-index) gives each file's role, declarations and protocol, storage, and authority anchors. Scope includes deployment examples, manifests, release entry points, and generated Worker bindings. It excludes test directories, test/spec file suffixes, and the hub test scheduler. The generated files contribute 31,187 lines of upstream runtime declarations and deployment bindings, with the installation-specific declarations linked in the index.

| Tree | Non-test files | Files under src | Lines |
| --- | ---: | ---: | ---: |
| packages/hub | 128 | 124 | 46,675 |
| apps/control | 35 | 26 | 19,223 |
| Total | 163 | 150 | 65,898 |

The index pins baseline ee847b2dd45fa25a217b95d572878b5c93648827 and working-tree SHA-256 48815fefead711ba172b1b48ba1f53bd04a2c414e705d7328cac5975c045fadb. The digest hashes each sorted repository-relative path, NUL, full file bytes, and NUL. The inventory was checked against tracked and nonignored files in both trees. The proof for this atlas is static source coverage. The journey links identify the runtime checks for the rewrite.

## 3. Flows, actions, and state machines

### Enrollment, passkey discovery, device codes, and revocation

[UJ-01](../../../e2e/journeys/UJ-01.journey.ts) covers verified first install, subscription sign-in, resumable onboarding, and daemon survival. Here the separate account enrollment path starts with the signed genesis. [UJ-07](../../../e2e/journeys/UJ-07.journey.ts) covers paired phone access, host sleep, cached transcript, concurrent answers, reconnect, hibernation, and mobile accessibility. These are acceptance contracts.

1. **Account bootstrap.** Register POST applies the IP limit and configured open/invite policy. The invite comparison is constant time. Verify the signed genesis, derive account ID from genesis, sanitize forwarded headers, and name the object in the selected jurisdiction. MembershipRepository verifies and commits initial chain, head, principals, and passkeys. Bootstrap of hosted membership and signed first-attach placement have specific replay/seed rules. The ticket path can refuse until placement seed completes. [registerAccount](../../../apps/control/src/register.ts#L49) · [Membership registration](../../../packages/hub/src/membership.ts#L374) · [First attach](../../../packages/hub/src/first-attach.ts#L61) · [Placement seed](../../../packages/hub/src/placement.ts#L618).
2. **Token exchange and current authority.** Edge validates origin, request method, identifiers, access claims, DPoP and token thumbprint, scope and namespace. AccountHub re-resolves live authority and atomically consumes nonce and proof. Token issuance checks returned account, principal and thumbprint before signing. Keep rotation, previous-key retirement, DPoP nonce, clock-skew hints, private caching, actor kind, pending resume, and epoch. [Edge authorization](../../../apps/control/src/authorization.ts#L26) · [Object token dispatch](../../../packages/hub/src/hub.ts#L399) · [Auth repository](../../../packages/hub/src/auth.ts#L190) · [Token wire](../../../packages/protocol/src/trust/tokens.ts).
3. **Device pairing.** A device pairing lasts 120 seconds. Host and sandbox pairings last 600. The device path is open → committed → revealed → welcomed. Guest commits a digest and MAC. Creator supplies a nonce. Guest reveal binds keys and excludes a supplied principal/host. Confirmation records matched and request ID, and three mismatches cancel. Welcome checks the accepted membership admission sequence, creator, and matching signature key, exchange key, platform, and principal. It stores a sealed result. Preserve idempotent identical reveal/welcome, receipt-gated issuer and result, creator-specific view, expired/cancelled/used/conflict replies, and optional network observation. Host invite reveal can start directly from open, whereas sandbox certifies a delegated join with a separate result. [Pairing state and lifetimes](../../../packages/hub/src/pairings.ts#L18) · [Repository](../../../packages/hub/src/pairings.ts#L209) · [HTTP action dispatch](../../../packages/hub/src/pairings.ts#L740) · [Pairing protocol](../../../packages/protocol/src/trust/device-pairing.ts).
4. **Delegated identity.** Validate issuer and grant against the membership chain, certificate and recipient, placement kind and epoch, and expiry. Host-kept uses custodian authority. Self-kept can bind a standing certificate to boot proof and keeper generation. Released-dependent records and renewal are part of the authority history. Noise enrollment fetch and recipient listing apply separate device/host checks. [Enrollment and prune](../../../packages/hub/src/auth.ts#L544) · [Delegation proof](../../../packages/protocol/src/trust/tokens-delegation.ts) · [Noise enrollment](../../../packages/hub/src/noise-enrollment.ts#L30).
5. **WebAuthn.** Discovery options accept the discovery flag alone. A 72-byte packet carries a 120-second expiry, random region, and origin-bound HMAC. Verify it before routing by assertion userHandle. Account verifies origin/RP ID, challenge, user verification, credential activity, key and counter, then records a replay marker. The signed-draft enroll path has one-time challenge reservation and consumption inside guarded membership append. Desktop exchange binds a one-use code to challenge, principal, credential and optional sealed payload. Existing-device registration has its own actor check, challenge, attestation, and reproducible receipt. Preserve generic discovery refusal and the status difference for config failure. [Discovery](../../../apps/control/src/passkey-discovery.ts#L31) · [Account passkeys](../../../packages/hub/src/passkeys.ts#L247) · [Passkey registration](../../../packages/hub/src/passkey-registration.ts#L56) · [Desktop proof](../../../packages/protocol/src/trust/desktop-signin.ts).
6. **Typed device codes.** Account enables/disables. Guest create and poll are edge IP-limited and DPoP-bound. Creation stores candidate key, nonce, admission, observed address and expiry. Active admin inspects, compares code in constant time, and binds confirmation to its thumbprint. A miss clears confirmation. Five misses terminate the attempt. Approval appends exactly the bound signed host admission and sets approved in one guarded transaction. Poll distinguishes pending 202, approved evidence, not found and expired/cancelled. Disable clears attempts. [Edge flow](../../../apps/control/src/device-code.ts#L7) · [Account flow](../../../packages/hub/src/device-code.ts).
7. **Mobile, recovery and revocation.** Mobile enrollment CORS uses capacitor://localhost, an explicit path, method and header allowlist, and DPoP-Nonce/Retry-After exposure. Pairing-Receipt and Hudson-Signature are route-specific. WebSocket passes through. Bare DPoP recovery uses a distinct actor for log and recovery wrap. Signed revocation changes the projections, prunes dependents, reconciles channel grants and refreshes shards. Live peers are rechecked and stale sessions close. Voluntary retirement sends its own notice. [Mobile wrapper](../../../apps/control/src/mobile-enrollment.ts#L22) · [Recovery](../../../packages/hub/src/recovery.ts#L33) · [Key wraps](../../../packages/hub/src/key-wraps.ts#L373) · [Membership gossip and revocation](../../../packages/hub/src/account.ts#L844) · [Retirement](../../../packages/hub/src/account-retirement.ts#L55).

### Multi-device relay, presence, and offline catch-up

| State or action | Behavior to preserve |
| --- | --- |
| Ticket and upgrade | POST validates access/DPoP then current account admission. Ticket lifetime is at most 60 seconds and bounded by access expiration. Host alone may request listener role. GET requires upgrade, supported subprotocol and exactly one t, with a version descriptor at 426 for protocol mismatch. boot=1 requires sandbox kind. Strip query before the trusted object request. [Edge ticket and upgrade](../../../apps/control/src/socket-upgrade.ts#L46) |
| Pending | Revalidate ticket, key and epoch before creating the WebSocket pair. Tag by role and persist attachment. HELLO includes nonce, limits, account, time, and optional blob capability. First AUTH is 65 bytes including kind. Authenticate within 30 seconds. Ping/pong auto-response can keep the object asleep. [Accept and message](../../../packages/hub/src/sockets.ts#L188) |
| Boot and resume | After the signed AUTH, boot-bound standing sandbox uses a boot proof bound to the original nonce. Pending-resume uses a distinct expected epoch. Recheck current authority after the claim and send committed placement receipts before READY. Invalid proof fences or closes. Temporary keeper restore unavailability closes 1013. [Authenticate](../../../packages/hub/src/sockets.ts#L627) · [Boot](../../../packages/hub/src/sockets.ts#L690) · [Resume](../../../packages/hub/src/sockets.ts#L744) |
| Ready and wake | READY includes head, directory revision and attestations. Non-listener hosts get shell/mail/held counts, dependent mail and watcher state. A bounded 16,384-byte attachment preserves role, head and reciprocal route tuples across hibernation. Replacement is per host and role. Cold wake restores timers and reconstructs routes only from matching ends. [READY header](../../../packages/hub/src/account.ts#L681) · [Attachments](../../../packages/hub/src/sockets.ts#L562) · [Ready transition](../../../packages/hub/src/sockets.ts#L794) |
| Multiplexing | OPEN revalidates both authorities, chooses peer route ID and saves both sides, with rollback of the first attachment if the second fails. OPEN_FOR_PEER precedes OPENED. DATA validates rid/size, optional DATA-only ceiling and live route, replaces the ID and relays encrypted bytes. CLOSE removes both directions. Listener traffic enters a text-only path. [DATA](../../../packages/hub/src/sockets.ts#L291) · [Open/close](../../../packages/hub/src/sockets.ts#L955) · [Binary framing](../../../packages/protocol/src/hub/binary.ts) |
| Directory | Signed log pull and recent log.head gossip serve different catch-up roles. Directory revisions, tombstone floor and audience select snapshot, delta or page. DIR_PUT uses current owner and placement. DIR_LIVE checks owner and relays raw bytes; watcher count/cadence and focus drive consumers. Last seen can come from the live attachment or durable disconnect record. [Directory](../../../packages/hub/src/directory.ts#L225) · [Mirror authority](../../../packages/hub/src/directory-authority.ts) · [Watchers/live frames](../../../packages/hub/src/directory-subscriptions.ts) · [Presence](../../../packages/hub/src/presence.ts) |
| Mail | MAIL_PUT and HTTP /v1/cmd admit bounded sealed bytes with actor, destination, request ID, body, placement and epoch constraints. Retry can duplicate, conflict, return terminal receipt, or be withdrawn. Send MAIL_ITEM after commit, require a valid offered item for MAIL_ACK, and keep expiry, offline keeper/custodian wake, and dropped-message outcomes distinct. Preserve HTTP 202 and command receipt polling. [Mailbox](../../../packages/hub/src/mailbox.ts#L556) · [Delivery](../../../packages/hub/src/mail-delivery.ts#L75) · [Edge poll](../../../apps/control/src/cmd.ts#L4) |
| Placement | Fence actor, resource and epoch. Commit placement and effects before executing activate, retarget, release, moved, timeout, attention and export deletion. Repoint held events and sealed mail with their own signed placement claims and receipts. Host departure, thread retirement and account erasure have separate authority and cleanup. [Placement](../../../packages/hub/src/placement.ts#L667) · [Effects](../../../packages/hub/src/placement-delivery.ts#L30) · [Mail repoint](../../../packages/hub/src/mailbox.ts#L1002) · [Event repoint](../../../packages/hub/src/events/placement.ts#L14) |

### Keeper and provider lifecycle

- **Grant and authorization.** dispatchKeeper applies a route-specific claim matrix for owner devices, browser, hosts and sandboxes. SandboxKeeper checks account and keeper, body shape, proof and thumbprint, epoch and guest signature where applicable. Owner release distinguishes staged owner, admin, and sandbox proofs. Internal mail, erase, restore and turnover use dedicated routes. The sealed registry holds the provider deposit. The Keeper opens that grant with its deployment ECDH key. The Fly grant matches recipe, owner/sandbox labels, machine and resize receipt before provider use. [Edge permits](../../../apps/control/src/keeper.ts#L13) · [Object authority](../../../packages/hub/src/keeper/index.ts#L188) · [Sealed provider deposit](../../../packages/hub/src/sealed-registry.ts#L269) · [Fly grant](../../../packages/hub/src/keeper-providers/fly-grant.ts#L5).
- **Arm, create, and coordinate.** Arm records the named running sandbox. Create checks labels, provider, and deposited grant before first provision. The object persists operation and replay reservations. Beat, checkpoint and appointment have different proof handling. An awaited generation needs the matching confirmation. Stale replay, lower accepted no-op, and future epoch refusal have separate branches. An internal mail notice records a pending wake reason. Duplicate appointments differ from conflicting ones. [Keeper fetch](../../../packages/hub/src/keeper/index.ts#L325) · [Create](../../../packages/hub/src/keeper/index.ts#L496) · [Operation dispatch](../../../packages/hub/src/keeper/index.ts#L609) · [Storage](../../../packages/hub/src/keeper/storage.ts#L182).
- **Durable job transitions.** Alarm selects appointment, guest pause, mail wake, idle inspection or cleanup. The keeper checks the current job ID when advancing or applying a result. Follow guest_pause, inspect/reconcile, daemon/start, resize, resume/reboot, destroy/release, confirm/release_confirm, create, lost, and release_snapshots. Effect keys, retry times, provider result classification, and transient/terminal notices are observed behavior. Release confirms disappearance before cleanup. Fly uses named machines/volumes and labels to disambiguate a prior success and a collision. [Lifecycle choose](../../../packages/hub/src/keeper/lifecycle.ts#L341) · [Lifecycle dispatch](../../../packages/hub/src/keeper/lifecycle.ts#L428) · [Fly adapter](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L81) · [Fly first provision](../../../packages/hub/src/keeper-providers/fly-provision.ts#L57).
- **Capture, turnover, and restore.** Capture reserves source handle and epoch, prunes retained snapshots in order, and commits a receipt after provider result. Recovery handles captures whose provider effect may have happened. Re-creation selects a retained checkpoint or provider-preserved disk, with a lost branch when storage is gone. The keeper and account exchange started, created and destroyed turnover evidence and remember generation, boot key, certificate and restore source. Restore authorization and signed generation answer use separate contracts. Preserve the source and target epoch throughout restart and restore. Loss and attention are deduplicated and can produce a directory update and push. [Capture](../../../packages/hub/src/keeper/lifecycle.ts#L160) · [Successor and restore state](../../../packages/hub/src/keeper/storage.ts#L272) · [Restore source](../../../packages/hub/src/keeper/restore.ts#L8) · [Generation ledger](../../../packages/hub/src/generation.ts#L49) · [Keeper notices](../../../packages/hub/src/keeper-notice.ts#L234).

### Webhook, email, event relay, and callback delivery

1. **Hook admission.** The public token is a 16-byte nonce and 16-byte truncated account/hook-bound HMAC tag. OTLP logs/traces use Bearer on dedicated routes. Lookup and capacity check precede a bounded body read. Graph alone may use GET on its hook route. GitHub and Sentry retain their capacity exception. GitHub bodies over 256 KiB use encrypted R2 staging and deferred discard. High-volume lookups cache a shard hint, evict stale 404, and preserve failure/retry statuses. [Hook router and limits](../../../packages/hub/src/ingress/hook.ts#L87) · [Token](../../../packages/hub/src/ingress/token.ts#L16) · [Edge ingress](../../../apps/control/src/ingress.ts#L28).
2. **Verify provider and commit.** EventIntake checks stored digest and current or grace-window provider credential, dispatches the original bytes to the provider module, and models unauthorized, challenge, duplicate, retry, full, pressure, and accepted separately. Host-verified hooks seal raw request for the current host. Gateway-verified hooks normalize, route, seal/retain and deduplicate. Recheck source revision during commit. Provider success statuses, event and delivery keys, receive time, freshness, and source health are part of the contract. [Receive](../../../packages/hub/src/events/intake.ts#L646) · [Raw forwarding](../../../packages/hub/src/events/intake.ts#L578) · [Provider dispatch](../../../packages/events/src/sources/index.ts) · [Hook credential lifecycle](../../../packages/hub/src/events/hooks.ts#L249).
3. **Shard, queue, and Sentinel.** The account projects config and authority; each shard retains a local snapshot and folds deliveries into pending deltas. It sends durable CBOR packets with replay receipts at the account. Maintain cutoffs during a placement change. EventQueue owns per-host credit and ordered offers, separate group receipts, raw inbox, retention and expiry. EventMaintenance recovers and reoffers, prunes, escalates offline events, and queues notices. Sentinel schedules checks by generation, records attempts, and emits redelivery coverage gaps. [Shard replica](../../../packages/hub/src/event-shard.ts#L269) · [Packet lifecycle](../../../packages/hub/src/events/shard.ts#L102) · [Account receipt](../../../packages/hub/src/events/intake.ts#L215) · [Queue credit, offers and acks](../../../packages/hub/src/events/queue.ts#L313) · [Event maintenance](../../../packages/hub/src/events/maintenance.ts#L55) · [Sentinel](../../../packages/hub/src/events/sentinel.ts#L150).
4. **Inbound email.** Require configured domain and SHARD. Resolve localpart plus token, lowercase slug at lookup, and check source type, token and rawSize/bounded stream. Preserve the envelope, raw MIME bytes and forwarded headers. The provider verifies the local Email Routing receipt and projects SPF, DKIM, and DMARC results attributed to the configured receiver. Keep the exact SMTP-adapter rejection text for unknown address, oversized message and permanent failure. A 429 or 5xx raises a temporary failure. [Worker email](../../../apps/control/src/inbound-email.ts#L5) · [Email ingress](../../../packages/hub/src/ingress/endpoints.ts#L103) · [Route directory](../../../packages/hub/src/ingress/email-routes.ts#L84) · [Email provider](../../../packages/events/src/sources/email.ts#L160).
5. **GitHub App callbacks and provider delivery.** Manifest/callback/installed carry deployment owner proof, browser state, one-time exchange, sealed app credentials, installation and user/repository verification. The channel route publishes binding and links numerical provider identity. Owner mention and comment outbox has distinct input and effect identity. Coding-app installation-token issuance has separate setup, account authority and bounded repository token. [GitHub App stages](../../../packages/hub/src/events/github-app.ts#L353) · [Deployment route](../../../packages/hub/src/ingress/github-deployment.ts#L124) · [Channel links](../../../packages/hub/src/events/github-channel-setup.ts) · [Comment outbox](../../../packages/hub/src/events/github-channel.ts#L34) · [Coding app token](../../../packages/hub/src/git-installation.ts#L27).
6. **Connector OAuth callback.** Fixed relay state and explicit path both resolve account, host and state. Resolve that host's current exchange key, seal the raw URL query, and deposit against the matching recipient ID. Mailbox computes deterministic host/state request identity, rechecks authority, binds TTL and capacity, and clears sealed data after delivery while retaining dedup evidence. Generic callback HTML and status deliberately collapse several outcomes. [Relay](../../../apps/control/src/connector-callback.ts#L47) · [Callback put](../../../packages/hub/src/mailbox.ts#L399) · [Callback wire](../../../packages/protocol/src/hub/connector-callback.ts).

[UJ-14](../../../e2e/journeys/UJ-14.journey.ts) covers source setup, 10,000 GitHub events and one manager wake, event read by ID, urgent offline push, project move with an open batch, overnight retention, and failed-check response. It joins the provider receipt to host event execution.

### Channel gateway, media, and push

- **Routing and provider identity.** /ch validates binding/adapter and resolves the named Gateway through the webhook directory. AccountHub verifies current owner-device authority for channel management before forwarding to the Gateway. Gateway service composes provider callback, grant projection, listener, stream, delivery, notice, and card handling. Provider and channel principal identity are distinct from sender display name. [Public resolution](../../../packages/hub/src/ingress/channel-webhook.ts#L31) · [Management](../../../apps/control/src/account-channel.ts#L48) · [Gateway dispatch](../../../packages/hub/src/channels/control.ts#L155) · [Provider dispatch](../../../packages/channels/src/webhook.ts).
- **Agent output, tools, and owner actions.** Preserve raw forwarded envelopes, request/thread ID, host and sender identity, current placement, and the settled chief or manager authority. The host answer path and cross-channel card resolution are separate effects. Listener forwarding tracks leases, presence, raw input, and Discord, Slack and iMessage differences. Notices, briefing, mirror, burst, handoff, and preference commands each have their own schemas. [Output route](../../../packages/hub/src/channel-uplink.ts#L7) · [Agent tool](../../../packages/hub/src/channel-agent-tool.ts#L10) · [Host answer](../../../packages/hub/src/channels/host-answer.ts#L32) · [Listeners](../../../packages/hub/src/channels/listeners.ts#L108) · [Notice uplink](../../../packages/hub/src/channel-notice-uplink.ts#L10) · [Tool contract](../../../packages/protocol/src/hub/channel-tools.ts).
- **Media and relay.** The public media ticket HMAC covers canonical domain/account/hash/expiry and lasts at most 300 seconds. Check exact parameter shape and time before account-scoped R2 retrieval. Return private no-store binary. Channel upload, opaque blob relay, and unsealed provider media have different object/address and actor rules. Channel upload checks authority before forwarding the body. Blob relay keeps grant/operation/receipt, range, ETag and multipart semantics and placement-bound kept-object retention. [Media signing](../../../packages/hub/src/channel-media-signature.ts#L13) · [Public retrieval](../../../apps/control/src/channel-media-ticket.ts#L5) · [Upload](../../../apps/control/src/channel-file-upload.ts#L6) · [Blob relay](../../../apps/control/src/blob-relay.ts#L137) · [Grants](../../../packages/hub/src/blob-grants.ts#L67) · [Kept objects](../../../packages/hub/src/kept-blobs.ts#L97).
- **Push admission.** Validate header and sealed size, urgency, expiry, collapse, uniqueness and current host placement. Threadless agent notice requires the settled chief. Host publish requires sealed bytes. System attention uses separate constructors and visibility. Decide focus suppression, banner, quiet queue, active elsewhere, collapse, folding, urgent grace, badge, and initial receipts inside the durable decision. Free plan defers jobs; paid can deliver inline. Preserve resolution and timing, including replacement of pending deliveries and updates to device outcomes. [Admission](../../../packages/hub/src/push/index.ts#L343) · [Presence and quiet hours](../../../packages/hub/src/push/presence.ts) · [Resolution](../../../packages/hub/src/push/index.ts#L641) · [System attention](../../../packages/hub/src/push/system.ts).
- **Push providers and settlement.** Persist job state before external send and keep provider/group/inline recovery. Exact generic text, summary count, title and badge are user-visible. WebPush carries sealed payload, stable collapse tag, expiry-based TTL, urgency, notification link, and encrypted declarative payload. APNs sends mutable content where it fits, with ID/kind/thread fallback. FCM uses an independently scoped provider token and encoded data envelope. Preserve provider status classification and disabled subscription notification. [Group settlement](../../../packages/hub/src/push/index.ts#L831) · [Provider send](../../../packages/hub/src/push/index.ts#L982) · [Web payload](../../../packages/hub/src/push/webpush.ts#L262) · [Native transport](../../../packages/hub/src/push/native.ts#L212) · [Notification AAD](../../../packages/protocol/src/hub/notification-seal.ts).

[UJ-12](../../../e2e/journeys/UJ-12.journey.ts) covers Telegram and Slack, sender identity collision, cross-channel question and answer, project handoff, quiet-hours digest with urgent exception, and morning briefing. Carry through the exact downstream prompts, steers, tool outcomes, and context. Their source owners are indexed in the [prompt and compaction atlas](06-agent-prompts-context-compaction.md) and the [tool atlas](07-agent-tools-registry-scm.md).

## 4. Parity-critical inventory

| Boundary | Contract and inspection point |
| --- | --- |
| HTTP and discovery | Route precedence, method, origin, environment and feature availability, scope, account/jurisdiction, body handling, status, Allow, CORS, cache, Retry-After, public release/build descriptor, distinct signing and keeper keys and rotation. Preserve trusted proof-header substitution. [Worker dispatch](../../../apps/control/src/worker.ts#L123) · [Access](../../../apps/control/src/access.ts#L19) · [Registration](../../../apps/control/src/register.ts#L18) |
| Identity and enrollment | Signature domains, access token issuer/audience, DPoP method/URL/time/nonce, one-use proof transaction, canonical membership hash and sequence, signer and grant proof, revocation projection, passkey origin/counter, pairing receipts, device-code attempts, pending resume and current epoch. [Auth](../../../packages/hub/src/auth.ts#L190) · [Membership](../../../packages/hub/src/membership.ts#L326) · [Attestations](../../../packages/hub/src/head-attestations.ts#L56) · [Trust contracts](../../../packages/protocol/src/trust/index.ts) |
| End-to-end relay | Exact kind numbers, binary headers, record bounds, subprotocol, DATA route rewrite, classification of text controls, opaque sealed byte forwarding, recipient/AAD and placement fence. Metadata, protected ciphertext, and keys have different allowed readers. [Binary relay](../../../packages/protocol/src/hub/binary.ts) · [Text controls](../../../packages/protocol/src/hub/controls.ts) · [Key wraps](../../../packages/hub/src/key-wraps.ts#L170) · [Sealed mail](../../../packages/protocol/src/hub/mailbox-envelope.ts) |
| Provider and staged secrets | Each deposit selector, actor and retention rule. Keeper-specific ECDH grant opening. Separate staging, provider-secret and owner-encryption domains. Preserving a sealed object requires the same authenticated recipient and byte layout. [Sealed registry](../../../packages/hub/src/sealed-registry.ts) · [Key derivation](../../../packages/hub/src/event-shard.ts#L21) · [Keeper grant](../../../packages/protocol/src/keeper/grant.ts) |
| Webhook and email checks | Keep input method, exact bytes, signature headers, timestamp/nonce, current and previous secret, challenge path, HMAC route, provider event key, generation and verification placement. Use each registered provider module and each channel adapter's own verifier. Email preserves envelope and received authentication headers, and distinguishes permanent rejection from temporary failure. [Intake](../../../packages/hub/src/events/intake.ts#L646) · [Source registry](../../../packages/events/src/sources/index.ts) · [Provider signatures](../../../packages/events/src/sources/gateway-signatures.ts) · [Email provider](../../../packages/events/src/sources/email.ts) · [Channel webhook](../../../packages/channels/src/webhook.ts) |
| Push | Exact generic display text, title, sealed field/header, optional IDs, expiry, urgency, tag, click path, badge, native size fallback, coalesced summaries and action receipts. Keep subscription attestation, focus/quiet behavior, provider retry and revoked-device exclusions. [Payload schema](../../../packages/protocol/src/hub/delivered-push.ts) · [Web presentation](../../../packages/hub/src/push/webpush.ts#L244) · [Native presentation](../../../packages/hub/src/push/native.ts#L66) · [Storage](../../../packages/hub/src/push/store.ts) |
| Durable effects | Preserve transaction-before-effect, request identity, spool and outbox, receipt commit, source/target fenced recovery, hibernation attachment bounds, alarm exhaustion, conditional cleanup, scope-specific export and account erasure. [Placement](../../../packages/hub/src/placement.ts#L667) · [Custody](../../../packages/hub/src/custody-proof.ts#L28) · [Keeper job fields](../../../packages/hub/src/keeper/storage.ts#L23) · [Alarms](../../../packages/hub/src/alarm.ts#L169) |
| Compatibility and exact agent behavior | Retain frame and command discriminants, optional fields and original forwarded control bytes, stored row migrations, source/provider output, user-visible and model-facing fields at host join. The same action sequence must wake the same actor with equivalent tool, prompt, context, and outcome. [Version](../../../packages/protocol/src/version.ts) · [Placement frames](../../../packages/protocol/src/hub/placement-frame.ts) · [Keeper contracts](../../../packages/protocol/src/keeper/index.ts) · [Event wire](../../../packages/events/src/wire.ts) |

### Signature and receipt dispatch at provider boundaries

EventIntake owns route and source revision checks. Preserve each delegated verifier's original input, accepted credential class, timestamp units, errors and handshake. The links identify the callable that defines the exact policy. After use, EventIntake clears the provider secret buffers. A per-request verification port or a new Effect scope must preserve that lifetime. [Intake](../../../packages/hub/src/events/intake.ts#L646) · [authenticateSource](../../../packages/events/src/sources/index.ts#L50).

| Source | Verification and handshake owner |
| --- | --- |
| GitHub hooks and channel mention | Raw body HMAC via X-Hub-Signature-256 with sha256 prefix. GitHub ping, delivery ID and owner-mention adaptation have separate branches. [GitHub source](../../../packages/events/src/sources/github.ts#L25) · [Owner mention/outbox](../../../packages/hub/src/events/github-channel.ts#L17) · [Deployment hooks](../../../packages/hub/src/ingress/github-deployment.ts#L124) |
| Linear | Raw body signature and signed JSON webhookTimestamp within 60 seconds. [Linear verifier](../../../packages/events/src/sources/linear.ts#L29) |
| Sentry | Sentry-Hook-Timestamp permits decimal seconds, floors to milliseconds via truncation, and applies a 300-second window. Sentry-Hook-Signature covers raw body. Request-ID and setup test handshake are separate. [Sentry verifier](../../../packages/events/src/sources/sentry.ts#L17) |
| Stripe | Exactly one t field with a 300-second window and at least one matching v1 HMAC over the timestamp prefix and raw body. Held capacity and retry differ from a successful duplicate response. [Stripe verifier](../../../packages/events/src/sources/stripe.ts#L22) · [Queue admission](../../../packages/hub/src/events/intake.ts#L819) |
| SNS and Pub/Sub | SNS builds the signed envelope, validates topic, timestamp and certificate URL, and verifies the RSA signature with a bounded certificate cache and separately authenticated subscription handshake. Pub/Sub verifies Bearer RS256 JWT issuer, expected audience and email identity, refreshes provider keys, and checks the exact URL audience and claim times. [SNS](../../../packages/events/src/sources/sns.ts#L134) · [Pub/Sub](../../../packages/events/src/sources/pubsub.ts#L61) |
| Generic token, HMAC, EventBridge | Token trusts the already verified URL token flag. Generic HMAC checks configured header, prefix, encoding and digest algorithm, optional timestamp header, and raw body. EventBridge matches a configured header and secret and identifies the event by ID. [Generic contracts](../../../packages/events/src/sources/webhooks.ts#L68) |
| Standard Webhooks and MCP | Standard checks webhook-id, webhook-timestamp, v1 signatures and the ID/timestamp/raw body tuple. MCP additionally binds subscription ID and optional eventId, with a distinct verification handshake for binding the subscription. [Standard and MCP](../../../packages/events/src/sources/webhooks.ts#L155) · [Intake challenge](../../../packages/hub/src/events/intake.ts#L709) |
| Graph and OTLP | Graph returns the validation token handshake and checks each item's clientState and subscription expiration. OTLP checks Bearer credential after the outer hook route and preserves trace/log endpoint selection. [Graph](../../../packages/events/src/sources/webhooks.ts#L269) · [OTLP](../../../packages/events/src/sources/otlp/index.ts#L196) · [Route forms](../../../packages/hub/src/ingress/hook.ts#L32) |
| Cloudflare email | Validate the address token at the edge and again against the stored digest at intake. Provider verify checks the trusted routing receipt. Message-ID and raw SHA-256 have primary/alias roles. Receiver-attributed authentication results, MIME preview/full-body choice, grouping, attachment metadata and normalized event fields are part of parity. [Route](../../../packages/hub/src/ingress/endpoints.ts#L103) · [Receipt adapter](../../../packages/events/src/sources/email.ts#L85) · [Identity and normalization](../../../packages/events/src/sources/email.ts#L160) |
| Channel providers | Gateway delegates channel webhook verification. Slack uses the versioned timestamp/raw-body HMAC and Meta uses sha256 HMAC plus its separate verification-token GET challenge. The adapter factory binds remaining providers and credentials, including Telegram secret token, GitHub, and providers with host listeners. [Channel webhook](../../../packages/channels/src/webhook.ts) · [Adapter factory](../../../packages/channels/src/adapters.ts) · [Slack/Meta](../../../packages/events/src/sources/gateway-signatures.ts) · [Listener fallback](../../../packages/channels/src/fallback/raw.ts) |

### Replay and compatibility anchors

- **Binary and forwarded text.** OPEN and OPEN_FOR_PEER share kind 0x02. DIR_PAGE and DIR_PAGE_REPLY share 0x16. Decode uses direction to pick the layout. DATA is 0x05. Its route ID is rewritten in place, and the same typed view goes to send. Event offers have independent byte and count budgets. Owned controls validate their full schema; forwarded controls keep the raw string and discriminant for the downstream owner. [Binary discriminants and direction](../../../packages/protocol/src/hub/binary.ts#L291) · [DATA rewrite](../../../packages/protocol/src/hub/binary.ts#L370) · [Forwarded control types](../../../packages/protocol/src/hub/controls.ts#L380).
- **Directory and mail.** Directory can delta only if since lies between floor and current revision and there is no newer keeper-loss row. Snapshot shows up to 50 settled shells per host and counts the rest. Page uses a minute/ID cursor and limits to 50. Tombstones age out after 30 days and update the floor. HTTP command receipt polls at monotonic offsets 500, 1,000 and 1,500 ms and yields queued if all remain 202. [Directory subscribe/page](../../../packages/hub/src/directory.ts#L465) · [Directory tombstones](../../../packages/hub/src/directory.ts#L401) · [Command receipt](../../../apps/control/src/cmd.ts#L4).
- **Alarms and async effects.** The timer table keys due time, kind and ref. DurableAlarm runs recovery sources first, selects at most 128 due items by order, and honors per-kind restrictions. Transactional jobs mutate timer and data atomically. External jobs recheck the same occurrence before saving the disposition. Initial failures use native retry through retryCount below six. Exhaustion re-arms a failed occurrence using the 60-second schedule. [Timer schema and schedule](../../../packages/hub/src/alarm.ts#L56) · [Run and dispatch](../../../packages/hub/src/alarm.ts#L344).
- **Relay custody and trust.** Provider-inbound normalized bodies use account/source/epoch sealing and spill retained ciphertext over 49,152 bytes to R2. Raw host-forwarded input, short-lived encrypted staging, and long-lived provider credentials have separate readers. Retained event and channel attachments first obtain account proof. Event R2 reads also require valid, unexpired metadata. Public signed media follows its own narrow ticket route. [Event sealing](../../../packages/hub/src/events/intake.ts#L741) · [Host payload retrieval](../../../apps/control/src/host-payload.ts#L6) · [Explicit staging AAD](../../../packages/hub/src/ingress/staging.ts#L28).

## 5. Architectural smells, duplication, god files, and hot-path allocations

These are source findings and measurement targets for Phase 4. Establish memory and speed baselines against the same workload, data retention, and user-visible output.

| Location | Current cost or coupling | What an optimization must preserve |
| --- | --- | --- |
| Worker, AccountHub and HubAccount | 605, 1,048 and 896 lines. Routes, scope, method and ID validation overlap across Worker, AccountHub and mobile CORS. Operational startup and use-case orchestration are entangled. Several object hops reparse equivalent values. | A common route description can share path captures, methods and scopes. Keep public dispatch precedence and authority rechecks across independent boundaries. Compare failures, forwarding decisions, and byte contracts. [Worker](../../../apps/control/src/worker.ts#L123) · [AccountHub](../../../packages/hub/src/hub.ts#L268) · [Mobile surface](../../../apps/control/src/mobile-enrollment.ts#L3) |
| HubSockets | 1,045 lines. DATA builds a typed view and calls relayData. Wake rebuilds Maps and searches reciprocal attachment tuples. Route, head, focus and presence updates stringify the attachment. Peer cardinality and distinct delivered heads affect fanout and parsing. | Measure copies per DATA, attachment size/write cost, routes per wake and different client lag. Preserve raw DATA and DIR_LIVE paths, reciprocal recovery, scope and epoch fencing, and payload reuse by prior head. [Socket dispatch](../../../packages/hub/src/sockets.ts#L291) · [Route index](../../../packages/hub/src/sockets.ts#L928) · [Relay encoding](../../../packages/protocol/src/hub/binary.ts#L370) · [Head fanout](../../../packages/hub/src/account.ts#L844) |
| Event intake and bounded readers | EventIntake is 933 lines. Separate readers for hook, mailbox, blobs and channel allocation use different sizing/cancellation policies. Large staged hooks still have allocation for read, seal, ciphertext transport and decode. Object hops encode CBOR. | Measure bytes in residence for a large hook, burst, duplicate and R2 failure. A shared reader must carry exact max, stream and abort behavior, pressure policy, and provider raw-byte signature contract. [Hook reader](../../../packages/hub/src/ingress/hook.ts#L48) · [Account reader](../../../packages/hub/src/request-body.ts) · [Mailbox reader](../../../packages/hub/src/mail-delivery.ts#L259) · [Staging](../../../packages/hub/src/ingress/staging.ts#L18) |
| Mailbox, placement, keeper | 1,080, 995, 855 and 745 lines across the mailbox, placement, keeper API, and lifecycle. Fencing, serialization, durable SQL and effect execution coexist. Repeated parsing of serialized rows and scans across the same job merit measurement. | Retain monotonic authority, brief transaction scope, reservation before external work, re-entry after provider effect, and exact issue, confirm and cleanup ordering. [Mailbox store](../../../packages/hub/src/mailbox.ts#L556) · [Placement apply](../../../packages/hub/src/placement.ts#L677) · [Keeper authorization](../../../packages/hub/src/keeper/index.ts#L188) · [Keeper step execution](../../../packages/hub/src/keeper/lifecycle.ts#L428) |
| Push and channel fanout | Push is 1,142 lines and the listener service 857. Push builds maps/sets, serialized immediate items and per-device receipts, then encodes presentation JSON, base64 and encryption buffers. Listener path combines protocol-specific parsing and durable forward bookkeeping. | Profile multiple devices/subscriptions, grouped quiet or resolved pushes and payload fallback. Preserve the existing batch queries, unique receipt, provider order, failure states, and listener acknowledgement. [Push publish](../../../packages/hub/src/push/index.ts#L343) · [Push store](../../../packages/hub/src/push/store.ts) · [Web encoding](../../../packages/hub/src/push/webpush.ts#L282) · [Listener forward](../../../packages/hub/src/channels/listeners.ts#L606) |
| Workers runtime versus Effect and Bun | Cloudflare owns blockConcurrencyWhile, transactionSync, alarm retry, waitUntil, hibernation attachments, output gating, WebSocketPair/auto-response, R2 streaming and cloudflare:sockets. Bun is the tooling and packaging runtime. | Give platform state and I/O explicit ports. Keep synchronous writes and wake semantics, and profile before adding per-frame effects or scheduling. Exercise cold wake, interrupted work, rejections and frame ordering in workerd as well as measuring Bun code. [Alarms](../../../packages/hub/src/alarm.ts#L102) · [Object startup](../../../packages/hub/src/hub.ts#L91) · [Socket bridge](../../../packages/hub/src/channels/workerd-socket.js) · [Release packager](../../../apps/control/release.ts#L20) |

## 6. Source index

Each file links its exported and internal declarations, object methods, route patterns and selected contract literals. The implementation links are the authority for exact schemas, SQL, predicates, and fallback order.


<!-- scope-fingerprint 48815fefead711ba172b1b48ba1f53bd04a2c414e705d7328cac5975c045fadb -->

### `apps/control`

#### [apps/control/.dev.vars.example](../../../apps/control/.dev.vars.example)

Lists local Worker configuration names and example values for development.

**Declarations and members.** [`TOKEN_SIGNING_KEY`](../../../apps/control/.dev.vars.example#L1), [`TICKET_KEY`](../../../apps/control/.dev.vars.example#L2), [`HOOK_URL_KEY`](../../../apps/control/.dev.vars.example#L3), [`ACCOUNT_INVITE_KEY`](../../../apps/control/.dev.vars.example#L4), [`VAPID_PUBLIC_KEY`](../../../apps/control/.dev.vars.example#L5), [`VAPID_PRIVATE_KEY`](../../../apps/control/.dev.vars.example#L6), [`VAPID_SUBJECT`](../../../apps/control/.dev.vars.example#L7), [`KEEPER_KEY`](../../../apps/control/.dev.vars.example#L8).

#### [apps/control/README.md](../../../apps/control/README.md)

Documents deployment, origins, Access, signing rotation, release template, and frame ceiling.

**Declarations and members.** [`Deploy with Wrangler`](../../../apps/control/README.md#L15), [`Deploy to Cloudflare from a release`](../../../apps/control/README.md#L27).

#### [apps/control/package.json](../../../apps/control/package.json)

Declares Worker dependencies and release build script.

**Declarations and members.** [`name`](../../../apps/control/package.json#L2), [`version`](../../../apps/control/package.json#L3), [`private`](../../../apps/control/package.json#L4), [`type`](../../../apps/control/package.json#L5), [`dependencies`](../../../apps/control/package.json#L6), [`scripts`](../../../apps/control/package.json#L13).

#### [apps/control/release.md](../../../apps/control/release.md)

Records deployment template packaging and release configuration inputs.

**Declarations and members.** [`Install or upgrade a Hudson hub`](../../../apps/control/release.md#L1).

#### [apps/control/release.ts](../../../apps/control/release.ts)

Packages the supplied Worker bundle and web assets, validates release configuration, and writes the compatibility and migration manifest.

**Exports.** [`packageHubRelease`](../../../apps/control/release.ts#L20) (function).

**Direct dependencies.** [`node:fs/promises`](../../../apps/control/release.ts#L1), [`node:path`](../../../apps/control/release.ts#L2), [`node:util`](../../../apps/control/release.ts#L3), [`bun`](../../../apps/control/release.ts#L4), [`../../docs/privacy/release-config.ts`](../../../apps/control/release.ts#L6).

**Declarations and members.** [`BuildHubRelease`](../../../apps/control/release.ts#L8) (interface), [`workerConfig`](../../../apps/control/release.ts#L17), [`semver`](../../../apps/control/release.ts#L18).

**Paths.** [`/index.html`](../../../apps/control/release.ts#L51).

**Contract literals.** [`type=string`](../../../apps/control/release.ts#L74).

**Errors.** [`Expected a Hudson version and minimum client semver`](../../../apps/control/release.ts#L23), [`Choose a release directory outside the web build`](../../../apps/control/release.ts#L29), [`Web asset is outside the build`](../../../apps/control/release.ts#L44), [`Web build has no index.html`](../../../apps/control/release.ts#L51), [`Use --worker, --web, --output, --version and --min-client`](../../../apps/control/release.ts#L83).

### `apps/control/src`

#### [apps/control/src/access.ts](../../../apps/control/src/access.ts)

Validates the optional Cloudflare Access assertion with issuer-specific cached JWKS.

**Exports.** [`AccessEnvironment`](../../../apps/control/src/access.ts#L11) (interface), [`accessGate`](../../../apps/control/src/access.ts#L19) (function).

**Direct dependencies.** [`jose`](../../../apps/control/src/access.ts#L1), [`@hudson/shared/clock`](../../../apps/control/src/access.ts#L9).

**Declarations and members.** [`certificates`](../../../apps/control/src/access.ts#L17), [`accessGate.[customFetch]`](../../../apps/control/src/access.ts#L48).

**Paths.** [`/cdn-cgi/access/certs`](../../../apps/control/src/access.ts#L46).

**Contract literals.** [`error=access_unconfigured`](../../../apps/control/src/access.ts#L28), [`error=access_required`](../../../apps/control/src/access.ts#L64).

**Errors.** [`Invalid Access team origin`](../../../apps/control/src/access.ts#L40), [`Invalid Access JWT header`](../../../apps/control/src/access.ts#L43).

#### [apps/control/src/account-channel.ts](../../../apps/control/src/account-channel.ts)

Checks account channel authorization before forwarding authenticated gateway commands and sanitizing replies.

**Exports.** [`ChannelNamespace`](../../../apps/control/src/account-channel.ts#L8) (interface), [`accountChannel`](../../../apps/control/src/account-channel.ts#L48) (function).

**Direct dependencies.** [`@hudson/shared/clock`](../../../apps/control/src/account-channel.ts#L1), [`@hudson/hub/channel-control`](../../../apps/control/src/account-channel.ts#L2), [`@hudson/protocol/ids`](../../../apps/control/src/account-channel.ts#L3), [`@hudson/protocol/ssp`](../../../apps/control/src/account-channel.ts#L4), [`./authorization.ts`](../../../apps/control/src/account-channel.ts#L5), [`./worker.ts`](../../../apps/control/src/account-channel.ts#L6).

**Declarations and members.** [`fail`](../../../apps/control/src/account-channel.ts#L13) (function), [`managementStatus`](../../../apps/control/src/account-channel.ts#L20), [`gatewayRejection`](../../../apps/control/src/account-channel.ts#L28) (function), [`accountChannel.dispatch`](../../../apps/control/src/account-channel.ts#L58), [`accountChannel.dispatch.fetch`](../../../apps/control/src/account-channel.ts#L91).

**Headers.** [`x-hudson-channel-proof`](../../../apps/control/src/account-channel.ts#L93), [`x-hudson-channel-jurisdiction`](../../../apps/control/src/account-channel.ts#L94).

**Contract literals.** [`method=POST`](../../../apps/control/src/account-channel.ts#L97), [`message=The channel request could not be authenticated`](../../../apps/control/src/account-channel.ts#L141).

**Response and close literals.** [`not_authorised 403 Channel authority rejected the request`](../../../apps/control/src/account-channel.ts#L44), [`unavailable 503 Channel gateway is unavailable`](../../../apps/control/src/account-channel.ts#L45), [`not_authorised 403 Channel management requires an enrolled device`](../../../apps/control/src/account-channel.ts#L60), [`not_authorised 403 Account jurisdiction does not match`](../../../apps/control/src/account-channel.ts#L63), [`unavailable 503 Channel gateway is unavailable`](../../../apps/control/src/account-channel.ts#L66), [`invalid 400 Invalid channel request`](../../../apps/control/src/account-channel.ts#L70), [`unsupported 400 Unknown channel method`](../../../apps/control/src/account-channel.ts#L78), [`invalid 400 Invalid channel parameters or request ID`](../../../apps/control/src/account-channel.ts#L86), [`unavailable 502 Invalid gateway response`](../../../apps/control/src/account-channel.ts#L117).

#### [apps/control/src/apps-origin.ts](../../../apps/control/src/apps-origin.ts)

Checks HTTPS, origin shape, and distinct registrable client and app sites.

**Exports.** [`isolatedAppsOrigin`](../../../apps/control/src/apps-origin.ts#L3) (function).

**Direct dependencies.** [`tldts`](../../../apps/control/src/apps-origin.ts#L1).

#### [apps/control/src/apps-sandbox.ts](../../../apps/control/src/apps-sandbox.ts)

Dispatches the isolated apps and HTML frame endpoints.

**Exports.** [`default`](../../../apps/control/src/apps-sandbox.ts#L5).

**Direct dependencies.** [`@hudson/shared/html-frame`](../../../apps/control/src/apps-sandbox.ts#L1), [`@hudson/shared/sandbox-frame`](../../../apps/control/src/apps-sandbox.ts#L2), [`./apps-origin.ts`](../../../apps/control/src/apps-sandbox.ts#L3).

**Declarations and members.** [`default.fetch`](../../../apps/control/src/apps-sandbox.ts#L6).

**Paths.** [`/html-frame.html`](../../../apps/control/src/apps-sandbox.ts#L14).

#### [apps/control/src/authorization.ts](../../../apps/control/src/authorization.ts)

Routes token, DPoP resource, and recovery admission and issues access JWTs.

**Exports.** [`authorizeRequest`](../../../apps/control/src/authorization.ts#L26) (function), [`authorizeRecovery`](../../../apps/control/src/authorization.ts#L154) (function).

**Direct dependencies.** [`@hudson/protocol/ids`](../../../apps/control/src/authorization.ts#L1), [`@hudson/protocol/trust`](../../../apps/control/src/authorization.ts#L2), [`@hudson/shared/clock`](../../../apps/control/src/authorization.ts#L12), [`./cmd.ts`](../../../apps/control/src/authorization.ts#L13), [`./deployment-keys.ts`](../../../apps/control/src/authorization.ts#L14), [`./register.ts`](../../../apps/control/src/authorization.ts#L15).

**Declarations and members.** [`AuthEnvironment`](../../../apps/control/src/authorization.ts#L17) (interface), [`deny`](../../../apps/control/src/authorization.ts#L20) (function).

**Paths.** [`/v1/cmd`](../../../apps/control/src/authorization.ts#L122).

**Proof and durability boundaries.** [`verifyAccessToken · authorizeRequest`](../../../apps/control/src/authorization.ts#L80), [`verifyDpopProof · authorizeRequest`](../../../apps/control/src/authorization.ts#L101), [`verifyDpopProof · authorizeRecovery`](../../../apps/control/src/authorization.ts#L167).

**Headers.** [`x-hudson-token-kind`](../../../apps/control/src/authorization.ts#L92), [`x-hudson-token-epoch`](../../../apps/control/src/authorization.ts#L93), [`x-hudson-token-resume`](../../../apps/control/src/authorization.ts#L95), [`x-hudson-scope`](../../../apps/control/src/authorization.ts#L96), [`x-hudson-account`](../../../apps/control/src/authorization.ts#L103), [`x-hudson-principal`](../../../apps/control/src/authorization.ts#L104), [`x-hudson-proof`](../../../apps/control/src/authorization.ts#L105), [`x-hudson-account-jurisdiction`](../../../apps/control/src/authorization.ts#L112), [`x-hudson-account`](../../../apps/control/src/authorization.ts#L172), [`x-hudson-proof`](../../../apps/control/src/authorization.ts#L173), [`x-hudson-recovery`](../../../apps/control/src/authorization.ts#L174).

#### [apps/control/src/blob-relay.ts](../../../apps/control/src/blob-relay.ts)

Runs R2 upload, retrieval, multipart and deletion after the account grant, then returns receipts.

**Exports.** [`BlobRelayEnvironment`](../../../apps/control/src/blob-relay.ts#L20) (type), [`relayBlob`](../../../apps/control/src/blob-relay.ts#L137) (function).

**Direct dependencies.** [`@hudson/shared/clock`](../../../apps/control/src/blob-relay.ts#L1), [`@hudson/protocol/trust`](../../../apps/control/src/blob-relay.ts#L2), [`./authorization.ts`](../../../apps/control/src/blob-relay.ts#L12).

**Declarations and members.** [`FixedLengthStream`](../../../apps/control/src/blob-relay.ts#L14), [`BlobBucket`](../../../apps/control/src/blob-relay.ts#L16) (type), [`deny`](../../../apps/control/src/blob-relay.ts#L21) (function), [`rangeFor`](../../../apps/control/src/blob-relay.ts#L24) (function), [`matches`](../../../apps/control/src/blob-relay.ts#L33) (function), [`readBlob`](../../../apps/control/src/blob-relay.ts#L39) (function), [`SendReceipt`](../../../apps/control/src/blob-relay.ts#L60) (type), [`uploadBlob`](../../../apps/control/src/blob-relay.ts#L61) (function), [`discardMultipart`](../../../apps/control/src/blob-relay.ts#L115) (function), [`deleteBlob`](../../../apps/control/src/blob-relay.ts#L125) (function), [`relayBlob.forward`](../../../apps/control/src/blob-relay.ts#L153).

**Route expressions.** [`/^\/v1\/blobs\/([^/]+)(?:\/parts\/(0\|[1-9]\d*))?$/u`](../../../apps/control/src/blob-relay.ts#L145).

**Headers.** [`x-hudson-account`](../../../apps/control/src/blob-relay.ts#L182), [`x-hudson-`](../../../apps/control/src/blob-relay.ts#L189).

**Contract literals.** [`action=upload`](../../../apps/control/src/blob-relay.ts#L74), [`action=part`](../../../apps/control/src/blob-relay.ts#L97), [`action=complete`](../../../apps/control/src/blob-relay.ts#L110), [`action=deleted`](../../../apps/control/src/blob-relay.ts#L135), [`action=put`](../../../apps/control/src/blob-relay.ts#L173), [`method=POST`](../../../apps/control/src/blob-relay.ts#L193), [`action=retired`](../../../apps/control/src/blob-relay.ts#L218), [`action=release`](../../../apps/control/src/blob-relay.ts#L229).

#### [apps/control/src/channel-file-upload.ts](../../../apps/control/src/channel-file-upload.ts)

Authorizes a host channel file PUT before passing its original stream to ChannelGateway.

**Exports.** [`uploadChannelFile`](../../../apps/control/src/channel-file-upload.ts#L6) (function).

**Direct dependencies.** [`@hudson/hub/channel-location`](../../../apps/control/src/channel-file-upload.ts#L1), [`@hudson/shared/clock`](../../../apps/control/src/channel-file-upload.ts#L2), [`./account-channel.ts`](../../../apps/control/src/channel-file-upload.ts#L3), [`./authorization.ts`](../../../apps/control/src/channel-file-upload.ts#L4).

**Declarations and members.** [`uploadChannelFile.forward`](../../../apps/control/src/channel-file-upload.ts#L18).

**Headers.** [`x-hudson-account-jurisdiction`](../../../apps/control/src/channel-file-upload.ts#L26), [`x-hudson-account`](../../../apps/control/src/channel-file-upload.ts#L33).

**Contract literals.** [`method=PUT`](../../../apps/control/src/channel-file-upload.ts#L22).

#### [apps/control/src/channel-gateway.ts](../../../apps/control/src/channel-gateway.ts)

Exports the deployed Gateway factory result and injects edge bindings.

**Exports.** [`ChannelGateway`](../../../apps/control/src/channel-gateway.ts#L8).

**Direct dependencies.** [`@hudson/hub/channels`](../../../apps/control/src/channel-gateway.ts#L1), [`@hudson/shared/clock`](../../../apps/control/src/channel-gateway.ts#L6).

#### [apps/control/src/channel-media-ticket.ts](../../../apps/control/src/channel-media-ticket.ts)

Checks signed channel media query and returns account-scoped R2 binary with private headers.

**Exports.** [`signedChannelMedia`](../../../apps/control/src/channel-media-ticket.ts#L5) (function).

**Direct dependencies.** [`@hudson/hub/channel-location`](../../../apps/control/src/channel-media-ticket.ts#L1), [`@hudson/protocol/ids`](../../../apps/control/src/channel-media-ticket.ts#L2), [`@hudson/shared/clock`](../../../apps/control/src/channel-media-ticket.ts#L3).

#### [apps/control/src/cmd.ts](../../../apps/control/src/cmd.ts)

Polls the account object's command receipt for an accepted HTTP mailbox put.

**Exports.** [`pollCommandReceipt`](../../../apps/control/src/cmd.ts#L4) (function).

**Direct dependencies.** [`@hudson/protocol/ids`](../../../apps/control/src/cmd.ts#L1), [`@hudson/shared/clock`](../../../apps/control/src/cmd.ts#L2).

**Headers.** [`x-hudson-account`](../../../apps/control/src/cmd.ts#L21), [`x-hudson-principal`](../../../apps/control/src/cmd.ts#L22), [`x-hudson-kid`](../../../apps/control/src/cmd.ts#L23).

**Contract literals.** [`error=invalid_receipt`](../../../apps/control/src/cmd.ts#L13).

#### [apps/control/src/connector-callback.ts](../../../apps/control/src/connector-callback.ts)

Parses OAuth address and state, seals raw query to the current host, and returns the generic HTML completion.

**Exports.** [`handleConnectorCallback`](../../../apps/control/src/connector-callback.ts#L47) (function).

**Direct dependencies.** [`@hudson/protocol/hub`](../../../apps/control/src/connector-callback.ts#L1), [`@hudson/protocol/ids`](../../../apps/control/src/connector-callback.ts#L7), [`@hudson/protocol/trust`](../../../apps/control/src/connector-callback.ts#L8), [`./register.ts`](../../../apps/control/src/connector-callback.ts#L9).

**Declarations and members.** [`page`](../../../apps/control/src/connector-callback.ts#L11), [`finish`](../../../apps/control/src/connector-callback.ts#L14) (function), [`addressOf`](../../../apps/control/src/connector-callback.ts#L28) (function).

**Paths.** [`/recipient`](../../../apps/control/src/connector-callback.ts#L75).

**Route expressions.** [`/^\/oauth\/([^/]+)\/([^/]+)\/([^/]+)$/u`](../../../apps/control/src/connector-callback.ts#L34).

**Proof and durability boundaries.** [`sealConnectorCallback · handleConnectorCallback`](../../../apps/control/src/connector-callback.ts#L99).

**Headers.** [`x-hudson-account`](../../../apps/control/src/connector-callback.ts#L69).

**Contract literals.** [`method=POST`](../../../apps/control/src/connector-callback.ts#L68), [`name=ECDH`](../../../apps/control/src/connector-callback.ts#L95).

#### [apps/control/src/connector-client.ts](../../../apps/control/src/connector-client.ts)

Serves fixed and addressed HTTPS OAuth client metadata documents with distinct cache policies.

**Exports.** [`getConnectorClientMetadata`](../../../apps/control/src/connector-client.ts#L6) (function).

**Direct dependencies.** [`@hudson/protocol/hub`](../../../apps/control/src/connector-client.ts#L1).

#### [apps/control/src/deployment-keys.ts](../../../apps/control/src/deployment-keys.ts)

Normalizes public deployment JWKs, issues signing key references and imports the keeper key.

**Exports.** [`publicDeploymentKey`](../../../apps/control/src/deployment-keys.ts#L19) (function), [`TokenSigningKeys`](../../../apps/control/src/deployment-keys.ts#L36) (class), [`keeperDeploymentKeys`](../../../apps/control/src/deployment-keys.ts#L94) (function).

**Direct dependencies.** [`@hudson/protocol/trust`](../../../apps/control/src/deployment-keys.ts#L1).

**Declarations and members.** [`record`](../../../apps/control/src/deployment-keys.ts#L3) (function), [`coordinates`](../../../apps/control/src/deployment-keys.ts#L7) (function), [`TokenSigningKeys.#active`](../../../apps/control/src/deployment-keys.ts#L37), [`TokenSigningKeys.#previous`](../../../apps/control/src/deployment-keys.ts#L38), [`TokenSigningKeys.constructor`](../../../apps/control/src/deployment-keys.ts#L39), [`TokenSigningKeys.signingKey`](../../../apps/control/src/deployment-keys.ts#L50), [`TokenSigningKeys.publicKeys`](../../../apps/control/src/deployment-keys.ts#L66), [`TokenSigningKeys.verificationKey`](../../../apps/control/src/deployment-keys.ts#L85).

**Contract literals.** [`name=ECDSA`](../../../apps/control/src/deployment-keys.ts#L60), [`name=ECDSA`](../../../apps/control/src/deployment-keys.ts#L89), [`name=ECDH`](../../../apps/control/src/deployment-keys.ts#L98).

**Errors.** [`Invalid configured P-256 key`](../../../apps/control/src/deployment-keys.ts#L15), [`Invalid previous signing keys`](../../../apps/control/src/deployment-keys.ts#L42), [`Missing active signing key`](../../../apps/control/src/deployment-keys.ts#L54), [`Invalid retired public signing key`](../../../apps/control/src/deployment-keys.ts#L76), [`Duplicate signing key`](../../../apps/control/src/deployment-keys.ts#L80), [`Missing keeper private key`](../../../apps/control/src/deployment-keys.ts#L97).

#### [apps/control/src/device-code.ts](../../../apps/control/src/device-code.ts)

Separates proof-bound guest create/poll from enrolled admin requests.

**Exports.** [`handleDeviceCodeEdge`](../../../apps/control/src/device-code.ts#L7) (function).

**Direct dependencies.** [`@hudson/protocol/ids`](../../../apps/control/src/device-code.ts#L1), [`@hudson/protocol/trust`](../../../apps/control/src/device-code.ts#L2), [`@hudson/shared/clock`](../../../apps/control/src/device-code.ts#L3), [`./authorization.ts`](../../../apps/control/src/device-code.ts#L4), [`./register.ts`](../../../apps/control/src/device-code.ts#L5).

**Route expressions.** [`/^\/v1\/accounts\/([^/]+)\/device-codes(?:\/([^/]+))?(?:\/(inspect\|approve\|poll))?$/u`](../../../apps/control/src/device-code.ts#L13).

**Proof and durability boundaries.** [`verifyDpopProof · handleDeviceCodeEdge`](../../../apps/control/src/device-code.ts#L31).

**Headers.** [`x-hudson-account`](../../../apps/control/src/device-code.ts#L38), [`x-hudson-device-code-proof`](../../../apps/control/src/device-code.ts#L39), [`x-hudson-device-code-location`](../../../apps/control/src/device-code.ts#L40).

**Contract literals.** [`error=invalid_locator`](../../../apps/control/src/device-code.ts#L18), [`error=invalid_jurisdiction`](../../../apps/control/src/device-code.ts#L27), [`error=rate_limited`](../../../apps/control/src/device-code.ts#L30).

#### [apps/control/src/git-installation.ts](../../../apps/control/src/git-installation.ts)

Adapts the account coding-app installation token request into scoped authorization and hub exchange.

**Exports.** [`gitInstallationEndpoint`](../../../apps/control/src/git-installation.ts#L9) (function).

**Direct dependencies.** [`@hudson/hub/git-installation`](../../../apps/control/src/git-installation.ts#L1), [`@hudson/protocol/ids`](../../../apps/control/src/git-installation.ts#L5), [`@hudson/shared/clock`](../../../apps/control/src/git-installation.ts#L6), [`./authorization.ts`](../../../apps/control/src/git-installation.ts#L7).

**Declarations and members.** [`gitInstallationEndpoint.forward`](../../../apps/control/src/git-installation.ts#L24).

**Contract literals.** [`method=POST`](../../../apps/control/src/git-installation.ts#L26).

#### [apps/control/src/host-payload.ts](../../../apps/control/src/host-payload.ts)

Routes authenticated host retrieval of retained event or channel payloads.

**Exports.** [`retrieveHostPayload`](../../../apps/control/src/host-payload.ts#L6) (function).

**Direct dependencies.** [`./channel-media-ticket.ts`](../../../apps/control/src/host-payload.ts#L1), [`@hudson/hub/hub`](../../../apps/control/src/host-payload.ts#L2), [`@hudson/shared/clock`](../../../apps/control/src/host-payload.ts#L3), [`./authorization.ts`](../../../apps/control/src/host-payload.ts#L4).

**Declarations and members.** [`retrieveHostPayload.forward`](../../../apps/control/src/host-payload.ts#L19).

**Contract literals.** [`method=GET`](../../../apps/control/src/host-payload.ts#L21).

#### [apps/control/src/inbound-email.ts](../../../apps/control/src/inbound-email.ts)

Adapts the Workers email event to the account email routing and ingress handlers.

**Exports.** [`receiveControlEmail`](../../../apps/control/src/inbound-email.ts#L5) (function).

**Direct dependencies.** [`@hudson/hub/event-bindings`](../../../apps/control/src/inbound-email.ts#L1), [`@hudson/hub/ingress`](../../../apps/control/src/inbound-email.ts#L2), [`@hudson/shared/clock`](../../../apps/control/src/inbound-email.ts#L3).

**Declarations and members.** [`receiveControlEmail.resolveAddress`](../../../apps/control/src/inbound-email.ts#L27), [`receiveControlEmail.receive`](../../../apps/control/src/inbound-email.ts#L47).

**Proof and durability boundaries.** [`message.setReject · receiveControlEmail`](../../../apps/control/src/inbound-email.ts#L18).

**Headers.** [`x-hudson-account`](../../../apps/control/src/inbound-email.ts#L32).

**Errors.** [`Email ingress configuration is unavailable`](../../../apps/control/src/inbound-email.ts#L37).

#### [apps/control/src/ingress.ts](../../../apps/control/src/ingress.ts)

Adapts Worker Cache, rate limit, R2 staging and shard/account stubs to hook ingress.

**Exports.** [`ControlIngressEnvironment`](../../../apps/control/src/ingress.ts#L7) (interface), [`controlIngress`](../../../apps/control/src/ingress.ts#L28) (function).

**Re-exports.** [`IngestShard`](../../../apps/control/src/ingress.ts#L6) from `@hudson/hub/event-bindings`.

**Direct dependencies.** [`@hudson/hub/event-bindings`](../../../apps/control/src/ingress.ts#L1), [`@hudson/hub/events`](../../../apps/control/src/ingress.ts#L2), [`@hudson/hub/ingress`](../../../apps/control/src/ingress.ts#L3), [`@hudson/shared/clock`](../../../apps/control/src/ingress.ts#L4).

**Declarations and members.** [`caches`](../../../apps/control/src/ingress.ts#L16), [`HookLimits`](../../../apps/control/src/ingress.ts#L23) (interface), [`controlIngress.lookup`](../../../apps/control/src/ingress.ts#L44), [`controlIngress.hasCapacity`](../../../apps/control/src/ingress.ts#L83), [`controlIngress.stage`](../../../apps/control/src/ingress.ts#L84), [`controlIngress.retireStaged`](../../../apps/control/src/ingress.ts#L93), [`controlIngress.ingest`](../../../apps/control/src/ingress.ts#L96), [`controlIngress.ingest.fetch`](../../../apps/control/src/ingress.ts#L109).

**Paths.** [`/h/`](../../../apps/control/src/ingress.ts#L35).

**Headers.** [`x-hudson-account`](../../../apps/control/src/ingress.ts#L63), [`x-hudson-account`](../../../apps/control/src/ingress.ts#L111).

**Errors.** [`No ingress blob storage`](../../../apps/control/src/ingress.ts#L37).

#### [apps/control/src/keeper-object.ts](../../../apps/control/src/keeper-object.ts)

Binds Fly grant/provision and account notice, deposit, restore and turnover operations to SandboxKeeper.

**Exports.** [`keeperProviders`](../../../apps/control/src/keeper-object.ts#L17), [`SandboxKeeper`](../../../apps/control/src/keeper-object.ts#L18).

**Direct dependencies.** [`@hudson/hub/keeper`](../../../apps/control/src/keeper-object.ts#L1), [`@hudson/hub/keeper/fly`](../../../apps/control/src/keeper-object.ts#L8), [`@hudson/shared/clock`](../../../apps/control/src/keeper-object.ts#L9), [`./deployment-keys.ts`](../../../apps/control/src/keeper-object.ts#L10), [`./register.ts`](../../../apps/control/src/keeper-object.ts#L11).

**Declarations and members.** [`Environment`](../../../apps/control/src/keeper-object.ts#L13) (type), [`adapters`](../../../apps/control/src/keeper-object.ts#L14), [`SandboxKeeper.send`](../../../apps/control/src/keeper-object.ts#L20), [`SandboxKeeper.turnover`](../../../apps/control/src/keeper-object.ts#L35), [`SandboxKeeper.providerDeposit`](../../../apps/control/src/keeper-object.ts#L39), [`SandboxKeeper.keys`](../../../apps/control/src/keeper-object.ts#L59), [`SandboxKeeper.provider`](../../../apps/control/src/keeper-object.ts#L64), [`SandboxKeeper.notify`](../../../apps/control/src/keeper-object.ts#L65), [`SandboxKeeper.lost`](../../../apps/control/src/keeper-object.ts#L66).

**Paths.** [`/deposit/`](../../../apps/control/src/keeper-object.ts#L45).

**Headers.** [`x-hudson-account`](../../../apps/control/src/keeper-object.ts#L26), [`x-hudson-account`](../../../apps/control/src/keeper-object.ts#L46).

**Contract literals.** [`method=POST`](../../../apps/control/src/keeper-object.ts#L24), [`method=GET`](../../../apps/control/src/keeper-object.ts#L46).

**Errors.** [`'Account refused keeper ${action} (${response.status})'`](../../../apps/control/src/keeper-object.ts#L31), [`Account provider registry unavailable`](../../../apps/control/src/keeper-object.ts#L55).

#### [apps/control/src/keeper.ts](../../../apps/control/src/keeper.ts)

Authenticates keeper HTTP routes and binds signed proof, owner or guest authority and jurisdiction.

**Exports.** [`KeeperEnvironment`](../../../apps/control/src/keeper.ts#L10) (interface), [`dispatchKeeper`](../../../apps/control/src/keeper.ts#L31) (function).

**Direct dependencies.** [`@hudson/shared/clock`](../../../apps/control/src/keeper.ts#L1), [`@hudson/protocol/ids`](../../../apps/control/src/keeper.ts#L2), [`@hudson/protocol/keeper`](../../../apps/control/src/keeper.ts#L3), [`@hudson/protocol/trust`](../../../apps/control/src/keeper.ts#L4), [`./authorization.ts`](../../../apps/control/src/keeper.ts#L5).

**Declarations and members.** [`KeeperNamespace`](../../../apps/control/src/keeper.ts#L7) (interface), [`permits`](../../../apps/control/src/keeper.ts#L14) (function), [`dispatchKeeper.dispatch`](../../../apps/control/src/keeper.ts#L48).

**Headers.** [`x-hudson-account`](../../../apps/control/src/keeper.ts#L55), [`x-hudson-principal`](../../../apps/control/src/keeper.ts#L56), [`x-hudson-kind`](../../../apps/control/src/keeper.ts#L57), [`x-hudson-thumbprint`](../../../apps/control/src/keeper.ts#L58), [`x-hudson-keeper-scope`](../../../apps/control/src/keeper.ts#L59), [`x-hudson-proof`](../../../apps/control/src/keeper.ts#L60), [`x-hudson-keeper-reconcile`](../../../apps/control/src/keeper.ts#L66), [`x-hudson-keeper-owner-release`](../../../apps/control/src/keeper.ts#L69), [`x-hudson-epoch`](../../../apps/control/src/keeper.ts#L72), [`x-hudson-keeper-arm-host`](../../../apps/control/src/keeper.ts#L74), [`x-hudson-keeper-arm-key`](../../../apps/control/src/keeper.ts#L75), [`x-hudson-keeper-arm-epoch`](../../../apps/control/src/keeper.ts#L76).

#### [apps/control/src/main.ts](../../../apps/control/src/main.ts)

Contains the module sentinel for the control TypeScript package.
See the source for the complete 1-line file.

#### [apps/control/src/mobile-enrollment.ts](../../../apps/control/src/mobile-enrollment.ts)

Wraps a finite enrollment route set with Capacitor-specific preflight and response headers.

**Exports.** [`mobileEnrollment`](../../../apps/control/src/mobile-enrollment.ts#L22) (function).

**Declarations and members.** [`wrapper`](../../../apps/control/src/mobile-enrollment.ts#L1), [`allowedMethods`](../../../apps/control/src/mobile-enrollment.ts#L3) (function).

**Paths.** [`/v1/version`](../../../apps/control/src/mobile-enrollment.ts#L4), [`/.well-known/jwks.json`](../../../apps/control/src/mobile-enrollment.ts#L4), [`/v1/pairings`](../../../apps/control/src/mobile-enrollment.ts#L5), [`/v1/pairings/`](../../../apps/control/src/mobile-enrollment.ts#L5), [`/v1/token`](../../../apps/control/src/mobile-enrollment.ts#L6), [`/v1/hub/ticket`](../../../apps/control/src/mobile-enrollment.ts#L6), [`/v1/version`](../../../apps/control/src/mobile-enrollment.ts#L44), [`/v1/pairings`](../../../apps/control/src/mobile-enrollment.ts#L45), [`/keepers/`](../../../apps/control/src/mobile-enrollment.ts#L46).

**Route expressions.** [`/^\/v1\/sealed\/provider(?:%3A\|:)[a-z][a-z0-9_-]*$/iu`](../../../apps/control/src/mobile-enrollment.ts#L7), [`/^\/v1\/accounts\/[^/]+\/(.+)$/u`](../../../apps/control/src/mobile-enrollment.ts#L8), [`/^\/v1\/accounts\/acct_[a-z2-7]{26}\/kept\/host_[a-z2-7]{26}$/u`](../../../apps/control/src/mobile-enrollment.ts#L13), [`/^keepers\/[^/]+\/(?:arm\|disarm\|status\|resume\|destroy\|create)$/u`](../../../apps/control/src/mobile-enrollment.ts#L18).

#### [apps/control/src/passkey-discovery.ts](../../../apps/control/src/passkey-discovery.ts)

Issues and verifies the stateless discoverable passkey challenge and routes by account user handle.

**Exports.** [`passkeyDiscovery`](../../../apps/control/src/passkey-discovery.ts#L31) (function).

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../apps/control/src/passkey-discovery.ts#L1), [`@hudson/protocol/crypto`](../../../apps/control/src/passkey-discovery.ts#L2), [`@hudson/protocol/ids`](../../../apps/control/src/passkey-discovery.ts#L3), [`@hudson/protocol/trust`](../../../apps/control/src/passkey-discovery.ts#L4).

**Declarations and members.** [`keyEncoding`](../../../apps/control/src/passkey-discovery.ts#L6), [`expirySeconds`](../../../apps/control/src/passkey-discovery.ts#L7), [`failure`](../../../apps/control/src/passkey-discovery.ts#L9) (function), [`challengeMac`](../../../apps/control/src/passkey-discovery.ts#L16) (function).

**Paths.** [`/options`](../../../apps/control/src/passkey-discovery.ts#L53).

**Proof and durability boundaries.** [`hmacSha256 · challengeMac`](../../../apps/control/src/passkey-discovery.ts#L21), [`constantTimeEqual · passkeyDiscovery`](../../../apps/control/src/passkey-discovery.ts#L77).

**Contract literals.** [`error=passkey_unavailable`](../../../apps/control/src/passkey-discovery.ts#L11).

#### [apps/control/src/register.ts](../../../apps/control/src/register.ts)

Selects the account namespace, strips spoofable internal headers, and admits signed genesis.

**Exports.** [`RegisterEnvironment`](../../../apps/control/src/register.ts#L12) (interface), [`accountNamespace`](../../../apps/control/src/register.ts#L18) (function), [`registrationInvite`](../../../apps/control/src/register.ts#L31) (function), [`forwardedHeaders`](../../../apps/control/src/register.ts#L39) (function), [`registerAccount`](../../../apps/control/src/register.ts#L49) (function).

**Direct dependencies.** [`@hudson/protocol/crypto`](../../../apps/control/src/register.ts#L1), [`@hudson/protocol/ids`](../../../apps/control/src/register.ts#L2), [`@hudson/protocol/trust`](../../../apps/control/src/register.ts#L3).

**Declarations and members.** [`AccountNamespace`](../../../apps/control/src/register.ts#L9) (interface), [`encoder`](../../../apps/control/src/register.ts#L30).

**Proof and durability boundaries.** [`hmacSha256 · registrationInvite`](../../../apps/control/src/register.ts#L33), [`constantTimeEqual · registerAccount`](../../../apps/control/src/register.ts#L65), [`verifyMembershipEntrySignature · registerAccount`](../../../apps/control/src/register.ts#L92).

**Headers.** [`x-hudson-`](../../../apps/control/src/register.ts#L42), [`x-hudson-account`](../../../apps/control/src/register.ts#L106), [`x-hudson-register`](../../../apps/control/src/register.ts#L107).

**Contract literals.** [`error=rate_limited`](../../../apps/control/src/register.ts#L59), [`error=invite_required`](../../../apps/control/src/register.ts#L72), [`error=registration_closed`](../../../apps/control/src/register.ts#L74), [`error=invalid`](../../../apps/control/src/register.ts#L83), [`error=invalid_genesis`](../../../apps/control/src/register.ts#L98), [`error=invalid_jurisdiction`](../../../apps/control/src/register.ts#L115), [`method=POST`](../../../apps/control/src/register.ts#L118).

#### [apps/control/src/socket-upgrade.ts](../../../apps/control/src/socket-upgrade.ts)

Issues socket tickets and forwards verified upgrade requests with trusted claims and boot marker.

**Exports.** [`issueSocketTicketResponse`](../../../apps/control/src/socket-upgrade.ts#L46) (function), [`upgradeHubSocket`](../../../apps/control/src/socket-upgrade.ts#L91) (function), [`HubSocketRouteEnvironment`](../../../apps/control/src/socket-upgrade.ts#L138) (interface), [`routeHubSocketEndpoint`](../../../apps/control/src/socket-upgrade.ts#L143) (function).

**Direct dependencies.** [`@hudson/protocol/trust`](../../../apps/control/src/socket-upgrade.ts#L1), [`@hudson/protocol/version`](../../../apps/control/src/socket-upgrade.ts#L11), [`@hudson/shared/clock`](../../../apps/control/src/socket-upgrade.ts#L12), [`./deployment-keys.ts`](../../../apps/control/src/socket-upgrade.ts#L13), [`./register.ts`](../../../apps/control/src/socket-upgrade.ts#L14).

**Declarations and members.** [`TicketOptions`](../../../apps/control/src/socket-upgrade.ts#L16) (interface), [`UpgradeOptions`](../../../apps/control/src/socket-upgrade.ts#L27) (interface), [`reject`](../../../apps/control/src/socket-upgrade.ts#L39) (function), [`routeHubSocketEndpoint.forward`](../../../apps/control/src/socket-upgrade.ts#L158), [`routeHubSocketEndpoint.accessKey`](../../../apps/control/src/socket-upgrade.ts#L178), [`routeHubSocketEndpoint.admit`](../../../apps/control/src/socket-upgrade.ts#L179).

**Paths.** [`/v1/hub`](../../../apps/control/src/socket-upgrade.ts#L151).

**Proof and durability boundaries.** [`verifyAccessToken · issueSocketTicketResponse`](../../../apps/control/src/socket-upgrade.ts#L56), [`verifyDpopProof · issueSocketTicketResponse`](../../../apps/control/src/socket-upgrade.ts#L64), [`verifyHubTicket · upgradeHubSocket`](../../../apps/control/src/socket-upgrade.ts#L113).

**Headers.** [`Sec-WebSocket-Protocol`](../../../apps/control/src/socket-upgrade.ts#L100), [`x-hudson-boot-claim`](../../../apps/control/src/socket-upgrade.ts#L124), [`x-hudson-account`](../../../apps/control/src/socket-upgrade.ts#L126), [`x-hudson-socket-ticket`](../../../apps/control/src/socket-upgrade.ts#L127), [`x-hudson-account-jurisdiction`](../../../apps/control/src/socket-upgrade.ts#L166), [`x-hudson-account`](../../../apps/control/src/socket-upgrade.ts#L184), [`x-hudson-principal`](../../../apps/control/src/socket-upgrade.ts#L185), [`x-hudson-proof`](../../../apps/control/src/socket-upgrade.ts#L186), [`x-hudson-token-kind`](../../../apps/control/src/socket-upgrade.ts#L187), [`x-hudson-account-jurisdiction`](../../../apps/control/src/socket-upgrade.ts#L188), [`x-hudson-token-epoch`](../../../apps/control/src/socket-upgrade.ts#L189), [`x-hudson-token-resume`](../../../apps/control/src/socket-upgrade.ts#L191).

**Contract literals.** [`method=GET`](../../../apps/control/src/socket-upgrade.ts#L132), [`error=invalid_jurisdiction`](../../../apps/control/src/socket-upgrade.ts#L163), [`error=invalid_jurisdiction`](../../../apps/control/src/socket-upgrade.ts#L182), [`method=POST`](../../../apps/control/src/socket-upgrade.ts#L194).

**Response and close literals.** [`invalid_token 401`](../../../apps/control/src/socket-upgrade.ts#L54), [`401`](../../../apps/control/src/socket-upgrade.ts#L69), [`invalid_role 400`](../../../apps/control/src/socket-upgrade.ts#L74), [`forbidden 403`](../../../apps/control/src/socket-upgrade.ts#L76), [`upgrade_required 400`](../../../apps/control/src/socket-upgrade.ts#L99), [`invalid_ticket 401`](../../../apps/control/src/socket-upgrade.ts#L112), [`invalid_boot 400`](../../../apps/control/src/socket-upgrade.ts#L123).

#### [apps/control/src/worker.ts](../../../apps/control/src/worker.ts)

Owns outer route precedence, origin checks, public discovery, HTML fallback, email and error dispatch.

**Exports.** [`ControlEnvironment`](../../../apps/control/src/worker.ts#L55) (interface), [`createControlWorker`](../../../apps/control/src/worker.ts#L571) (function), [`default`](../../../apps/control/src/worker.ts#L605).

**Re-exports.** [`SandboxKeeper`](../../../apps/control/src/worker.ts#L50) from `./keeper-object.ts`, [`Sentinel`](../../../apps/control/src/worker.ts#L51) from `@hudson/hub/events`, [`AccountHub`](../../../apps/control/src/worker.ts#L52) from `@hudson/hub/hub`, [`ChannelGateway`](../../../apps/control/src/worker.ts#L53) from `./channel-gateway.ts`, [`IngestShard`](../../../apps/control/src/worker.ts#L54) from `./ingress.ts`.

**Direct dependencies.** [`@hudson/protocol/keeper`](../../../apps/control/src/worker.ts#L1), [`@hudson/protocol/hub`](../../../apps/control/src/worker.ts#L2), [`./inbound-email.ts`](../../../apps/control/src/worker.ts#L3), [`@hudson/hub/commerce`](../../../apps/control/src/worker.ts#L4), [`./host-payload.ts`](../../../apps/control/src/worker.ts#L5), [`@hudson/protocol/noise`](../../../apps/control/src/worker.ts#L6), [`./passkey-discovery.ts`](../../../apps/control/src/worker.ts#L7), [`./mobile-enrollment.ts`](../../../apps/control/src/worker.ts#L8), [`@hudson/hub/git-installation`](../../../apps/control/src/worker.ts#L9), [`./git-installation.ts`](../../../apps/control/src/worker.ts#L10), [`./access.ts`](../../../apps/control/src/worker.ts#L12), [`./apps-origin.ts`](../../../apps/control/src/worker.ts#L13), [`@hudson/hub/hub`](../../../apps/control/src/worker.ts#L14), [`./keeper.ts`](../../../apps/control/src/worker.ts#L21), [`./keeper-object.ts`](../../../apps/control/src/worker.ts#L22), [`./channel-file-upload.ts`](../../../apps/control/src/worker.ts#L23), [`./device-code.ts`](../../../apps/control/src/worker.ts#L24), [`@hudson/protocol/discovery`](../../../apps/control/src/worker.ts#L25), [`@hudson/protocol/ids`](../../../apps/control/src/worker.ts#L26), [`@hudson/protocol/version`](../../../apps/control/src/worker.ts#L27), [`@hudson/shared/clock`](../../../apps/control/src/worker.ts#L28), [`@hudson/hub/ingress`](../../../apps/control/src/worker.ts#L29), [`./account-channel.ts`](../../../apps/control/src/worker.ts#L34), [`./authorization.ts`](../../../apps/control/src/worker.ts#L35), [`./blob-relay.ts`](../../../apps/control/src/worker.ts#L36), [`./connector-client.ts`](../../../apps/control/src/worker.ts#L38), [`./connector-callback.ts`](../../../apps/control/src/worker.ts#L39), [`./deployment-keys.ts`](../../../apps/control/src/worker.ts#L40), [`./ingress.ts`](../../../apps/control/src/worker.ts#L41), [`./register.ts`](../../../apps/control/src/worker.ts#L42), [`./socket-upgrade.ts`](../../../apps/control/src/worker.ts#L48), [`@hudson/protocol/events`](../../../apps/control/src/worker.ts#L122).

**Declarations and members.** [`webBuild`](../../../apps/control/src/worker.ts#L78) (function), [`methodNotAllowed`](../../../apps/control/src/worker.ts#L86) (function), [`versionResponse`](../../../apps/control/src/worker.ts#L89) (function), [`dispatchControl`](../../../apps/control/src/worker.ts#L123) (function), [`dispatchControl.scope`](../../../apps/control/src/worker.ts#L278), [`createControlWorker.email`](../../../apps/control/src/worker.ts#L573), [`createControlWorker.fetch`](../../../apps/control/src/worker.ts#L576).

**Paths.** [`/index.html`](../../../apps/control/src/worker.ts#L81), [`/v1/`](../../../apps/control/src/worker.ts#L134), [`/v1/setup/coding-app`](../../../apps/control/src/worker.ts#L158), [`/ch/`](../../../apps/control/src/worker.ts#L163), [`/setup/github/`](../../../apps/control/src/worker.ts#L166), [`/oauth/`](../../../apps/control/src/worker.ts#L185), [`/h/`](../../../apps/control/src/worker.ts#L188), [`/v1/cmd`](../../../apps/control/src/worker.ts#L195), [`/v1/token`](../../../apps/control/src/worker.ts#L201), [`/v1/webauthn/options`](../../../apps/control/src/worker.ts#L219), [`/v1/webauthn/verify`](../../../apps/control/src/worker.ts#L220), [`/v1/webauthn/exchange`](../../../apps/control/src/worker.ts#L221), [`/v1/hub`](../../../apps/control/src/worker.ts#L270), [`/v1/hub/ticket`](../../../apps/control/src/worker.ts#L270), [`/v1/pairings`](../../../apps/control/src/worker.ts#L272), [`/v1/pairings/`](../../../apps/control/src/worker.ts#L272), [`/join`](../../../apps/control/src/worker.ts#L304), [`/v1/accounts`](../../../apps/control/src/worker.ts#L533), [`/v1/version`](../../../apps/control/src/worker.ts#L534), [`/v1/push/key`](../../../apps/control/src/worker.ts#L536), [`/.well-known/jwks.json`](../../../apps/control/src/worker.ts#L546), [`/v1/sessions/`](../../../apps/control/src/worker.ts#L563), [`/v1/blobs/`](../../../apps/control/src/worker.ts#L568).

**Route expressions.** [`/^\/v1\/accounts\/([^/]+)\/git\/token$/u`](../../../apps/control/src/worker.ts#L160), [`/^\/v1\/accounts\/([^/]+)\/setup\/github$/u`](../../../apps/control/src/worker.ts#L171), [`/^\/v1\/accounts\/[^/]+\/keepers\//u`](../../../apps/control/src/worker.ts#L186), [`/^\/v1\/pairings\/[^/]+\/(commit\|join\|result\|issuer)$/u`](../../../apps/control/src/worker.ts#L274), [`/^\/v1\/accounts\/([^/]+)\/channel$/u`](../../../apps/control/src/worker.ts#L317), [`/^\/v1\/principals\/[^/]+\/retire$/u`](../../../apps/control/src/worker.ts#L324), [`/^\/v1\/accounts\/([^/]+)(?:\/(export\|import))?$/u`](../../../apps/control/src/worker.ts#L330), [`/^\/v1\/accounts\/([^/]+)\/kept\/([^/]+)$/u`](../../../apps/control/src/worker.ts#L342), [`/^\/v1\/accounts\/([^/]+)\/attach\/placement$/u`](../../../apps/control/src/worker.ts#L370), [`/^\/v1\/accounts\/([^/]+)\/threads\/([^/]+)\/retire$/u`](../../../apps/control/src/worker.ts#L401), [`/^\/v1\/accounts\/(acct_[a-z2-7]{26})\/push\/preferences$/u`](../../../apps/control/src/worker.ts#L413), [`/^\/v1\/accounts\/([^/]+)\/usage$/u`](../../../apps/control/src/worker.ts#L421), [`/^\/v1\/accounts\/([^/]+)\/passkeys\/register\/(options\|verify)$/u`](../../../apps/control/src/worker.ts#L422), [`/^\/v1\/accounts\/([^/]+)\/admissions\/([^/]+)$/u`](../../../apps/control/src/worker.ts#L436), [`/^\/v1\/accounts\/([^/]+)\/hosts\/([^/]+)\/audit-checkpoints$/u`](../../../apps/control/src/worker.ts#L458), [`/^\/v1\/accounts\/([^/]+)\/hosts\/([^/]+)\/(placements\|departure)$/u`](../../../apps/control/src/worker.ts#L470), [`/^\/v1\/accounts\/([^/]+)\/chief$/u`](../../../apps/control/src/worker.ts#L484), [`/^\/v1\/accounts\/([^/]+)\/attestations$/u`](../../../apps/control/src/worker.ts#L492), [`/^\/v1\/accounts\/([^/]+)\/keys\/[^/]+\/[^/]+$/u`](../../../apps/control/src/worker.ts#L500), [`/^\/v1\/accounts\/([^/]+)\/log$/u`](../../../apps/control/src/worker.ts#L516), [`/^\/v1\/accounts\/[^/]+\/device-codes(?:\/\|$)/u`](../../../apps/control/src/worker.ts#L531), [`/^\/v1\/(sessions\|sealed)\/[^/]+$/u`](../../../apps/control/src/worker.ts#L561).

**Headers.** [`x-hudson-account`](../../../apps/control/src/worker.ts#L239), [`x-hudson-passkey-discovery-expiry`](../../../apps/control/src/worker.ts#L240), [`x-hudson-pairing-guest`](../../../apps/control/src/worker.ts#L299), [`x-hudson-pairing-network`](../../../apps/control/src/worker.ts#L313).

**Contract literals.** [`error=invalid_apps_origin`](../../../apps/control/src/worker.ts#L95), [`error=invalid_keeper_release`](../../../apps/control/src/worker.ts#L101), [`error=invalid_release_descriptor`](../../../apps/control/src/worker.ts#L117), [`error=rate_limited`](../../../apps/control/src/worker.ts#L228), [`error=invalid_jurisdiction`](../../../apps/control/src/worker.ts#L237), [`method=POST`](../../../apps/control/src/worker.ts#L243), [`error=invalid`](../../../apps/control/src/worker.ts#L256), [`error=invalid_locator`](../../../apps/control/src/worker.ts#L288), [`error=push_key_unavailable`](../../../apps/control/src/worker.ts#L540), [`error=deployment_key_unavailable`](../../../apps/control/src/worker.ts#L558), [`error=not_found`](../../../apps/control/src/worker.ts#L569), [`error=internal_error`](../../../apps/control/src/worker.ts#L596).

**Errors.** [`Signing and keeper keys must be distinct`](../../../apps/control/src/worker.ts#L554).

### `apps/control`

#### [apps/control/tsconfig.json](../../../apps/control/tsconfig.json)

Defines control TypeScript project inputs and generated runtime declarations.

**Declarations and members.** [`extends`](../../../apps/control/tsconfig.json#L2), [`include`](../../../apps/control/tsconfig.json#L3).

#### [apps/control/worker-configuration.d.ts](../../../apps/control/worker-configuration.d.ts)

Pins the generated control Env, Durable Object namespaces, and Workers globals.
Generated Workers runtime types. The anchors identify installation-specific declarations.

**Declarations and members.** [`GlobalProps`](../../../apps/control/worker-configuration.d.ts#L28) (interface), [`GlobalProps.mainModule`](../../../apps/control/worker-configuration.d.ts#L29), [`GlobalProps.durableNamespaces`](../../../apps/control/worker-configuration.d.ts#L30), [`Env`](../../../apps/control/worker-configuration.d.ts#L32) (interface), [`Env`](../../../apps/control/worker-configuration.d.ts#L34) (interface), [`ProcessEnv`](../../../apps/control/worker-configuration.d.ts#L39) (interface), [`Env`](../../../apps/control/worker-configuration.d.ts#L14029) (interface), [`GlobalProps`](../../../apps/control/worker-configuration.d.ts#L14049) (interface).

#### [apps/control/wrangler.apps.jsonc](../../../apps/control/wrangler.apps.jsonc)

Deploys the separate binding-free apps proxy entry point.

**Declarations and members.** [`name`](../../../apps/control/wrangler.apps.jsonc#L2), [`main`](../../../apps/control/wrangler.apps.jsonc#L3), [`compatibility_date`](../../../apps/control/wrangler.apps.jsonc#L4).

#### [apps/control/wrangler.jsonc](../../../apps/control/wrangler.jsonc)

Binds production objects, SQLite migrations, limits, assets, secret names, and runtime flags.

**Declarations and members.** [`name`](../../../apps/control/wrangler.jsonc#L2), [`main`](../../../apps/control/wrangler.jsonc#L3), [`compatibility_date`](../../../apps/control/wrangler.jsonc#L4), [`compatibility_flags`](../../../apps/control/wrangler.jsonc#L5), [`assets`](../../../apps/control/wrangler.jsonc#L6), [`durable_objects`](../../../apps/control/wrangler.jsonc#L22), [`migrations`](../../../apps/control/wrangler.jsonc#L46), [`ratelimits`](../../../apps/control/wrangler.jsonc#L60), [`secrets`](../../../apps/control/wrangler.jsonc#L86), [`vars`](../../../apps/control/wrangler.jsonc#L98), [`observability`](../../../apps/control/wrangler.jsonc#L105).

### `packages/hub`

#### [packages/hub/README.md](../../../packages/hub/README.md)

Routes readers to control-plane identity and events specifications.
See the source for the complete 1-line file.

#### [packages/hub/package.json](../../../packages/hub/package.json)

Declares the hub public module entry points and scenario runner dependencies.

**Declarations and members.** [`name`](../../../packages/hub/package.json#L2), [`version`](../../../packages/hub/package.json#L3), [`private`](../../../packages/hub/package.json#L4), [`type`](../../../packages/hub/package.json#L5), [`exports`](../../../packages/hub/package.json#L6), [`scripts`](../../../packages/hub/package.json#L101), [`devDependencies`](../../../packages/hub/package.json#L104), [`dependencies`](../../../packages/hub/package.json#L108).

### `packages/hub/src`

#### [packages/hub/src/account-archive.ts](../../../packages/hub/src/account-archive.ts)

Exports and imports account archive state and coordinates restartable account erasure and notifications.

**Exports.** [`ArchiveErasure`](../../../packages/hub/src/account-archive.ts#L25) (interface), [`AccountArchive`](../../../packages/hub/src/account-archive.ts#L31) (interface), [`accountErasing`](../../../packages/hub/src/account-archive.ts#L186) (function), [`handleAccountArchiveRequest`](../../../packages/hub/src/account-archive.ts#L287) (function), [`announceAccountErasure`](../../../packages/hub/src/account-archive.ts#L310) (function), [`accountErasureRecipients`](../../../packages/hub/src/account-archive.ts#L340) (function), [`ArchiveBucket`](../../../packages/hub/src/account-archive.ts#L383) (interface), [`eraseAccountObjects`](../../../packages/hub/src/account-archive.ts#L390) (function).

**Direct dependencies.** [`./push/fold-preference.ts`](../../../packages/hub/src/account-archive.ts#L1), [`@hudson/protocol/trust`](../../../packages/hub/src/account-archive.ts#L2), [`@hudson/protocol/canonical`](../../../packages/hub/src/account-archive.ts#L3), [`@hudson/protocol/arbiter`](../../../packages/hub/src/account-archive.ts#L4), [`@hudson/protocol/ids`](../../../packages/hub/src/account-archive.ts#L5), [`@hudson/protocol/hub`](../../../packages/hub/src/account-archive.ts#L6), [`@hudson/shared/sql`](../../../packages/hub/src/account-archive.ts#L19), [`./auth.ts`](../../../packages/hub/src/account-archive.ts#L20), [`./sockets.ts`](../../../packages/hub/src/account-archive.ts#L21).

**Declarations and members.** [`Storage`](../../../packages/hub/src/account-archive.ts#L23) (type), [`reply`](../../../packages/hub/src/account-archive.ts#L42) (function), [`currentAdmin`](../../../packages/hub/src/account-archive.ts#L46) (function), [`exportAccount`](../../../packages/hub/src/account-archive.ts#L55) (function), [`binary`](../../../packages/hub/src/account-archive.ts#L82) (function), [`imports`](../../../packages/hub/src/account-archive.ts#L89) (function), [`importAccount`](../../../packages/hub/src/account-archive.ts#L150) (function), [`deleteAccount`](../../../packages/hub/src/account-archive.ts#L193) (function), [`archiveBlobKey`](../../../packages/hub/src/account-archive.ts#L366) (function).

**Proof and durability boundaries.** [`context.storage.deleteAlarm · deleteAccount`](../../../packages/hub/src/account-archive.ts#L282).

**Headers.** [`x-hudson-scope`](../../../packages/hub/src/account-archive.ts#L297).

**Errors.** [`Invalid stored account blob key`](../../../packages/hub/src/account-archive.ts#L259), [`Missing signed account deletion log`](../../../packages/hub/src/account-archive.ts#L327), [`Invalid stored blob generation`](../../../packages/hub/src/account-archive.ts#L375), [`Account blob prefix mismatch`](../../../packages/hub/src/account-archive.ts#L418).

**Response and close literals.** [`not_authorised 403`](../../../packages/hub/src/account-archive.ts#L58), [`invalid_archive 400`](../../../packages/hub/src/account-archive.ts#L153), [`invalid_placement 400`](../../../packages/hub/src/account-archive.ts#L162), [`not_authorised 403`](../../../packages/hub/src/account-archive.ts#L166), [`archive_log_mismatch 409`](../../../packages/hub/src/account-archive.ts#L175), [`archive_destination_has_data 409`](../../../packages/hub/src/account-archive.ts#L179), [`confirmation_required 400`](../../../packages/hub/src/account-archive.ts#L195), [`not_authorised 403`](../../../packages/hub/src/account-archive.ts#L201), [`deletion_pending 503`](../../../packages/hub/src/account-archive.ts#L275), [`not_authorised 403`](../../../packages/hub/src/account-archive.ts#L299), [`deletion_pending 503`](../../../packages/hub/src/account-archive.ts#L303), [`not_found 404`](../../../packages/hub/src/account-archive.ts#L307).

#### [packages/hub/src/account-audit.ts](../../../packages/hub/src/account-audit.ts)

Installs audit ledger triggers and alarm recovery and writes placement and quota audit records.

**Exports.** [`AccountAudit`](../../../packages/hub/src/account-audit.ts#L47) (class), [`auditPlacement`](../../../packages/hub/src/account-audit.ts#L114) (function), [`auditQuota`](../../../packages/hub/src/account-audit.ts#L144) (function).

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../packages/hub/src/account-audit.ts#L1), [`@hudson/protocol/arbiter`](../../../packages/hub/src/account-audit.ts#L2), [`@hudson/shared/clock`](../../../packages/hub/src/account-audit.ts#L3), [`@hudson/shared/sql`](../../../packages/hub/src/account-audit.ts#L4), [`./alarm.ts`](../../../packages/hub/src/account-audit.ts#L5).

**Declarations and members.** [`day`](../../../packages/hub/src/account-audit.ts#L7), [`retention`](../../../packages/hub/src/account-audit.ts#L8), [`sweep`](../../../packages/hub/src/account-audit.ts#L9), [`logActor`](../../../packages/hub/src/account-audit.ts#L11), [`membershipInsert`](../../../packages/hub/src/account-audit.ts#L15) (function), [`revocationInsert`](../../../packages/hub/src/account-audit.ts#L23) (function), [`logTriggers`](../../../packages/hub/src/account-audit.ts#L31) (function), [`AccountAudit.#alarm`](../../../packages/hub/src/account-audit.ts#L48), [`AccountAudit.#clock`](../../../packages/hub/src/account-audit.ts#L49), [`AccountAudit.constructor`](../../../packages/hub/src/account-audit.ts#L50), [`AccountAudit.migrateSchema`](../../../packages/hub/src/account-audit.ts#L63), [`AccountAudit.recover`](../../../packages/hub/src/account-audit.ts#L97), [`AccountAudit.arm`](../../../packages/hub/src/account-audit.ts#L102), [`AuditQuota`](../../../packages/hub/src/account-audit.ts#L140) (type), [`AccountAudit.constructor.run`](../../../packages/hub/src/account-audit.ts#L55), [`AccountAudit.migrateSchema.apply`](../../../packages/hub/src/account-audit.ts#L69), [`AccountAudit.migrateSchema.apply`](../../../packages/hub/src/account-audit.ts#L82).

**Proof and durability boundaries.** [`this.#alarm.withTransaction · AccountAudit.arm`](../../../packages/hub/src/account-audit.ts#L103).

**Schema changes.** [`CREATE TRIGGER account_audit_`](../../../packages/hub/src/account-audit.ts#L42), [`ALTER TABLE audit`](../../../packages/hub/src/account-audit.ts#L70), [`CREATE UNIQUE INDEX account_audit_cause`](../../../packages/hub/src/account-audit.ts#L72), [`CREATE TRIGGER account_audit_dependent`](../../../packages/hub/src/account-audit.ts#L75).

**Contract literals.** [`kind=transactional`](../../../packages/hub/src/account-audit.ts#L54).

#### [packages/hub/src/account-push.ts](../../../packages/hub/src/account-push.ts)

Assembles push storage, authority, socket presence, and provider dispatch for one account.

**Exports.** [`PushEnvironment`](../../../packages/hub/src/account-push.ts#L10) (interface), [`createAccountPush`](../../../packages/hub/src/account-push.ts#L16) (function).

**Direct dependencies.** [`@hudson/protocol/ids`](../../../packages/hub/src/account-push.ts#L1), [`@hudson/shared/clock`](../../../packages/hub/src/account-push.ts#L2), [`@hudson/shared/sql`](../../../packages/hub/src/account-push.ts#L3), [`./auth.ts`](../../../packages/hub/src/account-push.ts#L4), [`./directory.ts`](../../../packages/hub/src/account-push.ts#L5), [`./push/index.ts`](../../../packages/hub/src/account-push.ts#L6), [`./push/native.ts`](../../../packages/hub/src/account-push.ts#L7), [`./sockets.ts`](../../../packages/hub/src/account-push.ts#L8).

**Declarations and members.** [`createAccountPush.fetch`](../../../packages/hub/src/account-push.ts#L27), [`createAccountPush.authorize`](../../../packages/hub/src/account-push.ts#L32), [`createAccountPush.ownsThread`](../../../packages/hub/src/account-push.ts#L39), [`createAccountPush.badge`](../../../packages/hub/src/account-push.ts#L45), [`createAccountPush.devices`](../../../packages/hub/src/account-push.ts#L46), [`createAccountPush.control`](../../../packages/hub/src/account-push.ts#L75), [`createAccountPush.webPush`](../../../packages/hub/src/account-push.ts#L88).

**Contract literals.** [`kind=device`](../../../packages/hub/src/account-push.ts#L35).

**Errors.** [`VAPID public key does not match installation key`](../../../packages/hub/src/account-push.ts#L101).

#### [packages/hub/src/account-retirement.ts](../../../packages/hub/src/account-retirement.ts)

Retires an active principal and delivers the corresponding retirement notices.

**Exports.** [`AccountRetirement`](../../../packages/hub/src/account-retirement.ts#L7) (interface), [`sendRetirementNotices`](../../../packages/hub/src/account-retirement.ts#L17) (function), [`retireAccountPrincipal`](../../../packages/hub/src/account-retirement.ts#L55) (function).

**Direct dependencies.** [`@hudson/protocol/hub`](../../../packages/hub/src/account-retirement.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/account-retirement.ts#L2), [`@hudson/shared/sql`](../../../packages/hub/src/account-retirement.ts#L3), [`./auth.ts`](../../../packages/hub/src/account-retirement.ts#L4), [`./sockets.ts`](../../../packages/hub/src/account-retirement.ts#L5).

**Declarations and members.** [`delivered`](../../../packages/hub/src/account-retirement.ts#L15).

**Route expressions.** [`/^\/v1\/principals\/([^/]+)\/retire$/u`](../../../packages/hub/src/account-retirement.ts#L63).

**Headers.** [`x-hudson-scope`](../../../packages/hub/src/account-retirement.ts#L67).

**Contract literals.** [`error=not_authorised`](../../../packages/hub/src/account-retirement.ts#L72).

#### [packages/hub/src/account.ts](../../../packages/hub/src/account.ts)

Assembles the account repositories, durable alarms, control/relay, state recovery, and membership fanout.

**Exports.** [`AccountRuntimeEnvironment`](../../../packages/hub/src/account.ts#L66) (interface), [`HubAccount`](../../../packages/hub/src/account.ts#L77) (class).

**Direct dependencies.** [`./keeper/restore.ts`](../../../packages/hub/src/account.ts#L1), [`./host-authority.ts`](../../../packages/hub/src/account.ts#L2), [`./commerce.ts`](../../../packages/hub/src/account.ts#L3), [`./channel-location.ts`](../../../packages/hub/src/account.ts#L4), [`./channel-burst.ts`](../../../packages/hub/src/account.ts#L5), [`./channel-membership.ts`](../../../packages/hub/src/account.ts#L6), [`./account-retirement.ts`](../../../packages/hub/src/account.ts#L7), [`./account-audit.ts`](../../../packages/hub/src/account.ts#L8), [`./first-attach.ts`](../../../packages/hub/src/account.ts#L9), [`./device-code.ts`](../../../packages/hub/src/account.ts#L10), [`./sealed-registry.ts`](../../../packages/hub/src/account.ts#L11), [`@hudson/protocol/hub`](../../../packages/hub/src/account.ts#L12), [`@hudson/protocol/ids`](../../../packages/hub/src/account.ts#L18), [`@hudson/shared/clock`](../../../packages/hub/src/account.ts#L19), [`@hudson/shared/ids`](../../../packages/hub/src/account.ts#L20), [`./admission-notices.ts`](../../../packages/hub/src/account.ts#L21), [`@hudson/shared/sql`](../../../packages/hub/src/account.ts#L22), [`./account-push.ts`](../../../packages/hub/src/account.ts#L23), [`./alarm.ts`](../../../packages/hub/src/account.ts#L24), [`./channel-uplink.ts`](../../../packages/hub/src/account.ts#L25), [`./auth.ts`](../../../packages/hub/src/account.ts#L26), [`./counters.ts`](../../../packages/hub/src/account.ts#L27), [`./listener-uplink.ts`](../../../packages/hub/src/account.ts#L28), [`./directory.ts`](../../../packages/hub/src/account.ts#L29), [`./directory-authority.ts`](../../../packages/hub/src/account.ts#L30), [`./directory-subscriptions.ts`](../../../packages/hub/src/account.ts#L31), [`./event-bindings.ts`](../../../packages/hub/src/account.ts#L32), [`./events/migrations.ts`](../../../packages/hub/src/account.ts#L39), [`./head-attestations.ts`](../../../packages/hub/src/account.ts#L40), [`./keeper-notice.ts`](../../../packages/hub/src/account.ts#L41), [`./key-wraps.ts`](../../../packages/hub/src/account.ts#L42), [`./mail-delivery.ts`](../../../packages/hub/src/account.ts#L43), [`./mailbox.ts`](../../../packages/hub/src/account.ts#L44), [`./membership.ts`](../../../packages/hub/src/account.ts#L45), [`./pairings.ts`](../../../packages/hub/src/account.ts#L46), [`./passkeys.ts`](../../../packages/hub/src/account.ts#L51), [`./placement.ts`](../../../packages/hub/src/account.ts#L52), [`./move-plan-relay.ts`](../../../packages/hub/src/account.ts#L53), [`./channel-move.ts`](../../../packages/hub/src/account.ts#L54), [`./placement-delivery.ts`](../../../packages/hub/src/account.ts#L55), [`./presence.ts`](../../../packages/hub/src/account.ts#L56), [`./push/index.ts`](../../../packages/hub/src/account.ts#L62), [`./push/system.ts`](../../../packages/hub/src/account.ts#L63), [`./sockets.ts`](../../../packages/hub/src/account.ts#L64).

**Declarations and members.** [`HubAccount.channelMembership`](../../../packages/hub/src/account.ts#L78), [`HubAccount.sql`](../../../packages/hub/src/account.ts#L79), [`HubAccount.membership`](../../../packages/hub/src/account.ts#L80), [`HubAccount.auth`](../../../packages/hub/src/account.ts#L81), [`HubAccount.directory`](../../../packages/hub/src/account.ts#L82), [`HubAccount.passkeys`](../../../packages/hub/src/account.ts#L83), [`HubAccount.pairings`](../../../packages/hub/src/account.ts#L84), [`HubAccount.attestations`](../../../packages/hub/src/account.ts#L85), [`HubAccount.keyWraps`](../../../packages/hub/src/account.ts#L86), [`HubAccount.mail`](../../../packages/hub/src/account.ts#L87), [`HubAccount.push`](../../../packages/hub/src/account.ts#L88), [`HubAccount.admissionNotices`](../../../packages/hub/src/account.ts#L89), [`HubAccount.#clock`](../../../packages/hub/src/account.ts#L90), [`HubAccount.sockets`](../../../packages/hub/src/account.ts#L91), [`HubAccount.account`](../../../packages/hub/src/account.ts#L92), [`HubAccount.alarm`](../../../packages/hub/src/account.ts#L93), [`HubAccount.#audit`](../../../packages/hub/src/account.ts#L94), [`HubAccount.placement`](../../../packages/hub/src/account.ts#L95), [`HubAccount.#ids`](../../../packages/hub/src/account.ts#L96), [`HubAccount.#state`](../../../packages/hub/src/account.ts#L97), [`HubAccount.#env`](../../../packages/hub/src/account.ts#L98), [`HubAccount.events`](../../../packages/hub/src/account.ts#L99), [`HubAccount.constructor`](../../../packages/hub/src/account.ts#L101), [`HubAccount.#notifyOverdue`](../../../packages/hub/src/account.ts#L414), [`HubAccount.#placementControl`](../../../packages/hub/src/account.ts#L437), [`HubAccount.migrateSchema`](../../../packages/hub/src/account.ts#L524), [`HubAccount.activate`](../../../packages/hub/src/account.ts#L576), [`HubAccount.dispatchEventAlerts`](../../../packages/hub/src/account.ts#L645), [`HubAccount.#ready`](../../../packages/hub/src/account.ts#L681), [`HubAccount.#subscribers`](../../../packages/hub/src/account.ts#L724), [`HubAccount.#binary`](../../../packages/hub/src/account.ts#L727), [`HubAccount.pairing`](../../../packages/hub/src/account.ts#L826), [`HubAccount.membershipChanged`](../../../packages/hub/src/account.ts#L844), [`HubAccount.constructor.principals`](../../../packages/hub/src/account.ts#L138), [`HubAccount.constructor.fenceRecord`](../../../packages/hub/src/account.ts#L164), [`HubAccount.constructor.stage`](../../../packages/hub/src/account.ts#L179), [`HubAccount.constructor.deliver`](../../../packages/hub/src/account.ts#L183), [`HubAccount.constructor.current`](../../../packages/hub/src/account.ts#L195), [`HubAccount.constructor.readyHost`](../../../packages/hub/src/account.ts#L196), [`HubAccount.constructor.readyHost.send`](../../../packages/hub/src/account.ts#L201), [`HubAccount.constructor.notifyOwner`](../../../packages/hub/src/account.ts#L205), [`HubAccount.constructor.deleteExport`](../../../packages/hub/src/account.ts#L209), [`HubAccount.constructor.fenceDependent`](../../../packages/hub/src/account.ts#L211), [`HubAccount.constructor.listener`](../../../packages/hub/src/account.ts#L224), [`HubAccount.constructor.plan`](../../../packages/hub/src/account.ts#L227), [`HubAccount.constructor.audit`](../../../packages/hub/src/account.ts#L233), [`HubAccount.constructor.disconnected`](../../../packages/hub/src/account.ts#L237), [`HubAccount.constructor.offlineRouteReason`](../../../packages/hub/src/account.ts#L261), [`HubAccount.constructor.resolve`](../../../packages/hub/src/account.ts#L262), [`HubAccount.constructor.bootBound`](../../../packages/hub/src/account.ts#L268), [`HubAccount.constructor.resume`](../../../packages/hub/src/account.ts#L269), [`HubAccount.constructor.control`](../../../packages/hub/src/account.ts#L273), [`HubAccount.constructor.control.fetch`](../../../packages/hub/src/account.ts#L298), [`HubAccount.constructor.control.placedHost`](../../../packages/hub/src/account.ts#L299), [`HubAccount.constructor.connected`](../../../packages/hub/src/account.ts#L379), [`HubAccount.constructor.ready`](../../../packages/hub/src/account.ts#L390), [`HubAccount.constructor.binary`](../../../packages/hub/src/account.ts#L391), [`HubAccount.#placementControl.current`](../../../packages/hub/src/account.ts#L521), [`HubAccount.migrateSchema.apply`](../../../packages/hub/src/account.ts#L546), [`HubAccount.migrateSchema.apply`](../../../packages/hub/src/account.ts#L557), [`HubAccount.migrateSchema.apply`](../../../packages/hub/src/account.ts#L565), [`HubAccount.activate.readyHost`](../../../packages/hub/src/account.ts#L635), [`HubAccount.activate.chiefHost`](../../../packages/hub/src/account.ts#L636), [`HubAccount.activate.chiefEpoch`](../../../packages/hub/src/account.ts#L637), [`HubAccount.#binary.watchers`](../../../packages/hub/src/account.ts#L818), [`HubAccount.pairing.publishToCreator`](../../../packages/hub/src/account.ts#L833).

**Proof and durability boundaries.** [`this.alarm.withTransaction · HubAccount.dispatchEventAlerts`](../../../packages/hub/src/account.ts#L652).

**Schema changes.** [`CREATE TABLE IF NOT EXISTS audit`](../../../packages/hub/src/account.ts#L548), [`CREATE TABLE IF NOT EXISTS event_alerts`](../../../packages/hub/src/account.ts#L551), [`CREATE TABLE host_departures`](../../../packages/hub/src/account.ts#L559), [`CREATE TABLE audit_witnesses`](../../../packages/hub/src/account.ts#L567).

**Contract literals.** [`code=forbidden`](../../../packages/hub/src/account.ts#L320), [`kind=owned`](../../../packages/hub/src/account.ts#L374), [`kind=owned`](../../../packages/hub/src/account.ts#L426), [`code=conflict`](../../../packages/hub/src/account.ts#L444), [`code=fenced`](../../../packages/hub/src/account.ts#L458), [`kind=storage`](../../../packages/hub/src/account.ts#L754), [`kind=owned`](../../../packages/hub/src/account.ts#L834).

**Errors.** [`Missing account head`](../../../packages/hub/src/account.ts#L685).

#### [packages/hub/src/admission-notices.ts](../../../packages/hub/src/admission-notices.ts)

Stages deduplicated new-admission attention with a durable membership baseline.

**Exports.** [`AccountAdmissionNotices`](../../../packages/hub/src/admission-notices.ts#L17) (class).

**Direct dependencies.** [`@hudson/protocol/ids`](../../../packages/hub/src/admission-notices.ts#L1), [`@hudson/shared/clock`](../../../packages/hub/src/admission-notices.ts#L2), [`@hudson/shared/ids`](../../../packages/hub/src/admission-notices.ts#L3), [`@hudson/shared/sql`](../../../packages/hub/src/admission-notices.ts#L4), [`./alarm.ts`](../../../packages/hub/src/admission-notices.ts#L5), [`./push/system.ts`](../../../packages/hub/src/admission-notices.ts#L6).

**Declarations and members.** [`batchLimit`](../../../packages/hub/src/admission-notices.ts#L8), [`lifetimeSeconds`](../../../packages/hub/src/admission-notices.ts#L9), [`AdmissionRow`](../../../packages/hub/src/admission-notices.ts#L11) (interface), [`AccountAdmissionNotices.#db`](../../../packages/hub/src/admission-notices.ts#L18), [`AccountAdmissionNotices.#alarm`](../../../packages/hub/src/admission-notices.ts#L19), [`AccountAdmissionNotices.#clock`](../../../packages/hub/src/admission-notices.ts#L20), [`AccountAdmissionNotices.#ids`](../../../packages/hub/src/admission-notices.ts#L21), [`AccountAdmissionNotices.constructor`](../../../packages/hub/src/admission-notices.ts#L23), [`AccountAdmissionNotices.initialize`](../../../packages/hub/src/admission-notices.ts#L30), [`AccountAdmissionNotices.stage`](../../../packages/hub/src/admission-notices.ts#L52), [`AccountAdmissionNotices.reference`](../../../packages/hub/src/admission-notices.ts#L90), [`AccountAdmissionNotices.initialize.apply`](../../../packages/hub/src/admission-notices.ts#L37).

**Proof and durability boundaries.** [`this.#alarm.withTransaction · AccountAdmissionNotices.stage`](../../../packages/hub/src/admission-notices.ts#L58).

**Schema changes.** [`CREATE TABLE admission_notice_baseline`](../../../packages/hub/src/admission-notices.ts#L38), [`CREATE TABLE admission_notices`](../../../packages/hub/src/admission-notices.ts#L43).

#### [packages/hub/src/alarm.ts](../../../packages/hub/src/alarm.ts)

Synchronizes the SQLite timer ledger with one platform alarm and drives transactional and external jobs.

**Exports.** [`AlarmItem`](../../../packages/hub/src/alarm.ts#L5) (interface), [`AlarmOccurrence`](../../../packages/hub/src/alarm.ts#L11) (interface), [`AlarmStorage`](../../../packages/hub/src/alarm.ts#L15) (interface), [`AlarmMutations`](../../../packages/hub/src/alarm.ts#L28) (interface), [`AlarmDisposition`](../../../packages/hub/src/alarm.ts#L34) (type), [`AlarmJob`](../../../packages/hub/src/alarm.ts#L36) (type), [`AlarmInfo`](../../../packages/hub/src/alarm.ts#L47) (interface), [`AlarmRunReport`](../../../packages/hub/src/alarm.ts#L51) (interface), [`alarmSchema`](../../../packages/hub/src/alarm.ts#L56), [`alarmExhaustionRetrySchedule`](../../../packages/hub/src/alarm.ts#L68), [`DurableAlarm`](../../../packages/hub/src/alarm.ts#L102) (class).

**Direct dependencies.** [`@hudson/shared/clock`](../../../packages/hub/src/alarm.ts#L1), [`@hudson/shared/retry`](../../../packages/hub/src/alarm.ts#L2), [`@hudson/shared/sql`](../../../packages/hub/src/alarm.ts#L3).

**Declarations and members.** [`StoredTimer`](../../../packages/hub/src/alarm.ts#L63) (type), [`dayMs`](../../../packages/hub/src/alarm.ts#L64), [`sweepRef`](../../../packages/hub/src/alarm.ts#L65), [`dispatchBatch`](../../../packages/hub/src/alarm.ts#L66), [`nativeRetries`](../../../packages/hub/src/alarm.ts#L67), [`first`](../../../packages/hub/src/alarm.ts#L76) (function), [`timestamp`](../../../packages/hub/src/alarm.ts#L81) (function), [`decodeTimer`](../../../packages/hub/src/alarm.ts#L86) (function), [`occurrence`](../../../packages/hub/src/alarm.ts#L90) (function), [`distinctRef`](../../../packages/hub/src/alarm.ts#L97) (function), [`DurableAlarm.#recoveries`](../../../packages/hub/src/alarm.ts#L103), [`DurableAlarm.#jobs`](../../../packages/hub/src/alarm.ts#L107), [`DurableAlarm.#sweeps`](../../../packages/hub/src/alarm.ts#L108), [`DurableAlarm.#storage`](../../../packages/hub/src/alarm.ts#L109), [`DurableAlarm.#clock`](../../../packages/hub/src/alarm.ts#L110), [`DurableAlarm.constructor`](../../../packages/hub/src/alarm.ts#L112), [`DurableAlarm.registerRecovery`](../../../packages/hub/src/alarm.ts#L117), [`DurableAlarm.register`](../../../packages/hub/src/alarm.ts#L124), [`DurableAlarm.registerExpirySweep`](../../../packages/hub/src/alarm.ts#L130), [`DurableAlarm.registerAsyncExpirySweep`](../../../packages/hub/src/alarm.ts#L144), [`DurableAlarm.startExpirySweep`](../../../packages/hub/src/alarm.ts#L153), [`DurableAlarm.restore`](../../../packages/hub/src/alarm.ts#L157), [`DurableAlarm.schedule`](../../../packages/hub/src/alarm.ts#L161), [`DurableAlarm.cancel`](../../../packages/hub/src/alarm.ts#L165), [`DurableAlarm.transaction`](../../../packages/hub/src/alarm.ts#L169), [`DurableAlarm.withTransaction`](../../../packages/hub/src/alarm.ts#L178), [`DurableAlarm.#mutations`](../../../packages/hub/src/alarm.ts#L195), [`DurableAlarm.#mutate`](../../../packages/hub/src/alarm.ts#L221), [`DurableAlarm.#insert`](../../../packages/hub/src/alarm.ts#L235), [`DurableAlarm.#remove`](../../../packages/hub/src/alarm.ts#L246), [`DurableAlarm.#contains`](../../../packages/hub/src/alarm.ts#L255), [`DurableAlarm.#finish`](../../../packages/hub/src/alarm.ts#L268), [`DurableAlarm.#armEarliest`](../../../packages/hub/src/alarm.ts#L289), [`DurableAlarm.#due`](../../../packages/hub/src/alarm.ts#L310), [`DurableAlarm.run`](../../../packages/hub/src/alarm.ts#L344), [`DurableAlarm.#dispatch`](../../../packages/hub/src/alarm.ts#L375), [`DurableAlarm.registerExpirySweep.run`](../../../packages/hub/src/alarm.ts#L136), [`DurableAlarm.registerAsyncExpirySweep.run`](../../../packages/hub/src/alarm.ts#L147), [`DurableAlarm.#mutations.startExpirySweep`](../../../packages/hub/src/alarm.ts#L197), [`DurableAlarm.#mutations.schedule`](../../../packages/hub/src/alarm.ts#L209), [`DurableAlarm.#mutations.cancel`](../../../packages/hub/src/alarm.ts#L214).

**Proof and durability boundaries.** [`this.#storage.deleteAlarm · DurableAlarm.#armEarliest`](../../../packages/hub/src/alarm.ts#L303), [`this.#storage.setAlarm · DurableAlarm.#armEarliest`](../../../packages/hub/src/alarm.ts#L307).

**Schema changes.** [`CREATE TABLE IF NOT EXISTS timers`](../../../packages/hub/src/alarm.ts#L56).

**Contract literals.** [`kind=steps`](../../../packages/hub/src/alarm.ts#L69), [`kind=transactional`](../../../packages/hub/src/alarm.ts#L135), [`kind=external`](../../../packages/hub/src/alarm.ts#L146).

**Errors.** [`Invalid alarm timestamp`](../../../packages/hub/src/alarm.ts#L82), [`Alarm reference must not be empty`](../../../packages/hub/src/alarm.ts#L98), [`'Alarm kind already registered: ${kind}'`](../../../packages/hub/src/alarm.ts#L126), [`Alarm transaction has ended`](../../../packages/hub/src/alarm.ts#L198), [`'Alarm sweep is not registered: ${kind}'`](../../../packages/hub/src/alarm.ts#L199), [`Alarm transaction has ended`](../../../packages/hub/src/alarm.ts#L210), [`Start an expiry sweep by kind`](../../../packages/hub/src/alarm.ts#L211), [`Alarm transaction has ended`](../../../packages/hub/src/alarm.ts#L215), [`Alarm transaction callback must be synchronous`](../../../packages/hub/src/alarm.ts#L227), [`'Alarm kind is not registered: ${kind}'`](../../../packages/hub/src/alarm.ts#L237), [`A rescheduled alarm must be in the future`](../../../packages/hub/src/alarm.ts#L274), [`'Alarm kind is not registered: ${item.kind}'`](../../../packages/hub/src/alarm.ts#L377).

#### [packages/hub/src/audit-witnesses.ts](../../../packages/hub/src/audit-witnesses.ts)

Appends signed host checkpoints and pages authorized audit witnesses with cursor and actor checks.

**Exports.** [`accountAuditWitnesses`](../../../packages/hub/src/audit-witnesses.ts#L18) (function).

**Direct dependencies.** [`./host-authority.ts`](../../../packages/hub/src/audit-witnesses.ts#L1), [`./request-body.ts`](../../../packages/hub/src/audit-witnesses.ts#L2), [`@hudson/shared/clock`](../../../packages/hub/src/audit-witnesses.ts#L3), [`@hudson/protocol/ssp`](../../../packages/hub/src/audit-witnesses.ts#L4), [`@hudson/protocol/trust`](../../../packages/hub/src/audit-witnesses.ts#L10), [`@hudson/protocol/ids`](../../../packages/hub/src/audit-witnesses.ts#L11), [`@hudson/shared/sql`](../../../packages/hub/src/audit-witnesses.ts#L12), [`./auth.ts`](../../../packages/hub/src/audit-witnesses.ts#L13).

**Declarations and members.** [`response`](../../../packages/hub/src/audit-witnesses.ts#L15).

**Headers.** [`x-hudson-scope`](../../../packages/hub/src/audit-witnesses.ts#L25).

**Contract literals.** [`error=not_authorised`](../../../packages/hub/src/audit-witnesses.ts#L33), [`error=invalid_cursor`](../../../packages/hub/src/audit-witnesses.ts#L42), [`error=method_not_allowed`](../../../packages/hub/src/audit-witnesses.ts#L70), [`error=invalid_checkpoint_batch`](../../../packages/hub/src/audit-witnesses.ts#L73), [`error=invalid_checkpoint`](../../../packages/hub/src/audit-witnesses.ts#L75), [`name=ECDSA`](../../../packages/hub/src/audit-witnesses.ts#L80), [`error=stale_authority`](../../../packages/hub/src/audit-witnesses.ts#L108).

#### [packages/hub/src/auth.ts](../../../packages/hub/src/auth.ts)

Owns DPoP nonce/proof replay, membership resolution/cache, dependent enrollment, revocation and release.

**Exports.** [`accountAuthMigrations`](../../../packages/hub/src/auth.ts#L19), [`ResolvedAccountPrincipal`](../../../packages/hub/src/auth.ts#L57) (interface), [`DependentPlacement`](../../../packages/hub/src/auth.ts#L67) (type), [`DependentEnrollment`](../../../packages/hub/src/auth.ts#L70) (interface), [`readAccountChain`](../../../packages/hub/src/auth.ts#L150) (function), [`AccountAuthRepository`](../../../packages/hub/src/auth.ts#L190) (`implements DpopProofStore`).

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../packages/hub/src/auth.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/auth.ts#L2), [`@hudson/protocol/trust`](../../../packages/hub/src/auth.ts#L3), [`@hudson/shared/clock`](../../../packages/hub/src/auth.ts#L15), [`@hudson/shared/sql`](../../../packages/hub/src/auth.ts#L16), [`./membership.ts`](../../../packages/hub/src/auth.ts#L17).

**Declarations and members.** [`MemberRow`](../../../packages/hub/src/auth.ts#L77) (interface), [`DependentRow`](../../../packages/hub/src/auth.ts#L91) (interface), [`base64url`](../../../packages/hub/src/auth.ts#L107) (function), [`strings`](../../../packages/hub/src/auth.ts#L113) (function), [`active`](../../../packages/hub/src/auth.ts#L119) (function), [`sameDependent`](../../../packages/hub/src/auth.ts#L126) (function), [`registeredAccount`](../../../packages/hub/src/auth.ts#L129) (function), [`atHead`](../../../packages/hub/src/auth.ts#L133) (function), [`standing`](../../../packages/hub/src/auth.ts#L139) (function), [`CachedChain`](../../../packages/hub/src/auth.ts#L173) (type), [`CachedDependent`](../../../packages/hub/src/auth.ts#L179) (type), [`maxCachedDependents`](../../../packages/hub/src/auth.ts#L188), [`AccountAuthRepository.#exec`](../../../packages/hub/src/auth.ts#L191), [`AccountAuthRepository.#membership`](../../../packages/hub/src/auth.ts#L192), [`AccountAuthRepository.#clock`](../../../packages/hub/src/auth.ts#L193), [`AccountAuthRepository.#account`](../../../packages/hub/src/auth.ts#L194), [`AccountAuthRepository.#chainCache`](../../../packages/hub/src/auth.ts#L195), [`AccountAuthRepository.#earliestPending`](../../../packages/hub/src/auth.ts#L196), [`AccountAuthRepository.#dependentCache`](../../../packages/hub/src/auth.ts#L197), [`AccountAuthRepository.constructor`](../../../packages/hub/src/auth.ts#L198), [`AccountAuthRepository.#invalidateCache`](../../../packages/hub/src/auth.ts#L204), [`AccountAuthRepository.initialize`](../../../packages/hub/src/auth.ts#L209), [`AccountAuthRepository.hasAccount`](../../../packages/hub/src/auth.ts#L214), [`AccountAuthRepository.#now`](../../../packages/hub/src/auth.ts#L219), [`AccountAuthRepository.saveNonce`](../../../packages/hub/src/auth.ts#L222), [`AccountAuthRepository.consumeNonceAndRememberProof`](../../../packages/hub/src/auth.ts#L239), [`AccountAuthRepository.#chain`](../../../packages/hub/src/auth.ts#L280), [`AccountAuthRepository.#readPrincipal`](../../../packages/hub/src/auth.ts#L318), [`AccountAuthRepository.hostRemovalProof`](../../../packages/hub/src/auth.ts#L342), [`AccountAuthRepository.offlineRouteReason`](../../../packages/hub/src/auth.ts#L363), [`AccountAuthRepository.resolvePrincipal`](../../../packages/hub/src/auth.ts#L391), [`AccountAuthRepository.#dependentAuthority`](../../../packages/hub/src/auth.ts#L426), [`AccountAuthRepository.#resolveDependent`](../../../packages/hub/src/auth.ts#L452), [`AccountAuthRepository.enrollDependent`](../../../packages/hub/src/auth.ts#L544), [`AccountAuthRepository.pruneRevokedDependents`](../../../packages/hub/src/auth.ts#L712), [`AccountAuthRepository.releaseDependent`](../../../packages/hub/src/auth.ts#L748), [`accountAuthMigrations.apply`](../../../packages/hub/src/auth.ts#L22).

**Schema changes.** [`CREATE TABLE IF NOT EXISTS dpop_nonces`](../../../packages/hub/src/auth.ts#L23), [`CREATE INDEX IF NOT EXISTS dpop_nonce_expiry`](../../../packages/hub/src/auth.ts#L27), [`CREATE TABLE IF NOT EXISTS dpop_proofs`](../../../packages/hub/src/auth.ts#L28), [`CREATE INDEX IF NOT EXISTS dpop_proof_expiry`](../../../packages/hub/src/auth.ts#L32), [`ALTER TABLE dependents`](../../../packages/hub/src/auth.ts#L37), [`CREATE TABLE IF NOT EXISTS dependents`](../../../packages/hub/src/auth.ts#L38), [`CREATE TRIGGER dependent_legacy_floor`](../../../packages/hub/src/auth.ts#L46), [`CREATE INDEX IF NOT EXISTS dependent_grant`](../../../packages/hub/src/auth.ts#L49), [`CREATE TABLE IF NOT EXISTS released_dependents`](../../../packages/hub/src/auth.ts#L50).

**Contract literals.** [`role=host`](../../../packages/hub/src/auth.ts#L442).

**Errors.** [`Invalid membership projection`](../../../packages/hub/src/auth.ts#L116).

#### [packages/hub/src/blob-grants.ts](../../../packages/hub/src/blob-grants.ts)

Reserves blob relay operations and consumes staged receipts, including multipart and kept-object operations.

**Exports.** [`BlobGrants`](../../../packages/hub/src/blob-grants.ts#L67) (class).

**Direct dependencies.** [`./account-audit.ts`](../../../packages/hub/src/blob-grants.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/blob-grants.ts#L2), [`@hudson/protocol/trust`](../../../packages/hub/src/blob-grants.ts#L3), [`@hudson/shared/sql`](../../../packages/hub/src/blob-grants.ts#L17), [`./auth.ts`](../../../packages/hub/src/blob-grants.ts#L18), [`./kept-blobs.ts`](../../../packages/hub/src/blob-grants.ts#L19).

**Declarations and members.** [`GrantRow`](../../../packages/hub/src/blob-grants.ts#L21) (interface), [`leaseSeconds`](../../../packages/hub/src/blob-grants.ts#L36), [`deny`](../../../packages/hub/src/blob-grants.ts#L37) (function), [`conflict`](../../../packages/hub/src/blob-grants.ts#L40) (function), [`blobGrantMigrations`](../../../packages/hub/src/blob-grants.ts#L44), [`BlobGrants.#initializing`](../../../packages/hub/src/blob-grants.ts#L68), [`BlobGrants.#storage`](../../../packages/hub/src/blob-grants.ts#L69), [`BlobGrants.#account`](../../../packages/hub/src/blob-grants.ts#L70), [`BlobGrants.#kept`](../../../packages/hub/src/blob-grants.ts#L71), [`BlobGrants.constructor`](../../../packages/hub/src/blob-grants.ts#L73), [`BlobGrants.#initialize`](../../../packages/hub/src/blob-grants.ts#L82), [`BlobGrants.#row`](../../../packages/hub/src/blob-grants.ts#L91), [`BlobGrants.#operation`](../../../packages/hub/src/blob-grants.ts#L96), [`BlobGrants.#parts`](../../../packages/hub/src/blob-grants.ts#L129), [`BlobGrants.#clear`](../../../packages/hub/src/blob-grants.ts#L137), [`BlobGrants.#begin`](../../../packages/hub/src/blob-grants.ts#L147), [`BlobGrants.#receipt`](../../../packages/hub/src/blob-grants.ts#L283), [`BlobGrants.begin`](../../../packages/hub/src/blob-grants.ts#L351), [`BlobGrants.receipt`](../../../packages/hub/src/blob-grants.ts#L367), [`blobGrantMigrations.apply`](../../../packages/hub/src/blob-grants.ts#L47).

**Proof and durability boundaries.** [`this.#storage.transactionSync · BlobGrants.begin`](../../../packages/hub/src/blob-grants.ts#L365), [`this.#storage.transactionSync · BlobGrants.receipt`](../../../packages/hub/src/blob-grants.ts#L373).

**Headers.** [`x-hudson-kept`](../../../packages/hub/src/blob-grants.ts#L127), [`x-hudson-kept`](../../../packages/hub/src/blob-grants.ts#L348).

**Schema changes.** [`CREATE TABLE IF NOT EXISTS blob_grants`](../../../packages/hub/src/blob-grants.ts#L48), [`CREATE INDEX IF NOT EXISTS blob_grants_retained`](../../../packages/hub/src/blob-grants.ts#L54), [`CREATE TABLE IF NOT EXISTS blob_grant_parts`](../../../packages/hub/src/blob-grants.ts#L55), [`CREATE TABLE IF NOT EXISTS blob_grant_retired`](../../../packages/hub/src/blob-grants.ts#L59).

**Contract literals.** [`error=blob_busy`](../../../packages/hub/src/blob-grants.ts#L41), [`kind=storage`](../../../packages/hub/src/blob-grants.ts#L171).

#### [packages/hub/src/channel-agent-tool.ts](../../../packages/hub/src/channel-agent-tool.ts)

Checks host and placement authority before forwarding an admitted agent channel tool call.

**Exports.** [`forwardChannelAgentTool`](../../../packages/hub/src/channel-agent-tool.ts#L10) (function).

**Direct dependencies.** [`@hudson/events/wire`](../../../packages/hub/src/channel-agent-tool.ts#L1), [`@hudson/protocol/hub`](../../../packages/hub/src/channel-agent-tool.ts#L2), [`@hudson/shared/sql`](../../../packages/hub/src/channel-agent-tool.ts#L3), [`./auth.ts`](../../../packages/hub/src/channel-agent-tool.ts#L4), [`./channel-location.ts`](../../../packages/hub/src/channel-agent-tool.ts#L5), [`./channels/control.ts`](../../../packages/hub/src/channel-agent-tool.ts#L6), [`./ingress/hook.ts`](../../../packages/hub/src/channel-agent-tool.ts#L7).

**Declarations and members.** [`Address`](../../../packages/hub/src/channel-agent-tool.ts#L9) (type).

**Headers.** [`x-hudson-account`](../../../packages/hub/src/channel-agent-tool.ts#L50).

**Contract literals.** [`method=POST`](../../../packages/hub/src/channel-agent-tool.ts#L49), [`type=agent.tool`](../../../packages/hub/src/channel-agent-tool.ts#L52).

#### [packages/hub/src/channel-burst.ts](../../../packages/hub/src/channel-burst.ts)

Transports coalesced channel input and acknowledgements and updates host presence at the Gateway.

**Exports.** [`channelBurstUrl`](../../../packages/hub/src/channel-burst.ts#L13), [`accountChannelBurstTransport`](../../../packages/hub/src/channel-burst.ts#L15) (function), [`accountChannelBurstEndpoint`](../../../packages/hub/src/channel-burst.ts#L33) (function), [`acknowledgeChannelBurst`](../../../packages/hub/src/channel-burst.ts#L77) (function), [`updateChannelHostPresence`](../../../packages/hub/src/channel-burst.ts#L101) (function).

**Direct dependencies.** [`@hudson/channels/delivery`](../../../packages/hub/src/channel-burst.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/channel-burst.ts#L6), [`@hudson/shared/sql`](../../../packages/hub/src/channel-burst.ts#L7), [`./channel-placement.ts`](../../../packages/hub/src/channel-burst.ts#L8), [`./auth.ts`](../../../packages/hub/src/channel-burst.ts#L9), [`./channels/control.ts`](../../../packages/hub/src/channel-burst.ts#L10), [`./socket-peer.ts`](../../../packages/hub/src/channel-burst.ts#L11).

**Headers.** [`x-hudson-account`](../../../packages/hub/src/channel-burst.ts#L23), [`x-hudson-host`](../../../packages/hub/src/channel-burst.ts#L23), [`x-hudson-host`](../../../packages/hub/src/channel-burst.ts#L49), [`x-hudson-account`](../../../packages/hub/src/channel-burst.ts#L50).

**Contract literals.** [`method=POST`](../../../packages/hub/src/channel-burst.ts#L22).

**Errors.** [`'Host channel delivery unavailable (${response.status})'`](../../../packages/hub/src/channel-burst.ts#L29).

#### [packages/hub/src/channel-gateway-ports.ts](../../../packages/hub/src/channel-gateway-ports.ts)

Binds Gateway transport, R2 media and account ports to deployment dependencies.

**Exports.** [`GatewayDeployment`](../../../packages/hub/src/channel-gateway-ports.ts#L18) (interface), [`channelGatewayPorts`](../../../packages/hub/src/channel-gateway-ports.ts#L29) (function).

**Direct dependencies.** [`./ingress/channel-webhook.ts`](../../../packages/hub/src/channel-gateway-ports.ts#L1), [`@hudson/channels/adapters`](../../../packages/hub/src/channel-gateway-ports.ts#L2), [`@hudson/events/wire`](../../../packages/hub/src/channel-gateway-ports.ts#L3), [`@hudson/protocol/ids`](../../../packages/hub/src/channel-gateway-ports.ts#L4), [`@hudson/shared/clock`](../../../packages/hub/src/channel-gateway-ports.ts#L5), [`@hudson/shared/sql`](../../../packages/hub/src/channel-gateway-ports.ts#L6), [`./channel-notice-push.ts`](../../../packages/hub/src/channel-gateway-ports.ts#L7), [`./channel-burst.ts`](../../../packages/hub/src/channel-gateway-ports.ts#L8), [`./channel-ledger-metrics.ts`](../../../packages/hub/src/channel-gateway-ports.ts#L9), [`./channel-ingress-key.ts`](../../../packages/hub/src/channel-gateway-ports.ts#L10), [`./channel-location.ts`](../../../packages/hub/src/channel-gateway-ports.ts#L11), [`./channel-outbound-file.ts`](../../../packages/hub/src/channel-gateway-ports.ts#L12), [`./channel-media-signature.ts`](../../../packages/hub/src/channel-gateway-ports.ts#L13), [`./channels/host-answer.ts`](../../../packages/hub/src/channel-gateway-ports.ts#L14), [`./channels/index.ts`](../../../packages/hub/src/channel-gateway-ports.ts#L15), [`./listener-uplink.ts`](../../../packages/hub/src/channel-gateway-ports.ts#L16).

**Declarations and members.** [`channelGatewayPorts.hostFor`](../../../packages/hub/src/channel-gateway-ports.ts#L60), [`channelGatewayPorts.outboundUpload`](../../../packages/hub/src/channel-gateway-ports.ts#L66), [`channelGatewayPorts.forwardEvent`](../../../packages/hub/src/channel-gateway-ports.ts#L73), [`channelGatewayPorts.put`](../../../packages/hub/src/channel-gateway-ports.ts#L89), [`channelGatewayPorts.signedUrl`](../../../packages/hub/src/channel-gateway-ports.ts#L98), [`channelGatewayPorts.deliverToHost`](../../../packages/hub/src/channel-gateway-ports.ts#L102).

**Paths.** [`/outbound/`](../../../packages/hub/src/channel-gateway-ports.ts#L69).

**Headers.** [`x-hudson-account`](../../../packages/hub/src/channel-gateway-ports.ts#L80).

**Contract literals.** [`method=POST`](../../../packages/hub/src/channel-gateway-ports.ts#L79).

**Errors.** [`Invalid channel deployment origin`](../../../packages/hub/src/channel-gateway-ports.ts#L45), [`'Channel event delivery unavailable (${response.status})'`](../../../packages/hub/src/channel-gateway-ports.ts#L86), [`Channel attachment bucket is unavailable`](../../../packages/hub/src/channel-gateway-ports.ts#L92).

#### [packages/hub/src/channel-ingress-key.ts](../../../packages/hub/src/channel-ingress-key.ts)

Persists the account channel ingress key material and derives its public view for routing.

**Exports.** [`channelIngressKey`](../../../packages/hub/src/channel-ingress-key.ts#L8) (function).

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../packages/hub/src/channel-ingress-key.ts#L1), [`@hudson/protocol/crypto`](../../../packages/hub/src/channel-ingress-key.ts#L2), [`@hudson/protocol/ids`](../../../packages/hub/src/channel-ingress-key.ts#L3), [`@hudson/protocol/trust/seal`](../../../packages/hub/src/channel-ingress-key.ts#L4), [`@hudson/shared/sql`](../../../packages/hub/src/channel-ingress-key.ts#L5), [`./event-shard.ts`](../../../packages/hub/src/channel-ingress-key.ts#L6).

**Proof and durability boundaries.** [`sealObject · channelIngressKey`](../../../packages/hub/src/channel-ingress-key.ts#L28), [`openObject · channelIngressKey`](../../../packages/hub/src/channel-ingress-key.ts#L45).

**Schema changes.** [`CREATE TABLE IF NOT EXISTS channel_ingress_key`](../../../packages/hub/src/channel-ingress-key.ts#L18).

**Errors.** [`Channel ingress key could not be persisted`](../../../packages/hub/src/channel-ingress-key.ts#L38).

#### [packages/hub/src/channel-ledger-metrics.ts](../../../packages/hub/src/channel-ledger-metrics.ts)

Moves gateway ledger measurements to the authenticated account object.

**Exports.** [`channelLedgerMetricTransport`](../../../packages/hub/src/channel-ledger-metrics.ts#L10) (function), [`accountChannelLedgerMetrics`](../../../packages/hub/src/channel-ledger-metrics.ts#L27) (function).

**Direct dependencies.** [`@hudson/protocol/hub`](../../../packages/hub/src/channel-ledger-metrics.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/channel-ledger-metrics.ts#L2), [`@hudson/shared/sql`](../../../packages/hub/src/channel-ledger-metrics.ts#L3), [`./auth.ts`](../../../packages/hub/src/channel-ledger-metrics.ts#L4), [`./channel-location.ts`](../../../packages/hub/src/channel-ledger-metrics.ts#L5), [`./sockets.ts`](../../../packages/hub/src/channel-ledger-metrics.ts#L6).

**Declarations and members.** [`endpoint`](../../../packages/hub/src/channel-ledger-metrics.ts#L8).

**Headers.** [`x-hudson-account`](../../../packages/hub/src/channel-ledger-metrics.ts#L18), [`x-hudson-account`](../../../packages/hub/src/channel-ledger-metrics.ts#L37).

**Contract literals.** [`method=POST`](../../../packages/hub/src/channel-ledger-metrics.ts#L17).

#### [packages/hub/src/channel-location.ts](../../../packages/hub/src/channel-location.ts)

Resolves current placement, inbound recipient key, and channel resource lookup across object boundaries.

**Exports.** [`accountInboundPublic`](../../../packages/hub/src/channel-location.ts#L15) (function), [`accountChannelResource`](../../../packages/hub/src/channel-location.ts#L28) (function), [`accountChannelResources`](../../../packages/hub/src/channel-location.ts#L68) (function).

**Re-exports.** [`currentChannelPlacement, readSettledChief, settledChief`](../../../packages/hub/src/channel-location.ts#L13) from `./channel-placement.ts`, [`accountChannelMedia`](../../../packages/hub/src/channel-location.ts#L138) from `./channel-media-signature.ts`, [`channelOutboundFileAddress, channelOutboundFiles`](../../../packages/hub/src/channel-location.ts#L139) from `./channel-outbound-file.ts`.

**Direct dependencies.** [`@hudson/protocol/ids`](../../../packages/hub/src/channel-location.ts#L1), [`@hudson/protocol/trust`](../../../packages/hub/src/channel-location.ts#L8), [`./auth.ts`](../../../packages/hub/src/channel-location.ts#L9), [`@hudson/shared/sql`](../../../packages/hub/src/channel-location.ts#L10), [`./events/storage.ts`](../../../packages/hub/src/channel-location.ts#L11), [`./channel-placement.ts`](../../../packages/hub/src/channel-location.ts#L12).

**Declarations and members.** [`path`](../../../packages/hub/src/channel-location.ts#L27), [`accountChannelResources.home`](../../../packages/hub/src/channel-location.ts#L89), [`accountChannelResources.inboxHome`](../../../packages/hub/src/channel-location.ts#L103), [`accountChannelResources.accountHome`](../../../packages/hub/src/channel-location.ts#L105), [`accountChannelResources.threadHome`](../../../packages/hub/src/channel-location.ts#L106), [`accountChannelResources.outboundHome`](../../../packages/hub/src/channel-location.ts#L108), [`accountChannelResources.projectHome`](../../../packages/hub/src/channel-location.ts#L114), [`accountChannelResources.inboundKey`](../../../packages/hub/src/channel-location.ts#L116).

**Paths.** [`/internal/channels/resources/`](../../../packages/hub/src/channel-location.ts#L27).

**Headers.** [`x-hudson-channel-principal`](../../../packages/hub/src/channel-location.ts#L47), [`x-hudson-channel-thumbprint`](../../../packages/hub/src/channel-location.ts#L48), [`x-hudson-account`](../../../packages/hub/src/channel-location.ts#L80), [`x-hudson-channel-principal`](../../../packages/hub/src/channel-location.ts#L82), [`x-hudson-channel-thumbprint`](../../../packages/hub/src/channel-location.ts#L83).

**Contract literals.** [`name=ECDH`](../../../packages/hub/src/channel-location.ts#L129).

**Errors.** [`Account has no inbound membership key`](../../../packages/hub/src/channel-location.ts#L19).

#### [packages/hub/src/channel-media-signature.ts](../../../packages/hub/src/channel-media-signature.ts)

Mints and verifies bounded-lifetime, account-bound media tickets and attachment object names.

**Exports.** [`accountChannelMedia`](../../../packages/hub/src/channel-media-signature.ts#L13) (function).

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../packages/hub/src/channel-media-signature.ts#L1), [`@hudson/protocol/crypto`](../../../packages/hub/src/channel-media-signature.ts#L2), [`@hudson/protocol/ids`](../../../packages/hub/src/channel-media-signature.ts#L3).

**Declarations and members.** [`maximumLifetimeMs`](../../../packages/hub/src/channel-media-signature.ts#L5), [`hashPattern`](../../../packages/hub/src/channel-media-signature.ts#L6), [`signaturePattern`](../../../packages/hub/src/channel-media-signature.ts#L7), [`mediaObject`](../../../packages/hub/src/channel-media-signature.ts#L9) (function), [`accountChannelMedia.object`](../../../packages/hub/src/channel-media-signature.ts#L19), [`accountChannelMedia.mint`](../../../packages/hub/src/channel-media-signature.ts#L25), [`accountChannelMedia.verify`](../../../packages/hub/src/channel-media-signature.ts#L41).

**Proof and durability boundaries.** [`hmacSha256 · accountChannelMedia`](../../../packages/hub/src/channel-media-signature.ts#L17), [`constantTimeEqual · accountChannelMedia.verify`](../../../packages/hub/src/channel-media-signature.ts#L59).

**Errors.** [`Invalid channel media signing key`](../../../packages/hub/src/channel-media-signature.ts#L15), [`Invalid account channel media key`](../../../packages/hub/src/channel-media-signature.ts#L22), [`Invalid channel media grant`](../../../packages/hub/src/channel-media-signature.ts#L33).

#### [packages/hub/src/channel-membership.ts](../../../packages/hub/src/channel-membership.ts)

Projects active membership and durably reconciles signed account channel grants with Gateway.

**Exports.** [`channelMembership`](../../../packages/hub/src/channel-membership.ts#L25) (function).

**Direct dependencies.** [`@hudson/protocol/ids`](../../../packages/hub/src/channel-membership.ts#L1), [`@hudson/protocol/trust`](../../../packages/hub/src/channel-membership.ts#L2), [`@hudson/shared/clock`](../../../packages/hub/src/channel-membership.ts#L3), [`@hudson/shared/sql`](../../../packages/hub/src/channel-membership.ts#L4), [`./alarm.ts`](../../../packages/hub/src/channel-membership.ts#L5), [`./channels/control.ts`](../../../packages/hub/src/channel-membership.ts#L6), [`./listener-uplink.ts`](../../../packages/hub/src/channel-membership.ts#L7).

**Declarations and members.** [`DeviceKind`](../../../packages/hub/src/channel-membership.ts#L9) (type), [`Member`](../../../packages/hub/src/channel-membership.ts#L10) (interface), [`Projection`](../../../packages/hub/src/channel-membership.ts#L15) (interface), [`timerKind`](../../../packages/hub/src/channel-membership.ts#L24), [`channelMembership.update`](../../../packages/hub/src/channel-membership.ts#L35), [`channelMembership.run`](../../../packages/hub/src/channel-membership.ts#L128), [`channelMembership.issue`](../../../packages/hub/src/channel-membership.ts#L134), [`channelMembership.reconcile`](../../../packages/hub/src/channel-membership.ts#L137).

**Contract literals.** [`method=POST`](../../../packages/hub/src/channel-membership.ts#L92), [`kind=external`](../../../packages/hub/src/channel-membership.ts#L127).

#### [packages/hub/src/channel-move.ts](../../../packages/hub/src/channel-move.ts)

Transfers channel input release and settlement evidence during chief or manager relocation.

**Exports.** [`channelSettlementUrl`](../../../packages/hub/src/channel-move.ts#L7), [`releaseChannelInput`](../../../packages/hub/src/channel-move.ts#L14) (function), [`acceptChannelSettlement`](../../../packages/hub/src/channel-move.ts#L48) (function).

**Direct dependencies.** [`zod`](../../../packages/hub/src/channel-move.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/channel-move.ts#L2), [`@hudson/shared/sql`](../../../packages/hub/src/channel-move.ts#L3), [`@hudson/channels/gateway`](../../../packages/hub/src/channel-move.ts#L4), [`./placement-delivery.ts`](../../../packages/hub/src/channel-move.ts#L5).

**Declarations and members.** [`settlement`](../../../packages/hub/src/channel-move.ts#L8).

**Headers.** [`x-hudson-account`](../../../packages/hub/src/channel-move.ts#L38), [`x-hudson-account`](../../../packages/hub/src/channel-move.ts#L54).

**Schema literals.** [`"chief"`](../../../packages/hub/src/channel-move.ts#L9).

**Contract literals.** [`method=POST`](../../../packages/hub/src/channel-move.ts#L37), [`kind=chief`](../../../packages/hub/src/channel-move.ts#L60), [`kind=manager`](../../../packages/hub/src/channel-move.ts#L60).

#### [packages/hub/src/channel-notice-push.ts](../../../packages/hub/src/channel-notice-push.ts)

Carries authenticated gateway notice push to the account and maps delivery dispositions.

**Exports.** [`accountNoticePushTransport`](../../../packages/hub/src/channel-notice-push.ts#L12) (function), [`accountNoticePushEndpoint`](../../../packages/hub/src/channel-notice-push.ts#L52) (function).

**Direct dependencies.** [`@hudson/channels/notifications`](../../../packages/hub/src/channel-notice-push.ts#L1), [`@hudson/protocol/events`](../../../packages/hub/src/channel-notice-push.ts#L2), [`@hudson/protocol/hub`](../../../packages/hub/src/channel-notice-push.ts#L3), [`@hudson/protocol/ids`](../../../packages/hub/src/channel-notice-push.ts#L4), [`@hudson/shared/clock`](../../../packages/hub/src/channel-notice-push.ts#L5), [`@hudson/shared/sql`](../../../packages/hub/src/channel-notice-push.ts#L6), [`./auth.ts`](../../../packages/hub/src/channel-notice-push.ts#L7), [`./sockets.ts`](../../../packages/hub/src/channel-notice-push.ts#L8), [`./channel-location.ts`](../../../packages/hub/src/channel-notice-push.ts#L9).

**Declarations and members.** [`endpoint`](../../../packages/hub/src/channel-notice-push.ts#L11).

**Headers.** [`x-hudson-account`](../../../packages/hub/src/channel-notice-push.ts#L42), [`x-hudson-account`](../../../packages/hub/src/channel-notice-push.ts#L62).

**Contract literals.** [`method=POST`](../../../packages/hub/src/channel-notice-push.ts#L41), [`kind=sent`](../../../packages/hub/src/channel-notice-push.ts#L48), [`kind=retry`](../../../packages/hub/src/channel-notice-push.ts#L49).

#### [packages/hub/src/channel-notice-uplink.ts](../../../packages/hub/src/channel-notice-uplink.ts)

Routes a placed host's notice, briefing or preference projection with placement evidence.

**Exports.** [`LocatedNoticeGateway`](../../../packages/hub/src/channel-notice-uplink.ts#L6) (interface), [`routeChannelNotices`](../../../packages/hub/src/channel-notice-uplink.ts#L10) (function).

**Direct dependencies.** [`@hudson/protocol/events`](../../../packages/hub/src/channel-notice-uplink.ts#L1), [`./auth.ts`](../../../packages/hub/src/channel-notice-uplink.ts#L2), [`./channels/control.ts`](../../../packages/hub/src/channel-notice-uplink.ts#L3), [`./channels/notice-envelope.ts`](../../../packages/hub/src/channel-notice-uplink.ts#L4).

**Declarations and members.** [`routeChannelNotices.fetch`](../../../packages/hub/src/channel-notice-uplink.ts#L35).

**Headers.** [`x-hudson-placed-host`](../../../packages/hub/src/channel-notice-uplink.ts#L36).

**Contract literals.** [`state=unavailable`](../../../packages/hub/src/channel-notice-uplink.ts#L24), [`code=forbidden`](../../../packages/hub/src/channel-notice-uplink.ts#L24), [`code=unavailable`](../../../packages/hub/src/channel-notice-uplink.ts#L25), [`state=briefing`](../../../packages/hub/src/channel-notice-uplink.ts#L51), [`state=projected`](../../../packages/hub/src/channel-notice-uplink.ts#L52).

**Errors.** [`Owner notice receipt has a different outbound ID`](../../../packages/hub/src/channel-notice-uplink.ts#L47).

#### [packages/hub/src/channel-outbound-file.ts](../../../packages/hub/src/channel-outbound-file.ts)

Validates content-addressed uploads and reads sealed outbound files for a provider delivery.

**Exports.** [`channelOutboundFileAddress`](../../../packages/hub/src/channel-outbound-file.ts#L12) (function), [`channelOutboundFiles`](../../../packages/hub/src/channel-outbound-file.ts#L29) (function).

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../packages/hub/src/channel-outbound-file.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/channel-outbound-file.ts#L2), [`@hudson/protocol/trust/seal`](../../../packages/hub/src/channel-outbound-file.ts#L3), [`@hudson/shared/ids`](../../../packages/hub/src/channel-outbound-file.ts#L4), [`./event-shard.ts`](../../../packages/hub/src/channel-outbound-file.ts#L5), [`./ingress/hook.ts`](../../../packages/hub/src/channel-outbound-file.ts#L6).

**Declarations and members.** [`maxBytes`](../../../packages/hub/src/channel-outbound-file.ts#L8), [`sealedOverhead`](../../../packages/hub/src/channel-outbound-file.ts#L9), [`hashPattern`](../../../packages/hub/src/channel-outbound-file.ts#L10), [`ChannelFileBucket`](../../../packages/hub/src/channel-outbound-file.ts#L24) (interface), [`channelOutboundFiles.upload`](../../../packages/hub/src/channel-outbound-file.ts#L38), [`channelOutboundFiles.file`](../../../packages/hub/src/channel-outbound-file.ts#L54).

**Route expressions.** [`/^\/v1\/accounts\/([^/]+)\/threads\/([^/]+)\/channel-file\/([a-f0-9]{64})$/u`](../../../packages/hub/src/channel-outbound-file.ts#L13).

**Proof and durability boundaries.** [`sealObject · channelOutboundFiles.upload`](../../../packages/hub/src/channel-outbound-file.ts#L46), [`openObject · channelOutboundFiles.file`](../../../packages/hub/src/channel-outbound-file.ts#L84).

**Errors.** [`Invalid outbound channel file reference`](../../../packages/hub/src/channel-outbound-file.ts#L71), [`Channel attachment bucket is unavailable`](../../../packages/hub/src/channel-outbound-file.ts#L72), [`Outbound channel file is unavailable`](../../../packages/hub/src/channel-outbound-file.ts#L75), [`Outbound channel file size mismatch`](../../../packages/hub/src/channel-outbound-file.ts#L78), [`Incomplete outbound channel file`](../../../packages/hub/src/channel-outbound-file.ts#L82), [`Outbound channel file digest mismatch`](../../../packages/hub/src/channel-outbound-file.ts#L87).

#### [packages/hub/src/channel-placement.ts](../../../packages/hub/src/channel-placement.ts)

Resolves settled chief and current channel-inbox owner and epoch.

**Exports.** [`settledChief`](../../../packages/hub/src/channel-placement.ts#L3) (function), [`readSettledChief`](../../../packages/hub/src/channel-placement.ts#L6) (function), [`currentChannelPlacement`](../../../packages/hub/src/channel-placement.ts#L11) (function), [`channelInboxPlacement`](../../../packages/hub/src/channel-placement.ts#L22) (function).

**Direct dependencies.** [`@hudson/shared/sql`](../../../packages/hub/src/channel-placement.ts#L1).

#### [packages/hub/src/channel-retrieval.ts](../../../packages/hub/src/channel-retrieval.ts)

Reads an account-scoped sealed channel object through the account binding.

**Exports.** [`accountSealedObject`](../../../packages/hub/src/channel-retrieval.ts#L5) (function).

**Direct dependencies.** [`@hudson/protocol/ids`](../../../packages/hub/src/channel-retrieval.ts#L1).

**Declarations and members.** [`sealedObjectPath`](../../../packages/hub/src/channel-retrieval.ts#L3).

**Route expressions.** [`/^\/v1\/accounts\/([^/]+)\/(events\/payloads\|channels\/media)\/([0-9a-f]{64})$/u`](../../../packages/hub/src/channel-retrieval.ts#L4).

#### [packages/hub/src/channel-uplink.ts](../../../packages/hub/src/channel-uplink.ts)

Checks authority and routes outbound frames, card and related replies through the located Gateway.

**Exports.** [`routeChannelOutput`](../../../packages/hub/src/channel-uplink.ts#L7) (function).

**Direct dependencies.** [`@hudson/channels/mirror`](../../../packages/hub/src/channel-uplink.ts#L1), [`@hudson/protocol/hub`](../../../packages/hub/src/channel-uplink.ts#L2), [`./auth.ts`](../../../packages/hub/src/channel-uplink.ts#L3), [`./channel-notice-uplink.ts`](../../../packages/hub/src/channel-uplink.ts#L4), [`./channels/control.ts`](../../../packages/hub/src/channel-uplink.ts#L5).

**Declarations and members.** [`routeChannelOutput.fetch`](../../../packages/hub/src/channel-uplink.ts#L60).

**Headers.** [`x-hudson-placed-host`](../../../packages/hub/src/channel-uplink.ts#L61).

**Contract literals.** [`code=invalid`](../../../packages/hub/src/channel-uplink.ts#L18), [`state=unavailable`](../../../packages/hub/src/channel-uplink.ts#L36), [`state=missing`](../../../packages/hub/src/channel-uplink.ts#L83).

**Response and close literals.** [`invalid`](../../../packages/hub/src/channel-uplink.ts#L40), [`forbidden`](../../../packages/hub/src/channel-uplink.ts#L49), [`unavailable`](../../../packages/hub/src/channel-uplink.ts#L50).

### `packages/hub/src/channels`

#### [packages/hub/src/channels/control.ts](../../../packages/hub/src/channels/control.ts)

Defines Gateway object transport calls and dispatches authority, cards, mirror, notices and listener commands.

**Exports.** [`channelControlUrl`](../../../packages/hub/src/channels/control.ts#L41), [`channelAuthorityUrl`](../../../packages/hub/src/channels/control.ts#L42), [`authenticatedChannelUrl`](../../../packages/hub/src/channels/control.ts#L43), [`channelServiceClient`](../../../packages/hub/src/channels/control.ts#L45) (function), [`channelControl`](../../../packages/hub/src/channels/control.ts#L155) (function).

**Re-exports.** [`accountCardAnswerEndpoint, accountCardAnswerTransport`](../../../packages/hub/src/channels/control.ts#L1) from `./host-answer.ts`.

**Direct dependencies.** [`@hudson/channels/card-wire`](../../../packages/hub/src/channels/control.ts#L2), [`@hudson/channels/management-error`](../../../packages/hub/src/channels/control.ts#L3), [`@hudson/channels/mirror`](../../../packages/hub/src/channels/control.ts#L4), [`@hudson/events/wire`](../../../packages/hub/src/channels/control.ts#L5), [`@hudson/protocol/events`](../../../packages/hub/src/channels/control.ts#L6), [`@hudson/protocol/hub`](../../../packages/hub/src/channels/control.ts#L12), [`@hudson/protocol/ids`](../../../packages/hub/src/channels/control.ts#L17), [`@hudson/protocol/ssp`](../../../packages/hub/src/channels/control.ts#L18), [`../auth.ts`](../../../packages/hub/src/channels/control.ts#L19), [`./service.ts`](../../../packages/hub/src/channels/control.ts#L20), [`./notice-envelope.ts`](../../../packages/hub/src/channels/control.ts#L22).

**Declarations and members.** [`Service`](../../../packages/hub/src/channels/control.ts#L24) (type), [`ControlName`](../../../packages/hub/src/channels/control.ts#L25) (type), [`Actor`](../../../packages/hub/src/channels/control.ts#L26) (type), [`Control`](../../../packages/hub/src/channels/control.ts#L27) (type), [`origin`](../../../packages/hub/src/channels/control.ts#L40), [`applyMirror`](../../../packages/hub/src/channels/control.ts#L137) (function), [`methodName`](../../../packages/hub/src/channels/control.ts#L152) (function), [`channelServiceClient.call`](../../../packages/hub/src/channels/control.ts#L49), [`channelServiceClient.routeCard`](../../../packages/hub/src/channels/control.ts#L69), [`channelServiceClient.card`](../../../packages/hub/src/channels/control.ts#L78), [`channelServiceClient.resolveCard`](../../../packages/hub/src/channels/control.ts#L81), [`channelServiceClient.manage`](../../../packages/hub/src/channels/control.ts#L84), [`channelServiceClient.readHistory`](../../../packages/hub/src/channels/control.ts#L87), [`channelServiceClient.mirror`](../../../packages/hub/src/channels/control.ts#L90), [`channelServiceClient.routeMirror`](../../../packages/hub/src/channels/control.ts#L93), [`channelServiceClient.postReceipt`](../../../packages/hub/src/channels/control.ts#L96), [`channelServiceClient.routeNotice`](../../../packages/hub/src/channels/control.ts#L104), [`channelServiceClient.notify`](../../../packages/hub/src/channels/control.ts#L107), [`channelServiceClient.briefing`](../../../packages/hub/src/channels/control.ts#L110), [`channelServiceClient.preferences`](../../../packages/hub/src/channels/control.ts#L113), [`channelServiceClient.listenerRaw`](../../../packages/hub/src/channels/control.ts#L116), [`channelServiceClient.listener`](../../../packages/hub/src/channels/control.ts#L119), [`channelServiceClient.listenerDisconnected`](../../../packages/hub/src/channels/control.ts#L122), [`channelServiceClient.connected`](../../../packages/hub/src/channels/control.ts#L125), [`channelServiceClient.acknowledge`](../../../packages/hub/src/channels/control.ts#L128).

**Paths.** [`/control`](../../../packages/hub/src/channels/control.ts#L41), [`/authority`](../../../packages/hub/src/channels/control.ts#L42), [`/authenticated-control`](../../../packages/hub/src/channels/control.ts#L43).

**Headers.** [`x-hudson-placed-host`](../../../packages/hub/src/channels/control.ts#L275).

**Contract literals.** [`method=POST`](../../../packages/hub/src/channels/control.ts#L52), [`type=card.route`](../../../packages/hub/src/channels/control.ts#L76), [`type=card`](../../../packages/hub/src/channels/control.ts#L79), [`type=card.resolve`](../../../packages/hub/src/channels/control.ts#L82), [`type=management`](../../../packages/hub/src/channels/control.ts#L85), [`type=history`](../../../packages/hub/src/channels/control.ts#L88), [`type=mirror`](../../../packages/hub/src/channels/control.ts#L91), [`type=mirror.route`](../../../packages/hub/src/channels/control.ts#L94), [`type=mirror.receipt`](../../../packages/hub/src/channels/control.ts#L102), [`type=notice.route`](../../../packages/hub/src/channels/control.ts#L105), [`type=notice`](../../../packages/hub/src/channels/control.ts#L108), [`type=notice.briefing`](../../../packages/hub/src/channels/control.ts#L111), [`type=preferences`](../../../packages/hub/src/channels/control.ts#L114), [`type=listener.raw`](../../../packages/hub/src/channels/control.ts#L117), [`type=listener`](../../../packages/hub/src/channels/control.ts#L120), [`type=listener.disconnected`](../../../packages/hub/src/channels/control.ts#L123), [`type=presence`](../../../packages/hub/src/channels/control.ts#L126), [`type=ack`](../../../packages/hub/src/channels/control.ts#L133), [`code=unavailable`](../../../packages/hub/src/channels/control.ts#L199), [`message=The channel gateway could not complete the request.`](../../../packages/hub/src/channels/control.ts#L200).

#### [packages/hub/src/channels/host-answer.ts](../../../packages/hub/src/channels/host-answer.ts)

Transports channel card answers to the account and validates the placed-host return path.

**Exports.** [`accountCardAnswerTransport`](../../../packages/hub/src/channels/host-answer.ts#L9) (function), [`accountCardAnswerEndpoint`](../../../packages/hub/src/channels/host-answer.ts#L32) (function).

**Direct dependencies.** [`@hudson/channels/card-wire`](../../../packages/hub/src/channels/host-answer.ts#L1), [`@hudson/events/wire`](../../../packages/hub/src/channels/host-answer.ts#L2), [`@hudson/protocol/ids`](../../../packages/hub/src/channels/host-answer.ts#L3), [`../auth.ts`](../../../packages/hub/src/channels/host-answer.ts#L4), [`../channel-placement.ts`](../../../packages/hub/src/channels/host-answer.ts#L5), [`@hudson/shared/sql`](../../../packages/hub/src/channels/host-answer.ts#L6), [`../socket-peer.ts`](../../../packages/hub/src/channels/host-answer.ts#L7).

**Declarations and members.** [`endpoint`](../../../packages/hub/src/channels/host-answer.ts#L8).

**Headers.** [`x-hudson-account`](../../../packages/hub/src/channels/host-answer.ts#L22), [`x-hudson-host`](../../../packages/hub/src/channels/host-answer.ts#L23), [`x-hudson-host`](../../../packages/hub/src/channels/host-answer.ts#L48), [`x-hudson-account`](../../../packages/hub/src/channels/host-answer.ts#L49).

**Contract literals.** [`method=POST`](../../../packages/hub/src/channels/host-answer.ts#L18).

#### [packages/hub/src/channels/index.ts](../../../packages/hub/src/channels/index.ts)

Builds the ChannelGateway Durable Object with migration, startup, erasure, fetch and alarm.

**Exports.** [`createChannelGatewayObject`](../../../packages/hub/src/channels/index.ts#L47) (function).

**Re-exports.** [`openChannelObject, type ChannelObjectBindings`](../../../packages/hub/src/channels/index.ts#L20) from `./service.ts`, [`channelServiceClient`](../../../packages/hub/src/channels/index.ts#L21) from `./control.ts`, [`channelGatewayPorts, type GatewayDeployment`](../../../packages/hub/src/channels/index.ts#L180) from `../channel-gateway-ports.ts`.

**Direct dependencies.** [`../channel-move.ts`](../../../packages/hub/src/channels/index.ts#L1), [`./workerd-socket.js`](../../../packages/hub/src/channels/index.ts#L2), [`@hudson/channels/attachments/edge`](../../../packages/hub/src/channels/index.ts#L3), [`@hudson/shared/clock`](../../../packages/hub/src/channels/index.ts#L8), [`@hudson/shared/sql`](../../../packages/hub/src/channels/index.ts#L9), [`../alarm.ts`](../../../packages/hub/src/channels/index.ts#L10), [`../ingress/github-gateway.ts`](../../../packages/hub/src/channels/index.ts#L11), [`@hudson/protocol/ids`](../../../packages/hub/src/channels/index.ts#L12), [`./control.ts`](../../../packages/hub/src/channels/index.ts#L13), [`./service.ts`](../../../packages/hub/src/channels/index.ts#L19), [`../ingress/endpoints.ts`](../../../packages/hub/src/channels/index.ts#L23).

**Declarations and members.** [`channelAlarmMigrations`](../../../packages/hub/src/channels/index.ts#L25), [`ObjectState`](../../../packages/hub/src/channels/index.ts#L34) (interface), [`Environment`](../../../packages/hub/src/channels/index.ts#L39) (type), [`ChannelService`](../../../packages/hub/src/channels/index.ts#L45) (type), [`channelAlarmMigrations.apply`](../../../packages/hub/src/channels/index.ts#L28), [`createChannelGatewayObject.ChannelGatewayObject`](../../../packages/hub/src/channels/index.ts#L54), [`createChannelGatewayObject.ChannelGatewayObject.constructor`](../../../packages/hub/src/channels/index.ts#L62), [`createChannelGatewayObject.ChannelGatewayObject.constructor.binding`](../../../packages/hub/src/channels/index.ts#L84), [`createChannelGatewayObject.ChannelGatewayObject.#track`](../../../packages/hub/src/channels/index.ts#L98), [`createChannelGatewayObject.ChannelGatewayObject.#withMeasurements`](../../../packages/hub/src/channels/index.ts#L106), [`createChannelGatewayObject.ChannelGatewayObject.#erase`](../../../packages/hub/src/channels/index.ts#L114), [`createChannelGatewayObject.ChannelGatewayObject.fetch`](../../../packages/hub/src/channels/index.ts#L122), [`createChannelGatewayObject.ChannelGatewayObject.#dispatch`](../../../packages/hub/src/channels/index.ts#L142), [`createChannelGatewayObject.ChannelGatewayObject.alarm`](../../../packages/hub/src/channels/index.ts#L169).

**Paths.** [`/outbound/`](../../../packages/hub/src/channels/index.ts#L144).

**Proof and durability boundaries.** [`state.blockConcurrencyWhile · createChannelGatewayObject.ChannelGatewayObject.constructor`](../../../packages/hub/src/channels/index.ts#L67), [`this.#storage.deleteAlarm · createChannelGatewayObject.ChannelGatewayObject.#erase`](../../../packages/hub/src/channels/index.ts#L119).

**Headers.** [`x-hudson-account`](../../../packages/hub/src/channels/index.ts#L125), [`x-hudson-account`](../../../packages/hub/src/channels/index.ts#L145).

**Errors.** [`Missing channel gateway account`](../../../packages/hub/src/channels/index.ts#L64), [`Channel gateway account mismatch`](../../../packages/hub/src/channels/index.ts#L75).

#### [packages/hub/src/channels/listeners.ts](../../../packages/hub/src/channels/listeners.ts)

Tracks provider listener state, heartbeat, leases, raw forwarding and sending for enrolled listeners.

**Exports.** [`GatewayListenerTransport`](../../../packages/hub/src/channels/listeners.ts#L38) (interface), [`GatewayListeners`](../../../packages/hub/src/channels/listeners.ts#L108) (class).

**Direct dependencies.** [`@hudson/channels/gateway`](../../../packages/hub/src/channels/listeners.ts#L1), [`@hudson/channels/listener`](../../../packages/hub/src/channels/listeners.ts#L11), [`@hudson/channels/notifications`](../../../packages/hub/src/channels/listeners.ts#L25), [`@hudson/protocol/canonical`](../../../packages/hub/src/channels/listeners.ts#L31), [`@hudson/protocol/ids`](../../../packages/hub/src/channels/listeners.ts#L32), [`@hudson/shared/clock`](../../../packages/hub/src/channels/listeners.ts#L33), [`@hudson/shared/ids`](../../../packages/hub/src/channels/listeners.ts#L34), [`@hudson/shared/sql`](../../../packages/hub/src/channels/listeners.ts#L35), [`../alarm.ts`](../../../packages/hub/src/channels/listeners.ts#L36).

**Declarations and members.** [`Ports`](../../../packages/hub/src/channels/listeners.ts#L42) (type), [`Binding`](../../../packages/hub/src/channels/listeners.ts#L61) (type), [`Session`](../../../packages/hub/src/channels/listeners.ts#L71) (type), [`selectBindings`](../../../packages/hub/src/channels/listeners.ts#L81), [`mode`](../../../packages/hub/src/channels/listeners.ts#L83) (function), [`Transfer`](../../../packages/hub/src/channels/listeners.ts#L100) (type), [`GatewayListeners.managers`](../../../packages/hub/src/channels/listeners.ts#L109), [`GatewayListeners.#calls`](../../../packages/hub/src/channels/listeners.ts#L110), [`GatewayListeners.#transfers`](../../../packages/hub/src/channels/listeners.ts#L119), [`GatewayListeners.#window`](../../../packages/hub/src/channels/listeners.ts#L120), [`GatewayListeners.#p`](../../../packages/hub/src/channels/listeners.ts#L150), [`GatewayListeners.constructor`](../../../packages/hub/src/channels/listeners.ts#L151), [`GatewayListeners.#binding`](../../../packages/hub/src/channels/listeners.ts#L167), [`GatewayListeners.#schedule`](../../../packages/hub/src/channels/listeners.ts#L190), [`GatewayListeners.#state`](../../../packages/hub/src/channels/listeners.ts#L205), [`GatewayListeners.#alert`](../../../packages/hub/src/channels/listeners.ts#L244), [`GatewayListeners.#bind`](../../../packages/hub/src/channels/listeners.ts#L343), [`GatewayListeners.changed`](../../../packages/hub/src/channels/listeners.ts#L384), [`GatewayListeners.disconnected`](../../../packages/hub/src/channels/listeners.ts#L432), [`GatewayListeners.accept`](../../../packages/hub/src/channels/listeners.ts#L448), [`GatewayListeners.#delivered`](../../../packages/hub/src/channels/listeners.ts#L579), [`GatewayListeners.forwardRaw`](../../../packages/hub/src/channels/listeners.ts#L606), [`GatewayListeners.#invokeFrames`](../../../packages/hub/src/channels/listeners.ts#L652), [`GatewayListeners.invoke`](../../../packages/hub/src/channels/listeners.ts#L694), [`GatewayListeners.send`](../../../packages/hub/src/channels/listeners.ts#L770), [`GatewayListeners.constructor.now`](../../../packages/hub/src/channels/listeners.ts#L157), [`GatewayListeners.constructor.setTimer`](../../../packages/hub/src/channels/listeners.ts#L158), [`GatewayListeners.constructor.run`](../../../packages/hub/src/channels/listeners.ts#L164).

**Proof and durability boundaries.** [`this.#p.alarm.withTransaction · GatewayListeners.#schedule`](../../../packages/hub/src/channels/listeners.ts#L197).

**Switch cases.** [`discord`](../../../packages/hub/src/channels/listeners.ts#L90), [`slack`](../../../packages/hub/src/channels/listeners.ts#L92), [`imessage`](../../../packages/hub/src/channels/listeners.ts#L94).

**Contract literals.** [`kind=external`](../../../packages/hub/src/channels/listeners.ts#L163).

**Errors.** [`Channel listener disconnected`](../../../packages/hub/src/channels/listeners.ts#L435), [`Channel fallback placement changed`](../../../packages/hub/src/channels/listeners.ts#L621), [`Channel fallback listener is offline`](../../../packages/hub/src/channels/listeners.ts#L631), [`Channel operation files differ from the post`](../../../packages/hub/src/channels/listeners.ts#L665), [`Channel fallback placement changed`](../../../packages/hub/src/channels/listeners.ts#L702), [`Channel fallback listener is offline`](../../../packages/hub/src/channels/listeners.ts#L712), [`Channel operation is already awaiting a result`](../../../packages/hub/src/channels/listeners.ts#L713), [`Channel post attachments are missing`](../../../packages/hub/src/channels/listeners.ts#L715), [`Channel listener reply timed out`](../../../packages/hub/src/channels/listeners.ts#L724), [`Channel listener file transfer in progress`](../../../packages/hub/src/channels/listeners.ts#L749), [`Channel binding has no listener for outbound messages`](../../../packages/hub/src/channels/listeners.ts#L779), [`Listener output identity changed`](../../../packages/hub/src/channels/listeners.ts#L815), [`Awaiting listener file credit`](../../../packages/hub/src/channels/listeners.ts#L822), [`Awaiting listener delivery receipt`](../../../packages/hub/src/channels/listeners.ts#L855).

#### [packages/hub/src/channels/notice-envelope.ts](../../../packages/hub/src/channels/notice-envelope.ts)

Parses the forwarded host notification, briefing, and preference envelope.

**Exports.** [`readNoticeEnvelope`](../../../packages/hub/src/channels/notice-envelope.ts#L19) (function).

**Direct dependencies.** [`@hudson/protocol/events`](../../../packages/hub/src/channels/notice-envelope.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/channels/notice-envelope.ts#L6), [`@hudson/protocol/schema`](../../../packages/hub/src/channels/notice-envelope.ts#L7).

**Declarations and members.** [`projection`](../../../packages/hub/src/channels/notice-envelope.ts#L9), [`briefing`](../../../packages/hub/src/channels/notice-envelope.ts#L13).

#### [packages/hub/src/channels/notifications.ts](../../../packages/hub/src/channels/notifications.ts)

Registers channel notice timers, delivery and expiry and constructs the notice binding.

**Exports.** [`GatewayNoticeBindings`](../../../packages/hub/src/channels/notifications.ts#L21) (interface), [`registerGatewayNotices`](../../../packages/hub/src/channels/notifications.ts#L29) (function).

**Direct dependencies.** [`@hudson/channels/notifications`](../../../packages/hub/src/channels/notifications.ts#L1), [`@hudson/protocol/events`](../../../packages/hub/src/channels/notifications.ts#L14), [`@hudson/channels/outbox`](../../../packages/hub/src/channels/notifications.ts#L15), [`@hudson/protocol/ids`](../../../packages/hub/src/channels/notifications.ts#L16), [`@hudson/shared/clock`](../../../packages/hub/src/channels/notifications.ts#L17), [`@hudson/shared/decisions`](../../../packages/hub/src/channels/notifications.ts#L18), [`../alarm.ts`](../../../packages/hub/src/channels/notifications.ts#L19).

**Declarations and members.** [`registerGatewayNotices.oldestExpiry`](../../../packages/hub/src/channels/notifications.ts#L41), [`registerGatewayNotices.scheduleExpiry`](../../../packages/hub/src/channels/notifications.ts#L47), [`registerGatewayNotices.run`](../../../packages/hub/src/channels/notifications.ts#L57), [`registerGatewayNotices.run`](../../../packages/hub/src/channels/notifications.ts#L64), [`registerGatewayNotices.abandonment`](../../../packages/hub/src/channels/notifications.ts#L72), [`registerGatewayNotices.accept`](../../../packages/hub/src/channels/notifications.ts#L76), [`registerGatewayNotices.briefing`](../../../packages/hub/src/channels/notifications.ts#L96), [`registerGatewayNotices.prefs`](../../../packages/hub/src/channels/notifications.ts#L101).

**Proof and durability boundaries.** [`alarm.withTransaction · registerGatewayNotices`](../../../packages/hub/src/channels/notifications.ts#L32).

**Contract literals.** [`kind=channel_notice`](../../../packages/hub/src/channels/notifications.ts#L35), [`kind=channel_notices_expire`](../../../packages/hub/src/channels/notifications.ts#L51), [`kind=external`](../../../packages/hub/src/channels/notifications.ts#L56).

**Errors.** [`Notice must come from the thread's current home`](../../../packages/hub/src/channels/notifications.ts#L79), [`Only the account home collects briefing notices`](../../../packages/hub/src/channels/notifications.ts#L98), [`Notification preferences must come from the account home`](../../../packages/hub/src/channels/notifications.ts#L103).

#### [packages/hub/src/channels/service.ts](../../../packages/hub/src/channels/service.ts)

Composes channel authority, chat, cards, notices, streams, provider callbacks, and durable jobs.

**Exports.** [`ChannelObjectBindings`](../../../packages/hub/src/channels/service.ts#L42) (interface), [`openChannelObject`](../../../packages/hub/src/channels/service.ts#L88) (function).

**Direct dependencies.** [`./webhook-directory.ts`](../../../packages/hub/src/channels/service.ts#L1), [`@hudson/protocol/hub`](../../../packages/hub/src/channels/service.ts#L2), [`@hudson/protocol/ids`](../../../packages/hub/src/channels/service.ts#L3), [`@hudson/shared/clock`](../../../packages/hub/src/channels/service.ts#L4), [`@hudson/shared/decisions`](../../../packages/hub/src/channels/service.ts#L5), [`@hudson/channels/gateway`](../../../packages/hub/src/channels/service.ts#L6), [`../worker-measurements.ts`](../../../packages/hub/src/channels/service.ts#L33), [`@hudson/channels/outbox`](../../../packages/hub/src/channels/service.ts#L34), [`@hudson/channels/streams`](../../../packages/hub/src/channels/service.ts#L35), [`@hudson/channels/notifications`](../../../packages/hub/src/channels/service.ts#L36), [`../events/github-channel-setup.ts`](../../../packages/hub/src/channels/service.ts#L37), [`./listeners.ts`](../../../packages/hub/src/channels/service.ts#L38), [`../alarm.ts`](../../../packages/hub/src/channels/service.ts#L39), [`./notifications.ts`](../../../packages/hub/src/channels/service.ts#L40).

**Declarations and members.** [`defaultNoticeDecide`](../../../packages/hub/src/channels/service.ts#L70), [`openChannelObject.scheduleIn`](../../../packages/hub/src/channels/service.ts#L100), [`openChannelObject.schedule`](../../../packages/hub/src/channels/service.ts#L109), [`openChannelObject.scheduleAdmin`](../../../packages/hub/src/channels/service.ts#L117), [`openChannelObject.invoke`](../../../packages/hub/src/channels/service.ts#L133), [`openChannelObject.ledgerState`](../../../packages/hub/src/channels/service.ts#L152), [`openChannelObject.schedule`](../../../packages/hub/src/channels/service.ts#L163), [`openChannelObject.abandoned`](../../../packages/hub/src/channels/service.ts#L164), [`openChannelObject.run`](../../../packages/hub/src/channels/service.ts#L173), [`openChannelObject.scheduleIn`](../../../packages/hub/src/channels/service.ts#L196), [`openChannelObject.forward`](../../../packages/hub/src/channels/service.ts#L205), [`openChannelObject.run`](../../../packages/hub/src/channels/service.ts#L210), [`openChannelObject.receive`](../../../packages/hub/src/channels/service.ts#L225), [`openChannelObject.nextPrune`](../../../packages/hub/src/channels/service.ts#L245), [`openChannelObject.armPrune`](../../../packages/hub/src/channels/service.ts#L254), [`openChannelObject.run`](../../../packages/hub/src/channels/service.ts#L261), [`openChannelObject.run`](../../../packages/hub/src/channels/service.ts#L271), [`openChannelObject.run`](../../../packages/hub/src/channels/service.ts#L275), [`openChannelObject.run`](../../../packages/hub/src/channels/service.ts#L281), [`openChannelObject.run`](../../../packages/hub/src/channels/service.ts#L288), [`openChannelObject.run`](../../../packages/hub/src/channels/service.ts#L294), [`openChannelObject.run`](../../../packages/hub/src/channels/service.ts#L361), [`openChannelObject.webhook`](../../../packages/hub/src/channels/service.ts#L388), [`openChannelObject.alarm`](../../../packages/hub/src/channels/service.ts#L394), [`openChannelObject.flushLedgerMetrics`](../../../packages/hub/src/channels/service.ts#L395).

**Proof and durability boundaries.** [`alarm.withTransaction · openChannelObject.scheduleIn`](../../../packages/hub/src/channels/service.ts#L101).

**Contract literals.** [`kind=channel_admin`](../../../packages/hub/src/channels/service.ts#L119), [`kind=external`](../../../packages/hub/src/channels/service.ts#L172), [`kind=channel_raw_forward`](../../../packages/hub/src/channels/service.ts#L200), [`kind=channel_outbound_prune`](../../../packages/hub/src/channels/service.ts#L257).

#### [packages/hub/src/channels/webhook-directory.ts](../../../packages/hub/src/channels/webhook-directory.ts)

Stores binding routes and reconciles publish/unpublish effects with a pending-projection index.

**Exports.** [`openWebhookDirectory`](../../../packages/hub/src/channels/webhook-directory.ts#L4) (function).

**Direct dependencies.** [`@hudson/shared/sql`](../../../packages/hub/src/channels/webhook-directory.ts#L1).

**Declarations and members.** [`Publish`](../../../packages/hub/src/channels/webhook-directory.ts#L3) (type), [`openWebhookDirectory.apply`](../../../packages/hub/src/channels/webhook-directory.ts#L10), [`openWebhookDirectory.flush`](../../../packages/hub/src/channels/webhook-directory.ts#L32), [`openWebhookDirectory.erase`](../../../packages/hub/src/channels/webhook-directory.ts#L64).

**Schema changes.** [`CREATE TABLE channel_webhook_routes`](../../../packages/hub/src/channels/webhook-directory.ts#L12), [`CREATE INDEX channel_webhook_routes_pending`](../../../packages/hub/src/channels/webhook-directory.ts#L15), [`CREATE TRIGGER channel_webhook_route_added`](../../../packages/hub/src/channels/webhook-directory.ts#L21), [`CREATE TRIGGER channel_webhook_route_removed`](../../../packages/hub/src/channels/webhook-directory.ts#L24).

#### [packages/hub/src/channels/workerd-socket.d.ts](../../../packages/hub/src/channels/workerd-socket.d.ts)

Declares the typed socket connection runtime shim.

**Exports.** [`connect`](../../../packages/hub/src/channels/workerd-socket.d.ts#L2).

**Direct dependencies.** [`@hudson/channels/attachments/edge`](../../../packages/hub/src/channels/workerd-socket.d.ts#L1).

#### [packages/hub/src/channels/workerd-socket.js](../../../packages/hub/src/channels/workerd-socket.js)

Re-exports the native workerd socket connection implementation.

**Re-exports.** [`connect`](../../../packages/hub/src/channels/workerd-socket.js#L1) from `cloudflare:sockets`.

### `packages/hub/src`

#### [packages/hub/src/commerce.ts](../../../packages/hub/src/commerce.ts)

Registers account commerce signing identities and renders public UCP and signature directory documents.

**Exports.** [`commerceMigrations`](../../../packages/hub/src/commerce.ts#L14), [`registerCommerceKey`](../../../packages/hub/src/commerce.ts#L25) (function), [`commercePublicDocument`](../../../packages/hub/src/commerce.ts#L114) (function), [`commercePublicRequest`](../../../packages/hub/src/commerce.ts#L139) (function).

**Direct dependencies.** [`@hudson/protocol/commerce`](../../../packages/hub/src/commerce.ts#L1), [`@hudson/protocol/canonical`](../../../packages/hub/src/commerce.ts#L6), [`@hudson/protocol/ids`](../../../packages/hub/src/commerce.ts#L7), [`@hudson/shared/ids`](../../../packages/hub/src/commerce.ts#L8), [`@hudson/shared/sql`](../../../packages/hub/src/commerce.ts#L9).

**Declarations and members.** [`version`](../../../packages/hub/src/commerce.ts#L11), [`root`](../../../packages/hub/src/commerce.ts#L12), [`shopify`](../../../packages/hub/src/commerce.ts#L13), [`profile`](../../../packages/hub/src/commerce.ts#L57) (function), [`PublicAccounts`](../../../packages/hub/src/commerce.ts#L136) (type), [`commerceMigrations.apply`](../../../packages/hub/src/commerce.ts#L17).

**Paths.** [`/specification/shopping/catalog/search/`](../../../packages/hub/src/commerce.ts#L67), [`/schemas/shopping/catalog_search.json`](../../../packages/hub/src/commerce.ts#L68), [`/specification/shopping/catalog/lookup/`](../../../packages/hub/src/commerce.ts#L74), [`/schemas/shopping/catalog_lookup.json`](../../../packages/hub/src/commerce.ts#L75), [`/specification/shopping/cart/`](../../../packages/hub/src/commerce.ts#L81), [`/schemas/shopping/cart.json`](../../../packages/hub/src/commerce.ts#L82), [`/specification/shopping/checkout/`](../../../packages/hub/src/commerce.ts#L88), [`/schemas/shopping/checkout.json`](../../../packages/hub/src/commerce.ts#L89), [`/global-catalog`](../../../packages/hub/src/commerce.ts#L95), [`/shopify_catalog_global.json`](../../../packages/hub/src/commerce.ts#L96), [`/storefront-catalog`](../../../packages/hub/src/commerce.ts#L103), [`/shopify_catalog.json`](../../../packages/hub/src/commerce.ts#L104), [`/.well-known/http-message-signatures-directory`](../../../packages/hub/src/commerce.ts#L146).

**Headers.** [`x-hudson-account`](../../../packages/hub/src/commerce.ts#L157).

**Schema changes.** [`CREATE TABLE commerce_identity`](../../../packages/hub/src/commerce.ts#L19).

**Contract literals.** [`name=ECDSA`](../../../packages/hub/src/commerce.ts#L36).

#### [packages/hub/src/connector-callback.ts](../../../packages/hub/src/connector-callback.ts)

Receives internal OAuth recipient lookup and sealed callback deposit.

**Exports.** [`handleConnectorCallbackInternal`](../../../packages/hub/src/connector-callback.ts#L22) (function).

**Direct dependencies.** [`@hudson/protocol/ids`](../../../packages/hub/src/connector-callback.ts#L1), [`@hudson/protocol/hub`](../../../packages/hub/src/connector-callback.ts#L2), [`@hudson/protocol/trust`](../../../packages/hub/src/connector-callback.ts#L3), [`./mail-delivery.ts`](../../../packages/hub/src/connector-callback.ts#L4).

**Declarations and members.** [`readBox`](../../../packages/hub/src/connector-callback.ts#L6) (function).

**Paths.** [`/internal/connector-callback/recipient`](../../../packages/hub/src/connector-callback.ts#L28), [`/internal/connector-callback`](../../../packages/hub/src/connector-callback.ts#L29).

#### [packages/hub/src/counters.ts](../../../packages/hub/src/counters.ts)

Allocates account-wide monotonic counters and supports transactional blocks for durable writes.

**Exports.** [`AccountCounterTransaction`](../../../packages/hub/src/counters.ts#L3) (interface), [`nextAccountCounter`](../../../packages/hub/src/counters.ts#L6) (function), [`counterBlockSize`](../../../packages/hub/src/counters.ts#L11), [`AccountCounter`](../../../packages/hub/src/counters.ts#L17) (`implements SqlExec`).

**Direct dependencies.** [`@hudson/shared/sql`](../../../packages/hub/src/counters.ts#L1).

**Declarations and members.** [`maxBase`](../../../packages/hub/src/counters.ts#L12), [`reserveBlock`](../../../packages/hub/src/counters.ts#L14), [`AccountCounter.#sql`](../../../packages/hub/src/counters.ts#L18), [`AccountCounter.#value`](../../../packages/hub/src/counters.ts#L19), [`AccountCounter.#ceiling`](../../../packages/hub/src/counters.ts#L20), [`AccountCounter.#tail`](../../../packages/hub/src/counters.ts#L21), [`AccountCounter.#native`](../../../packages/hub/src/counters.ts#L22), [`AccountCounter.constructor`](../../../packages/hub/src/counters.ts#L23), [`AccountCounter.nextInStorageTransaction`](../../../packages/hub/src/counters.ts#L27), [`AccountCounter.transaction`](../../../packages/hub/src/counters.ts#L54), [`AccountCounter.transaction.nextCounter`](../../../packages/hub/src/counters.ts#L63).

**Errors.** [`Account counter requires an account transaction`](../../../packages/hub/src/counters.ts#L8), [`Expected account SQLite storage`](../../../packages/hub/src/counters.ts#L28), [`Invalid counter floor`](../../../packages/hub/src/counters.ts#L30), [`Invalid stored counter ceiling`](../../../packages/hub/src/counters.ts#L34), [`Account counter exhausted`](../../../packages/hub/src/counters.ts#L44), [`Account counter transaction has ended`](../../../packages/hub/src/counters.ts#L64), [`Account counter transaction has ended`](../../../packages/hub/src/counters.ts#L80), [`Invalid counter floor`](../../../packages/hub/src/counters.ts#L82), [`Account counter exhausted`](../../../packages/hub/src/counters.ts#L85), [`Invalid stored counter ceiling`](../../../packages/hub/src/counters.ts#L94).

#### [packages/hub/src/custody-proof.ts](../../../packages/hub/src/custody-proof.ts)

Admits host/custodian signed placement proofs at the named account and scope.

**Exports.** [`custodyProofAddress`](../../../packages/hub/src/custody-proof.ts#L15) (function), [`recordCustodyProof`](../../../packages/hub/src/custody-proof.ts#L28) (function).

**Direct dependencies.** [`@hudson/protocol/arbiter`](../../../packages/hub/src/custody-proof.ts#L1), [`zod`](../../../packages/hub/src/custody-proof.ts#L2), [`@hudson/protocol/ids`](../../../packages/hub/src/custody-proof.ts#L3), [`./auth.ts`](../../../packages/hub/src/custody-proof.ts#L4), [`./host-authority.ts`](../../../packages/hub/src/custody-proof.ts#L5), [`./placement.ts`](../../../packages/hub/src/custody-proof.ts#L6), [`./request-body.ts`](../../../packages/hub/src/custody-proof.ts#L7).

**Declarations and members.** [`lostReport`](../../../packages/hub/src/custody-proof.ts#L9).

**Route expressions.** [`/^\/v1\/accounts\/([^/]+)\/placement\/(exports\|lost)\/([^/]+)$/u`](../../../packages/hub/src/custody-proof.ts#L16).

**Headers.** [`x-hudson-scope`](../../../packages/hub/src/custody-proof.ts#L44).

**Contract literals.** [`kind=host`](../../../packages/hub/src/custody-proof.ts#L68), [`kind=custodian`](../../../packages/hub/src/custody-proof.ts#L90).

#### [packages/hub/src/device-code.ts](../../../packages/hub/src/device-code.ts)

Owns typed enrollment attempt, inspect and admin-confirm state, atomic approval and polling.

**Exports.** [`initializeDeviceCodes`](../../../packages/hub/src/device-code.ts#L294) (function), [`handleDeviceCodeRequest`](../../../packages/hub/src/device-code.ts#L299) (function).

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../packages/hub/src/device-code.ts#L1), [`@hudson/protocol/crypto`](../../../packages/hub/src/device-code.ts#L2), [`@hudson/protocol/ids`](../../../packages/hub/src/device-code.ts#L3), [`@hudson/protocol/trust`](../../../packages/hub/src/device-code.ts#L4), [`@hudson/shared/clock`](../../../packages/hub/src/device-code.ts#L14), [`@hudson/shared/sql`](../../../packages/hub/src/device-code.ts#L15), [`./auth.ts`](../../../packages/hub/src/device-code.ts#L16), [`./membership.ts`](../../../packages/hub/src/device-code.ts#L17).

**Declarations and members.** [`settingText`](../../../packages/hub/src/device-code.ts#L19), [`attempts`](../../../packages/hub/src/device-code.ts#L21), [`identifier`](../../../packages/hub/src/device-code.ts#L22), [`headers`](../../../packages/hub/src/device-code.ts#L23), [`migrations`](../../../packages/hub/src/device-code.ts#L25), [`CodeContext`](../../../packages/hub/src/device-code.ts#L38) (interface), [`DeviceCodeRow`](../../../packages/hub/src/device-code.ts#L47) (interface), [`reply`](../../../packages/hub/src/device-code.ts#L59) (function), [`fail`](../../../packages/hub/src/device-code.ts#L62) (function), [`encode`](../../../packages/hub/src/device-code.ts#L65) (function), [`readHost`](../../../packages/hub/src/device-code.ts#L69) (function), [`enabled`](../../../packages/hub/src/device-code.ts#L84) (function), [`activeAdmin`](../../../packages/hub/src/device-code.ts#L88) (function), [`accessGuest`](../../../packages/hub/src/device-code.ts#L106) (function), [`start`](../../../packages/hub/src/device-code.ts#L118) (function), [`poll`](../../../packages/hub/src/device-code.ts#L155) (function), [`storedHost`](../../../packages/hub/src/device-code.ts#L183) (function), [`inspect`](../../../packages/hub/src/device-code.ts#L197) (function), [`StaleCode`](../../../packages/hub/src/device-code.ts#L232) (`extends Error`), [`approve`](../../../packages/hub/src/device-code.ts#L234) (function), [`migrations.apply`](../../../packages/hub/src/device-code.ts#L28).

**Route expressions.** [`/^\/v1\/accounts\/([^/]+)\/device-codes(?:\/([^/]+))?(?:\/(inspect\|approve\|poll))?$/u`](../../../packages/hub/src/device-code.ts#L305).

**Proof and durability boundaries.** [`constantTimeEqual · inspect`](../../../packages/hub/src/device-code.ts#L221), [`context.membership .appendGuarded · approve`](../../../packages/hub/src/device-code.ts#L258).

**Headers.** [`x-hudson-device-code-location`](../../../packages/hub/src/device-code.ts#L140).

**Schema changes.** [`CREATE TABLE IF NOT EXISTS device_codes`](../../../packages/hub/src/device-code.ts#L29).

**Contract literals.** [`state=pending`](../../../packages/hub/src/device-code.ts#L173), [`state=approved`](../../../packages/hub/src/device-code.ts#L176), [`kind=host`](../../../packages/hub/src/device-code.ts#L186), [`role=host`](../../../packages/hub/src/device-code.ts#L187), [`kind=device`](../../../packages/hub/src/device-code.ts#L262), [`kind=stale`](../../../packages/hub/src/device-code.ts#L285), [`error=conflict`](../../../packages/hub/src/device-code.ts#L289).

**Response and close literals.** [`invalid_dpop_proof 401`](../../../packages/hub/src/device-code.ts#L120), [`invalid 400`](../../../packages/hub/src/device-code.ts#L128), [`device_code_disabled 403`](../../../packages/hub/src/device-code.ts#L132), [`201`](../../../packages/hub/src/device-code.ts#L143), [`invalid_dpop_proof 401`](../../../packages/hub/src/device-code.ts#L163), [`device_code_disabled 403`](../../../packages/hub/src/device-code.ts#L165), [`not_found 404`](../../../packages/hub/src/device-code.ts#L171), [`expired_or_cancelled 410`](../../../packages/hub/src/device-code.ts#L172), [`202`](../../../packages/hub/src/device-code.ts#L173), [`not_authorised 403`](../../../packages/hub/src/device-code.ts#L211), [`device_code_disabled 403`](../../../packages/hub/src/device-code.ts#L212), [`not_found 404`](../../../packages/hub/src/device-code.ts#L214), [`expired_or_cancelled 410`](../../../packages/hub/src/device-code.ts#L216), [`invalid 400`](../../../packages/hub/src/device-code.ts#L218), [`incorrect_code 400`](../../../packages/hub/src/device-code.ts#L225), [`not_authorised 403`](../../../packages/hub/src/device-code.ts#L243), [`invalid 400`](../../../packages/hub/src/device-code.ts#L254), [`409`](../../../packages/hub/src/device-code.ts#L289), [`expired_or_cancelled 410`](../../../packages/hub/src/device-code.ts#L290), [`invalid 400`](../../../packages/hub/src/device-code.ts#L325), [`not_authorised 403`](../../../packages/hub/src/device-code.ts#L328), [`not_found 404`](../../../packages/hub/src/device-code.ts#L368).

#### [packages/hub/src/directory-authority.ts](../../../packages/hub/src/directory-authority.ts)

Applies directory publisher, placement and audience rules for host mirrors.

**Exports.** [`DirectoryPublisher`](../../../packages/hub/src/directory-authority.ts#L6) (interface), [`MirrorAudience`](../../../packages/hub/src/directory-authority.ts#L13) (type), [`mirrorIncludes`](../../../packages/hub/src/directory-authority.ts#L15) (function), [`directoryRecordOwner`](../../../packages/hub/src/directory-authority.ts#L32) (function).

**Direct dependencies.** [`@hudson/protocol/hub`](../../../packages/hub/src/directory-authority.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/directory-authority.ts#L2), [`@hudson/protocol/trust`](../../../packages/hub/src/directory-authority.ts#L3), [`@hudson/shared/sql`](../../../packages/hub/src/directory-authority.ts#L4), [`./directory.ts`](../../../packages/hub/src/directory-authority.ts#L5).

**Declarations and members.** [`Dependent`](../../../packages/hub/src/directory-authority.ts#L22) (interface).

#### [packages/hub/src/directory-subscriptions.ts](../../../packages/hub/src/directory-subscriptions.ts)

Tracks live directory watchers and forwards already encoded DIR_LIVE records after fencing.

**Exports.** [`watchesDirectory`](../../../packages/hub/src/directory-subscriptions.ts#L9) (function), [`directoryWatchers`](../../../packages/hub/src/directory-subscriptions.ts#L13) (function), [`changedDirectoryWatchers`](../../../packages/hub/src/directory-subscriptions.ts#L28) (function), [`relayDirectoryLive`](../../../packages/hub/src/directory-subscriptions.ts#L34) (function).

**Direct dependencies.** [`@hudson/protocol/hub`](../../../packages/hub/src/directory-subscriptions.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/directory-subscriptions.ts#L2), [`@hudson/protocol/ssp`](../../../packages/hub/src/directory-subscriptions.ts#L3), [`@hudson/shared/sql`](../../../packages/hub/src/directory-subscriptions.ts#L4).

**Declarations and members.** [`Subscription`](../../../packages/hub/src/directory-subscriptions.ts#L6) (type), [`Watchers`](../../../packages/hub/src/directory-subscriptions.ts#L7) (type).

**Contract literals.** [`kind=WATCHERS`](../../../packages/hub/src/directory-subscriptions.ts#L25).

#### [packages/hub/src/directory.ts](../../../packages/hub/src/directory.ts)

Stores sealed directory shells, revisions, snapshots, deltas, pages, badges and tombstones.

**Exports.** [`directoryExpirySweep`](../../../packages/hub/src/directory.ts#L18), [`directoryMigrations`](../../../packages/hub/src/directory.ts#L21), [`DirectoryPlacement`](../../../packages/hub/src/directory.ts#L155) (interface), [`DirectoryBindings`](../../../packages/hub/src/directory.ts#L159) (interface), [`AccountDirectory`](../../../packages/hub/src/directory.ts#L173) (class).

**Direct dependencies.** [`@hudson/protocol/hub`](../../../packages/hub/src/directory.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/directory.ts#L7), [`@hudson/protocol/version`](../../../packages/hub/src/directory.ts#L8), [`@hudson/shared/clock`](../../../packages/hub/src/directory.ts#L9), [`@hudson/shared/sql`](../../../packages/hub/src/directory.ts#L10), [`./directory-authority.ts`](../../../packages/hub/src/directory.ts#L12).

**Declarations and members.** [`tombstoneLifetimeMs`](../../../packages/hub/src/directory.ts#L19), [`IndexRow`](../../../packages/hub/src/directory.ts#L44) (interface), [`CipherRow`](../../../packages/hub/src/directory.ts#L56) (interface), [`shellRecord`](../../../packages/hub/src/directory.ts#L63) (function), [`indexFields`](../../../packages/hub/src/directory.ts#L78), [`Put`](../../../packages/hub/src/directory.ts#L80) (type), [`Sub`](../../../packages/hub/src/directory.ts#L81) (type), [`Page`](../../../packages/hub/src/directory.ts#L82) (type), [`Snapshot`](../../../packages/hub/src/directory.ts#L83) (type), [`StaleOwner`](../../../packages/hub/src/directory.ts#L84) (interface), [`Index`](../../../packages/hub/src/directory.ts#L92) (interface), [`countEpoch`](../../../packages/hub/src/directory.ts#L100) (function), [`heldEpochs`](../../../packages/hub/src/directory.ts#L106) (function), [`directoryChanges`](../../../packages/hub/src/directory.ts#L111) (function), [`byPage`](../../../packages/hub/src/directory.ts#L116) (function), [`rowId`](../../../packages/hub/src/directory.ts#L122) (function), [`attention`](../../../packages/hub/src/directory.ts#L125) (function), [`shellReadBatchSize`](../../../packages/hub/src/directory.ts#L128), [`readShells`](../../../packages/hub/src/directory.ts#L129) (function), [`AccountDirectory.#sql`](../../../packages/hub/src/directory.ts#L174), [`AccountDirectory.#clock`](../../../packages/hub/src/directory.ts#L175), [`AccountDirectory.#bindings`](../../../packages/hub/src/directory.ts#L176), [`AccountDirectory.#index`](../../../packages/hub/src/directory.ts#L177), [`AccountDirectory.#serial`](../../../packages/hub/src/directory.ts#L178), [`AccountDirectory.constructor`](../../../packages/hub/src/directory.ts#L179), [`AccountDirectory.invalidateArchiveImport`](../../../packages/hub/src/directory.ts#L184), [`AccountDirectory.initialize`](../../../packages/hub/src/directory.ts#L187), [`AccountDirectory.#run`](../../../packages/hub/src/directory.ts#L191), [`AccountDirectory.#load`](../../../packages/hub/src/directory.ts#L199), [`AccountDirectory.put`](../../../packages/hub/src/directory.ts#L225), [`AccountDirectory.hasTombstones`](../../../packages/hub/src/directory.ts#L392), [`AccountDirectory.sweepTombstones`](../../../packages/hub/src/directory.ts#L401), [`AccountDirectory.recordKeeperLoss`](../../../packages/hub/src/directory.ts#L428), [`AccountDirectory.badgeInTransaction`](../../../packages/hub/src/directory.ts#L454), [`AccountDirectory.badge`](../../../packages/hub/src/directory.ts#L457), [`AccountDirectory.subscribe`](../../../packages/hub/src/directory.ts#L465), [`AccountDirectory.page`](../../../packages/hub/src/directory.ts#L532), [`directoryMigrations.apply`](../../../packages/hub/src/directory.ts#L24), [`directoryMigrations.apply`](../../../packages/hub/src/directory.ts#L38), [`AccountDirectory.put.mirrorChanges`](../../../packages/hub/src/directory.ts#L374).

**Schema changes.** [`CREATE TABLE IF NOT EXISTS meta`](../../../packages/hub/src/directory.ts#L26), [`CREATE TABLE IF NOT EXISTS placement`](../../../packages/hub/src/directory.ts#L29), [`CREATE TABLE IF NOT EXISTS shells`](../../../packages/hub/src/directory.ts#L32), [`ALTER TABLE shells`](../../../packages/hub/src/directory.ts#L39).

**Contract literals.** [`kind=DIR_CHANGES`](../../../packages/hub/src/directory.ts#L113), [`kind=DIR_CHANGES_WITH_EPOCHS`](../../../packages/hub/src/directory.ts#L114), [`code=forbidden`](../../../packages/hub/src/directory.ts#L276), [`code=stale_owner`](../../../packages/hub/src/directory.ts#L288), [`kind=DIR_ACK`](../../../packages/hub/src/directory.ts#L379), [`kind=DIR_SNAPSHOT`](../../../packages/hub/src/directory.ts#L506), [`kind=DIR_PAGE_REPLY`](../../../packages/hub/src/directory.ts#L560).

**Errors.** [`Directory index and storage disagree`](../../../packages/hub/src/directory.ts#L150).

#### [packages/hub/src/event-bindings.ts](../../../packages/hub/src/event-bindings.ts)

Composes account ingress, blob/crypto stores, host offer/drain, shard config and provider setup.

**Exports.** [`stagePlacementEvents`](../../../packages/hub/src/event-bindings.ts#L57) (function), [`AccountEventPorts`](../../../packages/hub/src/event-bindings.ts#L70) (interface), [`createAccountEventIngress`](../../../packages/hub/src/event-bindings.ts#L107) (function).

**Re-exports.** [`type EventBucket, type EventNamespace, eventSecretKey, IngestShard`](../../../packages/hub/src/event-bindings.ts#L50) from `./event-shard.ts`.

**Direct dependencies.** [`./ingress/email-routes.ts`](../../../packages/hub/src/event-bindings.ts#L1), [`zod`](../../../packages/hub/src/event-bindings.ts#L2), [`./events/enrolled-control.ts`](../../../packages/hub/src/event-bindings.ts#L3), [`./ingress/github-deployment.ts`](../../../packages/hub/src/event-bindings.ts#L4), [`./ingress/github-provider.ts`](../../../packages/hub/src/event-bindings.ts#L5), [`./channel-location.ts`](../../../packages/hub/src/event-bindings.ts#L6), [`@hudson/events/wire`](../../../packages/hub/src/event-bindings.ts#L7), [`@hudson/protocol/events`](../../../packages/hub/src/event-bindings.ts#L8), [`@hudson/protocol/hub`](../../../packages/hub/src/event-bindings.ts#L9), [`@hudson/protocol/ids`](../../../packages/hub/src/event-bindings.ts#L15), [`@hudson/protocol/trust`](../../../packages/hub/src/event-bindings.ts#L16), [`@hudson/shared/clock`](../../../packages/hub/src/event-bindings.ts#L17), [`@hudson/shared/ids`](../../../packages/hub/src/event-bindings.ts#L18), [`@hudson/shared/sql`](../../../packages/hub/src/event-bindings.ts#L19), [`./alarm.ts`](../../../packages/hub/src/event-bindings.ts#L20), [`./auth.ts`](../../../packages/hub/src/event-bindings.ts#L21), [`./counters.ts`](../../../packages/hub/src/event-bindings.ts#L22), [`./event-shard.ts`](../../../packages/hub/src/event-bindings.ts#L23), [`./events/index.ts`](../../../packages/hub/src/event-bindings.ts#L32), [`./events/maintenance.ts`](../../../packages/hub/src/event-bindings.ts#L44), [`./events/storage.ts`](../../../packages/hub/src/event-bindings.ts#L45), [`./ingress/hook.ts`](../../../packages/hub/src/event-bindings.ts#L46), [`./ingress/route.ts`](../../../packages/hub/src/event-bindings.ts#L47), [`./placement-delivery.ts`](../../../packages/hub/src/event-bindings.ts#L48).

**Declarations and members.** [`WireBody`](../../../packages/hub/src/event-bindings.ts#L89) (type), [`Delivery`](../../../packages/hub/src/event-bindings.ts#L90) (interface), [`emailDelivery`](../../../packages/hub/src/event-bindings.ts#L98), [`createAccountEventIngress.inboundKey`](../../../packages/hub/src/event-bindings.ts#L159), [`createAccountEventIngress.syncShard`](../../../packages/hub/src/event-bindings.ts#L176), [`createAccountEventIngress.run`](../../../packages/hub/src/event-bindings.ts#L220), [`createAccountEventIngress.refreshShards`](../../../packages/hub/src/event-bindings.ts#L225), [`createAccountEventIngress.run`](../../../packages/hub/src/event-bindings.ts#L250), [`createAccountEventIngress.github`](../../../packages/hub/src/event-bindings.ts#L260), [`createAccountEventIngress.github.fetch`](../../../packages/hub/src/event-bindings.ts#L274), [`createAccountEventIngress.sentinel`](../../../packages/hub/src/event-bindings.ts#L281), [`createAccountEventIngress.shardHealth`](../../../packages/hub/src/event-bindings.ts#L294), [`createAccountEventIngress.githubComment`](../../../packages/hub/src/event-bindings.ts#L304), [`createAccountEventIngress.nextSequence`](../../../packages/hub/src/event-bindings.ts#L307), [`createAccountEventIngress.sourceMetric`](../../../packages/hub/src/event-bindings.ts#L314), [`createAccountEventIngress.changeWatchNudge`](../../../packages/hub/src/event-bindings.ts#L323), [`createAccountEventIngress.connected`](../../../packages/hub/src/event-bindings.ts#L340), [`createAccountEventIngress.newEventId`](../../../packages/hub/src/event-bindings.ts#L342), [`createAccountEventIngress.connected`](../../../packages/hub/src/event-bindings.ts#L347), [`createAccountEventIngress.newEventId`](../../../packages/hub/src/event-bindings.ts#L349), [`createAccountEventIngress.enrolledControl`](../../../packages/hub/src/event-bindings.ts#L366), [`createAccountEventIngress.internal`](../../../packages/hub/src/event-bindings.ts#L386), [`createAccountEventIngress.control`](../../../packages/hub/src/event-bindings.ts#L469), [`createAccountEventIngress.drain`](../../../packages/hub/src/event-bindings.ts#L525), [`createAccountEventIngress.disconnected`](../../../packages/hub/src/event-bindings.ts#L530), [`createAccountEventIngress.acceptShard`](../../../packages/hub/src/event-bindings.ts#L533).

**Contract literals.** [`name=ECDH`](../../../packages/hub/src/event-bindings.ts#L168), [`method=POST`](../../../packages/hub/src/event-bindings.ts#L193), [`kind=external`](../../../packages/hub/src/event-bindings.ts#L219), [`kind=owned`](../../../packages/hub/src/event-bindings.ts#L325), [`name=ECDSA`](../../../packages/hub/src/event-bindings.ts#L498).

**Errors.** [`Shard configuration unavailable`](../../../packages/hub/src/event-bindings.ts#L222).

#### [packages/hub/src/event-shard.ts](../../../packages/hub/src/event-shard.ts)

Derives event keys, prepares shard snapshots, admits replica revisions and multiplexes shard/mail-route objects.

**Exports.** [`EventBucket`](../../../packages/hub/src/event-shard.ts#L17) (type), [`EventNamespace`](../../../packages/hub/src/event-shard.ts#L18) (interface), [`eventSecretKey`](../../../packages/hub/src/event-shard.ts#L21) (function), [`eventBlobBindings`](../../../packages/hub/src/event-shard.ts#L45) (function), [`shardConfigurationMigrations`](../../../packages/hub/src/event-shard.ts#L91), [`ShardInbound`](../../../packages/hub/src/event-shard.ts#L160) (interface), [`prepareShardSnapshot`](../../../packages/hub/src/event-shard.ts#L175) (function), [`IngestShard`](../../../packages/hub/src/event-shard.ts#L432) (class).

**Direct dependencies.** [`@hudson/events/wire`](../../../packages/hub/src/event-shard.ts#L1), [`@hudson/protocol/canonical`](../../../packages/hub/src/event-shard.ts#L2), [`@hudson/protocol/ids`](../../../packages/hub/src/event-shard.ts#L3), [`@hudson/shared/clock`](../../../packages/hub/src/event-shard.ts#L4), [`@hudson/shared/ids`](../../../packages/hub/src/event-shard.ts#L5), [`@hudson/shared/sql`](../../../packages/hub/src/event-shard.ts#L6), [`./alarm.ts`](../../../packages/hub/src/event-shard.ts#L7), [`./events/index.ts`](../../../packages/hub/src/event-shard.ts#L8), [`./events/storage.ts`](../../../packages/hub/src/event-shard.ts#L14), [`./ingress/email-routes.ts`](../../../packages/hub/src/event-shard.ts#L15), [`./ingress/route.ts`](../../../packages/hub/src/event-shard.ts#L16).

**Declarations and members.** [`HookState`](../../../packages/hub/src/event-shard.ts#L164) (type), [`ShardSnapshot`](../../../packages/hub/src/event-shard.ts#L165) (interface), [`ObjectState`](../../../packages/hub/src/event-shard.ts#L218) (type), [`Environment`](../../../packages/hub/src/event-shard.ts#L223) (type), [`replicaMigrations`](../../../packages/hub/src/event-shard.ts#L228), [`sqlValue`](../../../packages/hub/src/event-shard.ts#L238) (function), [`writeRecord`](../../../packages/hub/src/event-shard.ts#L249) (function), [`IngestReplica`](../../../packages/hub/src/event-shard.ts#L261) (class), [`IngestReplica.#db`](../../../packages/hub/src/event-shard.ts#L262), [`IngestReplica.#ready`](../../../packages/hub/src/event-shard.ts#L263), [`IngestReplica.#account`](../../../packages/hub/src/event-shard.ts#L267), [`IngestReplica.#hook`](../../../packages/hub/src/event-shard.ts#L268), [`IngestReplica.constructor`](../../../packages/hub/src/event-shard.ts#L269), [`IngestReplica.fetch`](../../../packages/hub/src/event-shard.ts#L356), [`IngestReplica.alarm`](../../../packages/hub/src/event-shard.ts#L427), [`IngestShard.#actor`](../../../packages/hub/src/event-shard.ts#L433), [`IngestShard.constructor`](../../../packages/hub/src/event-shard.ts#L435), [`IngestShard.fetch`](../../../packages/hub/src/event-shard.ts#L447), [`IngestShard.alarm`](../../../packages/hub/src/event-shard.ts#L451), [`eventBlobBindings.storedName`](../../../packages/hub/src/event-shard.ts#L55), [`eventBlobBindings.readStaged`](../../../packages/hub/src/event-shard.ts#L62), [`eventBlobBindings.putSealed`](../../../packages/hub/src/event-shard.ts#L67), [`eventBlobBindings.read`](../../../packages/hub/src/event-shard.ts#L77), [`eventBlobBindings.remove`](../../../packages/hub/src/event-shard.ts#L82), [`shardConfigurationMigrations.apply`](../../../packages/hub/src/event-shard.ts#L94), [`shardConfigurationMigrations.apply`](../../../packages/hub/src/event-shard.ts#L111), [`replicaMigrations.apply`](../../../packages/hub/src/event-shard.ts#L231), [`IngestReplica.constructor.authority`](../../../packages/hub/src/event-shard.ts#L310), [`IngestReplica.constructor.inboundKey`](../../../packages/hub/src/event-shard.ts#L311), [`IngestReplica.constructor.home`](../../../packages/hub/src/event-shard.ts#L331), [`IngestReplica.constructor.connected`](../../../packages/hub/src/event-shard.ts#L335), [`IngestReplica.constructor.pending`](../../../packages/hub/src/event-shard.ts#L336), [`IngestReplica.constructor.newEventId`](../../../packages/hub/src/event-shard.ts#L339), [`IngestReplica.constructor.newRequestId`](../../../packages/hub/src/event-shard.ts#L340), [`IngestReplica.constructor.flush`](../../../packages/hub/src/event-shard.ts#L341).

**Paths.** [`/sync`](../../../packages/hub/src/event-shard.ts#L359), [`/config`](../../../packages/hub/src/event-shard.ts#L417), [`/deliver`](../../../packages/hub/src/event-shard.ts#L423), [`/health`](../../../packages/hub/src/event-shard.ts#L423).

**Proof and durability boundaries.** [`state.blockConcurrencyWhile · IngestReplica.constructor`](../../../packages/hub/src/event-shard.ts#L280).

**Headers.** [`x-hudson-account`](../../../packages/hub/src/event-shard.ts#L345), [`x-hudson-shard-route`](../../../packages/hub/src/event-shard.ts#L415).

**Schema changes.** [`CREATE TABLE event_shard_routes`](../../../packages/hub/src/event-shard.ts#L96), [`CREATE TRIGGER event_shard_registered`](../../../packages/hub/src/event-shard.ts#L102), [`CREATE TRIGGER event_shard_revised`](../../../packages/hub/src/event-shard.ts#L105), [`CREATE TRIGGER event_shard_`](../../../packages/hub/src/event-shard.ts#L119), [`CREATE TRIGGER event_shard_key_insert`](../../../packages/hub/src/event-shard.ts#L124), [`CREATE TRIGGER event_shard_key_status`](../../../packages/hub/src/event-shard.ts#L127), [`CREATE TRIGGER event_shard_chief_insert`](../../../packages/hub/src/event-shard.ts#L130), [`CREATE TRIGGER event_shard_chief_update`](../../../packages/hub/src/event-shard.ts#L133), [`CREATE TRIGGER event_shard_chief_delete`](../../../packages/hub/src/event-shard.ts#L136), [`CREATE TABLE shard_config`](../../../packages/hub/src/event-shard.ts#L233).

**Contract literals.** [`name=HKDF`](../../../packages/hub/src/event-shard.ts#L33), [`name=AES-GCM`](../../../packages/hub/src/event-shard.ts#L39), [`name=ECDH`](../../../packages/hub/src/event-shard.ts#L323), [`method=POST`](../../../packages/hub/src/event-shard.ts#L344).

**Errors.** [`Invalid hook deployment key`](../../../packages/hub/src/event-shard.ts#L29), [`Invalid account event payload key`](../../../packages/hub/src/event-shard.ts#L58), [`No ingress blob storage`](../../../packages/hub/src/event-shard.ts#L64), [`No event blob storage`](../../../packages/hub/src/event-shard.ts#L69), [`Missing event shard route`](../../../packages/hub/src/event-shard.ts#L189), [`Unsupported event configuration field`](../../../packages/hub/src/event-shard.ts#L247), [`Missing shard hook configuration`](../../../packages/hub/src/event-shard.ts#L254), [`Missing shard inbound key`](../../../packages/hub/src/event-shard.ts#L314), [`Event shard has no host sockets`](../../../packages/hub/src/event-shard.ts#L337), [`'Uncommitted shard flush ${response.status}'`](../../../packages/hub/src/event-shard.ts#L350), [`Invalid shard binding scope`](../../../packages/hub/src/event-shard.ts#L385).

### `packages/hub/src/events`

#### [packages/hub/src/events/enrolled-control.ts](../../../packages/hub/src/events/enrolled-control.ts)

Dispatches authenticated host hook mint, route, shared configuration, observation and apply commands.

**Exports.** [`enrolledHookControl`](../../../packages/hub/src/events/enrolled-control.ts#L8) (function).

**Direct dependencies.** [`@hudson/protocol/events`](../../../packages/hub/src/events/enrolled-control.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/events/enrolled-control.ts#L2), [`../ingress/token.ts`](../../../packages/hub/src/events/enrolled-control.ts#L3), [`../auth.ts`](../../../packages/hub/src/events/enrolled-control.ts#L4), [`./storage.ts`](../../../packages/hub/src/events/enrolled-control.ts#L5).

**Declarations and members.** [`Home`](../../../packages/hub/src/events/enrolled-control.ts#L7) (type).

**Paths.** [`/h/`](../../../packages/hub/src/events/enrolled-control.ts#L49).

**Switch cases.** [`mint`](../../../packages/hub/src/events/enrolled-control.ts#L35), [`route`](../../../packages/hub/src/events/enrolled-control.ts#L55), [`shared`](../../../packages/hub/src/events/enrolled-control.ts#L76), [`observe`](../../../packages/hub/src/events/enrolled-control.ts#L84), [`apply`](../../../packages/hub/src/events/enrolled-control.ts#L94).

#### [packages/hub/src/events/github-app.ts](../../../packages/hub/src/events/github-app.ts)

Owns GitHub App registration, encrypted credentials, installation authorization and reconciliation tokens.

**Exports.** [`GithubAppBindings`](../../../packages/hub/src/events/github-app.ts#L27) (interface), [`importGithubAppKey`](../../../packages/hub/src/events/github-app.ts#L71) (function), [`githubInstallation`](../../../packages/hub/src/events/github-app.ts#L106) (function), [`GithubDeploymentApp`](../../../packages/hub/src/events/github-app.ts#L164) (class), [`githubReconciliationToken`](../../../packages/hub/src/events/github-app.ts#L565) (function).

**Direct dependencies.** [`@hudson/events/sources`](../../../packages/hub/src/events/github-app.ts#L1), [`@hudson/protocol/canonical`](../../../packages/hub/src/events/github-app.ts#L2), [`@hudson/protocol/crypto`](../../../packages/hub/src/events/github-app.ts#L3), [`@hudson/protocol/ids`](../../../packages/hub/src/events/github-app.ts#L4), [`@hudson/protocol/trust/seal`](../../../packages/hub/src/events/github-app.ts#L5), [`@hudson/shared/ids`](../../../packages/hub/src/events/github-app.ts#L6), [`../ingress/hook.ts`](../../../packages/hub/src/events/github-app.ts#L7), [`./hooks-sentinel.ts`](../../../packages/hub/src/events/github-app.ts#L8), [`./github-channel-setup.ts`](../../../packages/hub/src/events/github-app.ts#L9), [`./hooks.ts`](../../../packages/hub/src/events/github-app.ts#L10), [`./sentinel.ts`](../../../packages/hub/src/events/github-app.ts#L11), [`./storage.ts`](../../../packages/hub/src/events/github-app.ts#L12).

**Declarations and members.** [`Manifest`](../../../packages/hub/src/events/github-app.ts#L14) (type), [`Row`](../../../packages/hub/src/events/github-app.ts#L15) (type), [`encoder`](../../../packages/hub/src/events/github-app.ts#L56), [`decoder`](../../../packages/hub/src/events/github-app.ts#L57), [`html`](../../../packages/hub/src/events/github-app.ts#L58) (function), [`tag`](../../../packages/hub/src/events/github-app.ts#L61) (function), [`numberId`](../../../packages/hub/src/events/github-app.ts#L101) (function), [`routeError`](../../../packages/hub/src/events/github-app.ts#L152) (function), [`go`](../../../packages/hub/src/events/github-app.ts#L158) (function), [`GithubDeploymentApp.#ports`](../../../packages/hub/src/events/github-app.ts#L165), [`GithubDeploymentApp.#db`](../../../packages/hub/src/events/github-app.ts#L166), [`GithubDeploymentApp.constructor`](../../../packages/hub/src/events/github-app.ts#L167), [`GithubDeploymentApp.row`](../../../packages/hub/src/events/github-app.ts#L171), [`GithubDeploymentApp.aad`](../../../packages/hub/src/events/github-app.ts#L178), [`GithubDeploymentApp.seal`](../../../packages/hub/src/events/github-app.ts#L185), [`GithubDeploymentApp.open`](../../../packages/hub/src/events/github-app.ts#L193), [`GithubDeploymentApp.api`](../../../packages/hub/src/events/github-app.ts#L206), [`GithubDeploymentApp.registration`](../../../packages/hub/src/events/github-app.ts#L233), [`GithubDeploymentApp.installUrl`](../../../packages/hub/src/events/github-app.ts#L280), [`GithubDeploymentApp.credentials`](../../../packages/hub/src/events/github-app.ts#L303), [`GithubDeploymentApp.privateKey`](../../../packages/hub/src/events/github-app.ts#L315), [`GithubDeploymentApp.activate`](../../../packages/hub/src/events/github-app.ts#L320), [`GithubDeploymentApp.registrationReady`](../../../packages/hub/src/events/github-app.ts#L335), [`GithubDeploymentApp.handle`](../../../packages/hub/src/events/github-app.ts#L353).

**Paths.** [`/user/installations/`](../../../packages/hub/src/events/github-app.ts#L502), [`/repositories?per_page=1`](../../../packages/hub/src/events/github-app.ts#L502), [`/user`](../../../packages/hub/src/events/github-app.ts#L507).

**Proof and durability boundaries.** [`sealObject · GithubDeploymentApp.seal`](../../../packages/hub/src/events/github-app.ts#L188), [`openObject · GithubDeploymentApp.open`](../../../packages/hub/src/events/github-app.ts#L194), [`openObject · githubReconciliationToken`](../../../packages/hub/src/events/github-app.ts#L586).

**Headers.** [`x-github-api-version`](../../../packages/hub/src/events/github-app.ts#L122), [`x-github-api-version`](../../../packages/hub/src/events/github-app.ts#L215).

**Contract literals.** [`name=RSASSA-PKCS1-v1_5`](../../../packages/hub/src/events/github-app.ts#L93), [`method=POST`](../../../packages/hub/src/events/github-app.ts#L475), [`state=installed`](../../../packages/hub/src/events/github-app.ts#L559).

**Errors.** [`GitHub returned an unrecognized App key`](../../../packages/hub/src/events/github-app.ts#L76), [`GitHub returned an invalid identifier`](../../../packages/hub/src/events/github-app.ts#L104), [`GitHub installation verification temporarily unavailable`](../../../packages/hub/src/events/github-app.ts#L136), [`GitHub installation response exceeded its limit`](../../../packages/hub/src/events/github-app.ts#L140), [`'GitHub App request returned HTTP ${r.status}'`](../../../packages/hub/src/events/github-app.ts#L223), [`GitHub App response exceeded 64 KiB`](../../../packages/hub/src/events/github-app.ts#L226), [`GitHub App account mismatch`](../../../packages/hub/src/events/github-app.ts#L247), [`GitHub manifest unavailable`](../../../packages/hub/src/events/github-app.ts#L264), [`GitHub App has no slug`](../../../packages/hub/src/events/github-app.ts#L281), [`GitHub App credentials unavailable`](../../../packages/hub/src/events/github-app.ts#L304), [`Invalid stored GitHub App credentials`](../../../packages/hub/src/events/github-app.ts#L307), [`Unknown GitHub App hook`](../../../packages/hub/src/events/github-app.ts#L317), [`GitHub App registration incomplete`](../../../packages/hub/src/events/github-app.ts#L322), [`GitHub App conversion returned incomplete credentials`](../../../packages/hub/src/events/github-app.ts#L388), [`Unknown GitHub App hook`](../../../packages/hub/src/events/github-app.ts#L580).

**Response and close literals.** [`GitHub reconciliation is awaiting registration 503`](../../../packages/hub/src/events/github-app.ts#L344), [`Use GET 405`](../../../packages/hub/src/events/github-app.ts#L355), [`GitHub App setup requires the deployment owner 403`](../../../packages/hub/src/events/github-app.ts#L357), [`GitHub App authorization state is invalid 403`](../../../packages/hub/src/events/github-app.ts#L366), [`GitHub manifest authorization expired 410`](../../../packages/hub/src/events/github-app.ts#L370), [`Missing GitHub App conversion code 400`](../../../packages/hub/src/events/github-app.ts#L373), [`GitHub manifest changed 409`](../../../packages/hub/src/events/github-app.ts#L409), [`Missing GitHub installation 400`](../../../packages/hub/src/events/github-app.ts#L416), [`GitHub channel authorization expired or changed 403`](../../../packages/hub/src/events/github-app.ts#L437), [`Installation does not belong to the active GitHub App 409`](../../../packages/hub/src/events/github-app.ts#L456), [`GitHub user authorization required 403`](../../../packages/hub/src/events/github-app.ts#L471), [`GitHub user authorization failed 403`](../../../packages/hub/src/events/github-app.ts#L489), [`GitHub user identity required 403`](../../../packages/hub/src/events/github-app.ts#L510), [`GitHub channel authorization already in progress 409`](../../../packages/hub/src/events/github-app.ts#L518).

#### [packages/hub/src/events/github-channel-setup.ts](../../../packages/hub/src/events/github-channel-setup.ts)

Binds GitHub installation and provider account identity to channel enrollment.

**Exports.** [`githubChannelSetup`](../../../packages/hub/src/events/github-channel-setup.ts#L30) (function), [`GithubOwnerConnection`](../../../packages/hub/src/events/github-channel-setup.ts#L100) (type), [`githubOwnerLink`](../../../packages/hub/src/events/github-channel-setup.ts#L109) (function).

**Direct dependencies.** [`@hudson/channels/gateway`](../../../packages/hub/src/events/github-channel-setup.ts#L1), [`@hudson/channels/outbox`](../../../packages/hub/src/events/github-channel-setup.ts#L7), [`@hudson/protocol/ids`](../../../packages/hub/src/events/github-channel-setup.ts#L8), [`@hudson/shared/ids`](../../../packages/hub/src/events/github-channel-setup.ts#L9), [`@hudson/shared/sql`](../../../packages/hub/src/events/github-channel-setup.ts#L10), [`./github-app.ts`](../../../packages/hub/src/events/github-channel-setup.ts#L12).

**Declarations and members.** [`readDestination`](../../../packages/hub/src/events/github-channel-setup.ts#L14) (function).

**Contract literals.** [`kind=stored`](../../../packages/hub/src/events/github-channel-setup.ts#L71), [`kind=stored`](../../../packages/hub/src/events/github-channel-setup.ts#L168).

**Errors.** [`Invalid GitHub reply receipt`](../../../packages/hub/src/events/github-channel-setup.ts#L23), [`GitHub test delivery request conflict`](../../../packages/hub/src/events/github-channel-setup.ts#L82), [`GitHub issue reply awaits delivery`](../../../packages/hub/src/events/github-channel-setup.ts#L95), [`GitHub channel account changed`](../../../packages/hub/src/events/github-channel-setup.ts#L117), [`Expected a GitHub channel binding`](../../../packages/hub/src/events/github-channel-setup.ts#L124), [`GitHub channel removed`](../../../packages/hub/src/events/github-channel-setup.ts#L142), [`GitHub channel installation changed`](../../../packages/hub/src/events/github-channel-setup.ts#L154), [`Conflicting GitHub channel link receipt`](../../../packages/hub/src/events/github-channel-setup.ts#L171).

#### [packages/hub/src/events/github-channel.ts](../../../packages/hub/src/events/github-channel.ts)

Verifies owner-mention routing and persists a provider comment outbox with durable send recovery.

**Exports.** [`GithubCommentSink`](../../../packages/hub/src/events/github-channel.ts#L9) (type), [`ownerGithubMention`](../../../packages/hub/src/events/github-channel.ts#L17) (function), [`GithubChannelOutbox`](../../../packages/hub/src/events/github-channel.ts#L34) (class).

**Direct dependencies.** [`@hudson/events/sources`](../../../packages/hub/src/events/github-channel.ts#L1), [`@hudson/events/wire`](../../../packages/hub/src/events/github-channel.ts#L2), [`@hudson/protocol/canonical`](../../../packages/hub/src/events/github-channel.ts#L3), [`@hudson/protocol/ids`](../../../packages/hub/src/events/github-channel.ts#L4), [`@hudson/protocol/trust/seal`](../../../packages/hub/src/events/github-channel.ts#L5), [`./storage.ts`](../../../packages/hub/src/events/github-channel.ts#L6).

**Declarations and members.** [`Envelope`](../../../packages/hub/src/events/github-channel.ts#L8) (type), [`record`](../../../packages/hub/src/events/github-channel.ts#L14) (function), [`GithubChannelOutbox.constructor`](../../../packages/hub/src/events/github-channel.ts#L35), [`GithubChannelOutbox.db`](../../../packages/hub/src/events/github-channel.ts#L46), [`GithubChannelOutbox.key`](../../../packages/hub/src/events/github-channel.ts#L47), [`GithubChannelOutbox.account`](../../../packages/hub/src/events/github-channel.ts#L48), [`GithubChannelOutbox.sink`](../../../packages/hub/src/events/github-channel.ts#L49), [`GithubChannelOutbox.aad`](../../../packages/hub/src/events/github-channel.ts#L50), [`GithubChannelOutbox.prepare`](../../../packages/hub/src/events/github-channel.ts#L59), [`GithubChannelOutbox.append`](../../../packages/hub/src/events/github-channel.ts#L109), [`GithubChannelOutbox.drain`](../../../packages/hub/src/events/github-channel.ts#L119).

**Proof and durability boundaries.** [`sealObject · GithubChannelOutbox.prepare`](../../../packages/hub/src/events/github-channel.ts#L101), [`openObject · GithubChannelOutbox.drain`](../../../packages/hub/src/events/github-channel.ts#L134).

**Headers.** [`x-github-event`](../../../packages/hub/src/events/github-channel.ts#L66), [`x-github-delivery`](../../../packages/hub/src/events/github-channel.ts#L95), [`x-hub-signature-256`](../../../packages/hub/src/events/github-channel.ts#L95).

**Contract literals.** [`method=POST`](../../../packages/hub/src/events/github-channel.ts#L142).

#### [packages/hub/src/events/hooks-sentinel.ts](../../../packages/hub/src/events/hooks-sentinel.ts)

Projects hook configuration to Sentinel for GitHub, uptime and disabled modes.

**Exports.** [`SentinelControl`](../../../packages/hub/src/events/hooks-sentinel.ts#L11) (type), [`sentinelProjectionSchema`](../../../packages/hub/src/events/hooks-sentinel.ts#L12), [`cloudSite`](../../../packages/hub/src/events/hooks-sentinel.ts#L15) (function), [`projectSentinelHook`](../../../packages/hub/src/events/hooks-sentinel.ts#L30) (function), [`syncSentinelHook`](../../../packages/hub/src/events/hooks-sentinel.ts#L58) (function).

**Direct dependencies.** [`@hudson/events/watch`](../../../packages/hub/src/events/hooks-sentinel.ts#L1), [`@hudson/protocol/canonical`](../../../packages/hub/src/events/hooks-sentinel.ts#L2), [`@hudson/protocol/ids`](../../../packages/hub/src/events/hooks-sentinel.ts#L3), [`./hooks.ts`](../../../packages/hub/src/events/hooks-sentinel.ts#L4), [`./sentinel.ts`](../../../packages/hub/src/events/hooks-sentinel.ts#L5), [`./storage.ts`](../../../packages/hub/src/events/hooks-sentinel.ts#L6).

**Declarations and members.** [`Settings`](../../../packages/hub/src/events/hooks-sentinel.ts#L8) (type).

**Schema changes.** [`CREATE TABLE ingress_sentinel_config`](../../../packages/hub/src/events/hooks-sentinel.ts#L13).

**Contract literals.** [`kind=site`](../../../packages/hub/src/events/hooks-sentinel.ts#L17), [`kind=uptime`](../../../packages/hub/src/events/hooks-sentinel.ts#L27), [`kind=github`](../../../packages/hub/src/events/hooks-sentinel.ts#L40), [`kind=disabled`](../../../packages/hub/src/events/hooks-sentinel.ts#L48).

**Errors.** [`Invalid cloud check interval`](../../../packages/hub/src/events/hooks-sentinel.ts#L25).

#### [packages/hub/src/events/hooks.ts](../../../packages/hub/src/events/hooks.ts)

Owns source registration, sealed credentials, provider challenge, rotation, rules, and deletion.

**Exports.** [`HookRow`](../../../packages/hub/src/events/hooks.ts#L22) (type), [`HookCommand`](../../../packages/hub/src/events/hooks.ts#L54) (type), [`HookAuthority`](../../../packages/hub/src/events/hooks.ts#L75) (interface), [`ControlBindings`](../../../packages/hub/src/events/hooks.ts#L80) (interface), [`hookDomain`](../../../packages/hub/src/events/hooks.ts#L86), [`HookStore`](../../../packages/hub/src/events/hooks.ts#L147) (class).

**Direct dependencies.** [`@hudson/events/sources`](../../../packages/hub/src/events/hooks.ts#L1), [`@hudson/protocol/canonical`](../../../packages/hub/src/events/hooks.ts#L2), [`@hudson/protocol/crypto`](../../../packages/hub/src/events/hooks.ts#L3), [`@hudson/protocol/events`](../../../packages/hub/src/events/hooks.ts#L4), [`@hudson/protocol/ids`](../../../packages/hub/src/events/hooks.ts#L5), [`@hudson/protocol/trust/seal`](../../../packages/hub/src/events/hooks.ts#L13), [`./hooks-sentinel.ts`](../../../packages/hub/src/events/hooks.ts#L14), [`./storage.ts`](../../../packages/hub/src/events/hooks.ts#L20).

**Declarations and members.** [`Scope`](../../../packages/hub/src/events/hooks.ts#L45) (type), [`unbase`](../../../packages/hub/src/events/hooks.ts#L87) (function), [`tokenHash`](../../../packages/hub/src/events/hooks.ts#L95) (function), [`positive`](../../../packages/hub/src/events/hooks.ts#L100) (function), [`valid`](../../../packages/hub/src/events/hooks.ts#L103) (function), [`HookStore.db`](../../../packages/hub/src/events/hooks.ts#L148), [`HookStore.bindings`](../../../packages/hub/src/events/hooks.ts#L149), [`HookStore.commit`](../../../packages/hub/src/events/hooks.ts#L150), [`HookStore.constructor`](../../../packages/hub/src/events/hooks.ts#L151), [`HookStore.get`](../../../packages/hub/src/events/hooks.ts#L160), [`HookStore.key`](../../../packages/hub/src/events/hooks.ts#L163), [`HookStore.activateGithub`](../../../packages/hub/src/events/hooks.ts#L199), [`HookStore.secretAad`](../../../packages/hub/src/events/hooks.ts#L249), [`HookStore.credentials`](../../../packages/hub/src/events/hooks.ts#L252), [`HookStore.challenge`](../../../packages/hub/src/events/hooks.ts#L273), [`HookStore.bindMcp`](../../../packages/hub/src/events/hooks.ts#L286), [`HookStore.control`](../../../packages/hub/src/events/hooks.ts#L352).

**Proof and durability boundaries.** [`sealObject · HookStore.key`](../../../packages/hub/src/events/hooks.ts#L176), [`openObject · HookStore.key`](../../../packages/hub/src/events/hooks.ts#L187), [`openObject · HookStore.activateGithub`](../../../packages/hub/src/events/hooks.ts#L212), [`constantTimeEqual · HookStore.activateGithub`](../../../packages/hub/src/events/hooks.ts#L219), [`sealObject · HookStore.activateGithub`](../../../packages/hub/src/events/hooks.ts#L224), [`openObject · HookStore.credentials`](../../../packages/hub/src/events/hooks.ts#L267), [`sealObject · HookStore.control`](../../../packages/hub/src/events/hooks.ts#L408).

**Switch cases.** [`hook.put`](../../../packages/hub/src/events/hooks.ts#L119), [`hook.rotate`](../../../packages/hub/src/events/hooks.ts#L133), [`hook.rules.put`](../../../packages/hub/src/events/hooks.ts#L139), [`hook.delete`](../../../packages/hub/src/events/hooks.ts#L141), [`hook.rotate`](../../../packages/hub/src/events/hooks.ts#L482), [`hook.delete`](../../../packages/hub/src/events/hooks.ts#L509), [`hook.rules.put`](../../../packages/hub/src/events/hooks.ts#L521).

**Errors.** [`Invalid base64url hook field`](../../../packages/hub/src/events/hooks.ts#L89), [`Invalid hook field encoding`](../../../packages/hub/src/events/hooks.ts#L92), [`Invalid hook token digest length`](../../../packages/hub/src/events/hooks.ts#L97), [`Missing wrapped account ingress key`](../../../packages/hub/src/events/hooks.ts#L186).

#### [packages/hub/src/events/index.ts](../../../packages/hub/src/events/index.ts)

Exports the hub events object factories, ingress, queues, placement and Sentinel entry points.

**Re-exports.** [`type GithubAppBindings, GithubDeploymentApp`](../../../packages/hub/src/events/index.ts#L1) from `./github-app.ts`, [`type HookAuthority, type HookCommand, hookDomain`](../../../packages/hub/src/events/index.ts#L2) from `./hooks.ts`, [`type EventBindings, EventIntake`](../../../packages/hub/src/events/index.ts#L3) from `./intake.ts`, [`hubEventMigrations`](../../../packages/hub/src/events/index.ts#L4) from `./migrations.ts`, [`createIngestShardObject, createSentinelObject, sentinelClient, shardClient`](../../../packages/hub/src/events/index.ts#L5) from `./objects.ts`, [`EventSentinel, ensureSentinel, type SentinelBindings, type SentinelConfig`](../../../packages/hub/src/events/index.ts#L11) from `./sentinel.ts`, [`type ShardBindings, type ShardDelta, type ShardPacket`](../../../packages/hub/src/events/index.ts#L17) from `./shard.ts`, [`type EventStorage`](../../../packages/hub/src/events/index.ts#L18) from `./storage.ts`, [`Sentinel, accountSentinelControl, restoreAccountSentinels, sentinelAccountEndpoint, sentinelRunnerBindings`](../../../packages/hub/src/events/index.ts#L19) from `./sentinel-account.ts`, [`EventQueue`](../../../packages/hub/src/events/index.ts#L26) from `./queue.ts`, [`EventSql`](../../../packages/hub/src/events/index.ts#L27) from `./storage.ts`, [`stageHeldEventPlacement`](../../../packages/hub/src/events/index.ts#L28) from `./placement.ts`.

#### [packages/hub/src/events/intake.ts](../../../packages/hub/src/events/intake.ts)

Verifies source input and turns it into routed, retained, deduplicated event drafts or raw host offers.

**Exports.** [`EventBindings`](../../../packages/hub/src/events/intake.ts#L50) (interface), [`EventIntake`](../../../packages/hub/src/events/intake.ts#L96) (class).

**Direct dependencies.** [`@hudson/events/rules`](../../../packages/hub/src/events/intake.ts#L1), [`@hudson/events/sources`](../../../packages/hub/src/events/intake.ts#L2), [`@hudson/events/wire`](../../../packages/hub/src/events/intake.ts#L15), [`@hudson/hub/alarm`](../../../packages/hub/src/events/intake.ts#L22), [`@hudson/protocol/events`](../../../packages/hub/src/events/intake.ts#L23), [`@hudson/protocol/hub`](../../../packages/hub/src/events/intake.ts#L31), [`@hudson/protocol/ids`](../../../packages/hub/src/events/intake.ts#L32), [`@hudson/shared/ids`](../../../packages/hub/src/events/intake.ts#L39), [`../ingress/route.ts`](../../../packages/hub/src/events/intake.ts#L40), [`../ingress/token.ts`](../../../packages/hub/src/events/intake.ts#L41), [`./github-channel.ts`](../../../packages/hub/src/events/intake.ts#L42), [`./hooks.ts`](../../../packages/hub/src/events/intake.ts#L43), [`./maintenance.ts`](../../../packages/hub/src/events/intake.ts#L44), [`./queue.ts`](../../../packages/hub/src/events/intake.ts#L45), [`./retention.ts`](../../../packages/hub/src/events/intake.ts#L46), [`./sentinel.ts`](../../../packages/hub/src/events/intake.ts#L47), [`./shard.ts`](../../../packages/hub/src/events/intake.ts#L48), [`./storage.ts`](../../../packages/hub/src/events/intake.ts#L49).

**Declarations and members.** [`retry`](../../../packages/hub/src/events/intake.ts#L84) (function), [`closed`](../../../packages/hub/src/events/intake.ts#L87) (function), [`EventIntake.#hooks`](../../../packages/hub/src/events/intake.ts#L97), [`EventIntake.githubComments`](../../../packages/hub/src/events/intake.ts#L98), [`EventIntake.#shard`](../../../packages/hub/src/events/intake.ts#L99), [`EventIntake.queue`](../../../packages/hub/src/events/intake.ts#L100), [`EventIntake.retention`](../../../packages/hub/src/events/intake.ts#L101), [`EventIntake.maintenance`](../../../packages/hub/src/events/intake.ts#L102), [`EventIntake.#db`](../../../packages/hub/src/events/intake.ts#L103), [`EventIntake.#bindings`](../../../packages/hub/src/events/intake.ts#L104), [`EventIntake.constructor`](../../../packages/hub/src/events/intake.ts#L105), [`EventIntake.activateGithub`](../../../packages/hub/src/events/intake.ts#L129), [`EventIntake.accountIngressKey`](../../../packages/hub/src/events/intake.ts#L138), [`EventIntake.commit`](../../../packages/hub/src/events/intake.ts#L141), [`EventIntake.acceptChannelAmbient`](../../../packages/hub/src/events/intake.ts#L147), [`EventIntake.acceptShard`](../../../packages/hub/src/events/intake.ts#L215), [`EventIntake.sourceHealth`](../../../packages/hub/src/events/intake.ts#L267), [`EventIntake.verifiedShardHealth`](../../../packages/hub/src/events/intake.ts#L278), [`EventIntake.answerHealth`](../../../packages/hub/src/events/intake.ts#L289), [`EventIntake.route`](../../../packages/hub/src/events/intake.ts#L328), [`EventIntake.control`](../../../packages/hub/src/events/intake.ts#L351), [`EventIntake.receiveControl`](../../../packages/hub/src/events/intake.ts#L354), [`EventIntake.lookup`](../../../packages/hub/src/events/intake.ts#L401), [`EventIntake.hasCapacity`](../../../packages/hub/src/events/intake.ts#L409), [`EventIntake.capacity`](../../../packages/hub/src/events/intake.ts#L413), [`EventIntake.charge`](../../../packages/hub/src/events/intake.ts#L422), [`EventIntake.health`](../../../packages/hub/src/events/intake.ts#L430), [`EventIntake.current`](../../../packages/hub/src/events/intake.ts#L450), [`EventIntake.duplicate`](../../../packages/hub/src/events/intake.ts#L456), [`EventIntake.sourceMeasurement`](../../../packages/hub/src/events/intake.ts#L479), [`EventIntake.fail`](../../../packages/hub/src/events/intake.ts#L497), [`EventIntake.ingest`](../../../packages/hub/src/events/intake.ts#L538), [`EventIntake.ingestEmail`](../../../packages/hub/src/events/intake.ts#L547), [`EventIntake.hasDelivery`](../../../packages/hub/src/events/intake.ts#L566), [`EventIntake.ingestOccurrence`](../../../packages/hub/src/events/intake.ts#L569), [`EventIntake.forwardRaw`](../../../packages/hub/src/events/intake.ts#L578), [`EventIntake.receive`](../../../packages/hub/src/events/intake.ts#L646), [`EventIntake.receive.newEventId`](../../../packages/hub/src/events/intake.ts#L763).

**Contract literals.** [`type=routing.unmatched`](../../../packages/hub/src/events/intake.ts#L340), [`type=ingress.raw_request`](../../../packages/hub/src/events/intake.ts#L609), [`title=Hook request awaiting host verification`](../../../packages/hub/src/events/intake.ts#L614), [`kind=storage.pressure`](../../../packages/hub/src/events/intake.ts#L848), [`title=Event storage exceeded 80 percent`](../../../packages/hub/src/events/intake.ts#L851).

**Errors.** [`Ambient draft exceeds 64 KiB`](../../../packages/hub/src/events/intake.ts#L155), [`Invalid ambient channel draft`](../../../packages/hub/src/events/intake.ts#L160), [`Invalid ambient channel delivery`](../../../packages/hub/src/events/intake.ts#L173), [`No home for the ambient channel target`](../../../packages/hub/src/events/intake.ts#L180), [`Shard packet identity conflict`](../../../packages/hub/src/events/intake.ts#L223), [`Invalid shard delivery`](../../../packages/hub/src/events/intake.ts#L239), [`Missing shard target home`](../../../packages/hub/src/events/intake.ts#L241), [`Missing shard target home`](../../../packages/hub/src/events/intake.ts#L779), [`Missing home for routed event target`](../../../packages/hub/src/events/intake.ts#L895).

#### [packages/hub/src/events/maintenance.ts](../../../packages/hub/src/events/maintenance.ts)

Schedules held event offers, ingress expiry, retention, disconnect escalation and source cleanup.

**Exports.** [`deliveryRetentionMs`](../../../packages/hub/src/events/maintenance.ts#L11), [`MaintenanceBindings`](../../../packages/hub/src/events/maintenance.ts#L16) (interface), [`EventMaintenance`](../../../packages/hub/src/events/maintenance.ts#L55) (class).

**Direct dependencies.** [`@hudson/events/wire`](../../../packages/hub/src/events/maintenance.ts#L1), [`@hudson/hub/alarm`](../../../packages/hub/src/events/maintenance.ts#L2), [`@hudson/protocol/events`](../../../packages/hub/src/events/maintenance.ts#L3), [`@hudson/protocol/ids`](../../../packages/hub/src/events/maintenance.ts#L4), [`@hudson/shared/clock`](../../../packages/hub/src/events/maintenance.ts#L5), [`./github-channel.ts`](../../../packages/hub/src/events/maintenance.ts#L6), [`./queue.ts`](../../../packages/hub/src/events/maintenance.ts#L7), [`./retention.ts`](../../../packages/hub/src/events/maintenance.ts#L8), [`./storage.ts`](../../../packages/hub/src/events/maintenance.ts#L9).

**Declarations and members.** [`deliverySweep`](../../../packages/hub/src/events/maintenance.ts#L12), [`deliveryBatch`](../../../packages/hub/src/events/maintenance.ts#L13), [`batchIntervalMs`](../../../packages/hub/src/events/maintenance.ts#L14), [`threshold`](../../../packages/hub/src/events/maintenance.ts#L15), [`next`](../../../packages/hub/src/events/maintenance.ts#L32), [`Kind`](../../../packages/hub/src/events/maintenance.ts#L43) (type), [`kinds`](../../../packages/hub/src/events/maintenance.ts#L44), [`Immediate`](../../../packages/hub/src/events/maintenance.ts#L45) (type), [`EventMaintenance.#alarm`](../../../packages/hub/src/events/maintenance.ts#L56), [`EventMaintenance.#db`](../../../packages/hub/src/events/maintenance.ts#L57), [`EventMaintenance.#queue`](../../../packages/hub/src/events/maintenance.ts#L58), [`EventMaintenance.#bindings`](../../../packages/hub/src/events/maintenance.ts#L59), [`EventMaintenance.#dispatched`](../../../packages/hub/src/events/maintenance.ts#L60), [`EventMaintenance.constructor`](../../../packages/hub/src/events/maintenance.ts#L61), [`EventMaintenance.next`](../../../packages/hub/src/events/maintenance.ts#L153), [`EventMaintenance.reconcile`](../../../packages/hub/src/events/maintenance.ts#L157), [`EventMaintenance.queueOffer`](../../../packages/hub/src/events/maintenance.ts#L176), [`EventMaintenance.transaction`](../../../packages/hub/src/events/maintenance.ts#L191), [`EventMaintenance.disconnected`](../../../packages/hub/src/events/maintenance.ts#L198), [`EventMaintenance.prune`](../../../packages/hub/src/events/maintenance.ts#L210), [`EventMaintenance.escalate`](../../../packages/hub/src/events/maintenance.ts#L248), [`EventMaintenance.constructor.run`](../../../packages/hub/src/events/maintenance.ts#L75), [`EventMaintenance.constructor.run`](../../../packages/hub/src/events/maintenance.ts#L85), [`EventMaintenance.constructor.run`](../../../packages/hub/src/events/maintenance.ts#L93), [`EventMaintenance.constructor.run`](../../../packages/hub/src/events/maintenance.ts#L114), [`EventMaintenance.constructor.run`](../../../packages/hub/src/events/maintenance.ts#L132).

**Switch cases.** [`events.held.expire`](../../../packages/hub/src/events/maintenance.ts#L135), [`events.offline.escalate`](../../../packages/hub/src/events/maintenance.ts#L138), [`events.secrets.expire`](../../../packages/hub/src/events/maintenance.ts#L141).

**Contract literals.** [`kind=external`](../../../packages/hub/src/events/maintenance.ts#L74), [`kind=transactional`](../../../packages/hub/src/events/maintenance.ts#L113), [`kind=events.host.offer`](../../../packages/hub/src/events/maintenance.ts#L186), [`kind=escalation.offline_target`](../../../packages/hub/src/events/maintenance.ts#L262), [`type=escalation.offline_target`](../../../packages/hub/src/events/maintenance.ts#L278).

#### [packages/hub/src/events/migrations.ts](../../../packages/hub/src/events/migrations.ts)

Installs source, delivery key, held data, pressure, blob, GitHub, and shard ledgers.

**Exports.** [`hubEventMigrations`](../../../packages/hub/src/events/migrations.ts#L136).

**Direct dependencies.** [`../alarm.ts`](../../../packages/hub/src/events/migrations.ts#L1), [`./hooks-sentinel.ts`](../../../packages/hub/src/events/migrations.ts#L2), [`@hudson/shared/sql`](../../../packages/hub/src/events/migrations.ts#L3).

**Declarations and members.** [`schema`](../../../packages/hub/src/events/migrations.ts#L5), [`delivery`](../../../packages/hub/src/events/migrations.ts#L50), [`maintenance`](../../../packages/hub/src/events/migrations.ts#L68), [`retention`](../../../packages/hub/src/events/migrations.ts#L81), [`mcpBindings`](../../../packages/hub/src/events/migrations.ts#L98), [`githubComments`](../../../packages/hub/src/events/migrations.ts#L103), [`githubApps`](../../../packages/hub/src/events/migrations.ts#L107), [`schemaSteps`](../../../packages/hub/src/events/migrations.ts#L111), [`hubEventMigrations.apply`](../../../packages/hub/src/events/migrations.ts#L140), [`hubEventMigrations.apply`](../../../packages/hub/src/events/migrations.ts#L147), [`hubEventMigrations.apply`](../../../packages/hub/src/events/migrations.ts#L162), [`hubEventMigrations.apply`](../../../packages/hub/src/events/migrations.ts#L198), [`hubEventMigrations.apply`](../../../packages/hub/src/events/migrations.ts#L212), [`hubEventMigrations.apply`](../../../packages/hub/src/events/migrations.ts#L218), [`hubEventMigrations.apply`](../../../packages/hub/src/events/migrations.ts#L224).

**Schema changes.** [`CREATE TABLE hooks`](../../../packages/hub/src/events/migrations.ts#L5), [`CREATE TABLE ingress_deliveries`](../../../packages/hub/src/events/migrations.ts#L5), [`CREATE TABLE ingress_delivery_keys`](../../../packages/hub/src/events/migrations.ts#L5), [`CREATE TABLE held_events`](../../../packages/hub/src/events/migrations.ts#L5), [`CREATE TABLE held_groups`](../../../packages/hub/src/events/migrations.ts#L5), [`CREATE TABLE hook_events`](../../../packages/hub/src/events/migrations.ts#L5), [`ALTER TABLE hooks`](../../../packages/hub/src/events/migrations.ts#L50), [`CREATE INDEX hook_events_health`](../../../packages/hub/src/events/migrations.ts#L50), [`CREATE INDEX held_groups_by_target`](../../../packages/hub/src/events/migrations.ts#L50), [`CREATE TABLE ingress_hosts`](../../../packages/hub/src/events/migrations.ts#L50), [`CREATE TABLE ingress_account_key`](../../../packages/hub/src/events/migrations.ts#L50), [`CREATE TABLE ingress_command_receipts`](../../../packages/hub/src/events/migrations.ts#L50), [`CREATE TABLE ingress_rate_windows`](../../../packages/hub/src/events/migrations.ts#L50), [`CREATE TABLE ingress_failure_windows`](../../../packages/hub/src/events/migrations.ts#L50), [`CREATE TABLE held_group_offers`](../../../packages/hub/src/events/migrations.ts#L50), [`ALTER TABLE held_groups`](../../../packages/hub/src/events/migrations.ts#L50), [`CREATE INDEX ingress_expiry`](../../../packages/hub/src/events/migrations.ts#L50), [`ALTER TABLE ingress_hosts`](../../../packages/hub/src/events/migrations.ts#L68), [`ALTER TABLE held_group_offers`](../../../packages/hub/src/events/migrations.ts#L68), [`CREATE INDEX ingress_offer_expiry`](../../../packages/hub/src/events/migrations.ts#L68), [`CREATE TABLE ingress_group_receipts`](../../../packages/hub/src/events/migrations.ts#L68), [`CREATE INDEX ingress_keys_by_delivery`](../../../packages/hub/src/events/migrations.ts#L68), [`CREATE INDEX ingress_hook_target`](../../../packages/hub/src/events/migrations.ts#L68), [`CREATE INDEX ingress_held_by_hook`](../../../packages/hub/src/events/migrations.ts#L68), [`CREATE INDEX ingress_groups_by_hook`](../../../packages/hub/src/events/migrations.ts#L68), [`ALTER TABLE hooks`](../../../packages/hub/src/events/migrations.ts#L81), [`ALTER TABLE held_events`](../../../packages/hub/src/events/migrations.ts#L81), [`CREATE INDEX ingress_raw_bound`](../../../packages/hub/src/events/migrations.ts#L81), [`CREATE INDEX ingress_raw_target`](../../../packages/hub/src/events/migrations.ts#L81), [`CREATE TABLE ingress_pressure`](../../../packages/hub/src/events/migrations.ts#L81), [`CREATE TABLE ingress_deleting`](../../../packages/hub/src/events/migrations.ts#L81), [`CREATE TABLE ingress_blobs`](../../../packages/hub/src/events/migrations.ts#L81), [`CREATE TABLE ingress_blob_readers`](../../../packages/hub/src/events/migrations.ts#L81), [`CREATE INDEX ingress_blobs_expiry`](../../../packages/hub/src/events/migrations.ts#L81), [`CREATE TABLE shard_pending`](../../../packages/hub/src/events/migrations.ts#L81), [`CREATE TABLE shard_offers`](../../../packages/hub/src/events/migrations.ts#L81), [`CREATE TABLE shard_receipts`](../../../packages/hub/src/events/migrations.ts#L81), [`CREATE TABLE ingress_mcp_bindings`](../../../packages/hub/src/events/migrations.ts#L98), [`CREATE INDEX ingress_mcp_active`](../../../packages/hub/src/events/migrations.ts#L98), [`CREATE TABLE ingress_github_comments`](../../../packages/hub/src/events/migrations.ts#L103), [`CREATE INDEX ingress_github_due`](../../../packages/hub/src/events/migrations.ts#L103), [`CREATE TABLE github_deployment_apps`](../../../packages/hub/src/events/migrations.ts#L107), [`CREATE TABLE github_installations`](../../../packages/hub/src/events/migrations.ts#L107), [`ALTER TABLE held_events`](../../../packages/hub/src/events/migrations.ts#L121), [`CREATE INDEX ingress_event_window`](../../../packages/hub/src/events/migrations.ts#L121), [`CREATE INDEX ingress_held_offer_target`](../../../packages/hub/src/events/migrations.ts#L121), [`CREATE INDEX ingress_blob_target`](../../../packages/hub/src/events/migrations.ts#L121), [`CREATE TABLE github_channel_authorizations`](../../../packages/hub/src/events/migrations.ts#L126), [`CREATE INDEX github_channel_auth_expiry`](../../../packages/hub/src/events/migrations.ts#L126), [`CREATE TABLE github_channel_links`](../../../packages/hub/src/events/migrations.ts#L126), [`CREATE TABLE github_browser_setups`](../../../packages/hub/src/events/migrations.ts#L129), [`CREATE TABLE github_deployment_hooks`](../../../packages/hub/src/events/migrations.ts#L129), [`CREATE INDEX github_browser_setup_expiry`](../../../packages/hub/src/events/migrations.ts#L129), [`ALTER TABLE github_channel_links`](../../../packages/hub/src/events/migrations.ts#L129), [`CREATE INDEX github_channel_link_binding`](../../../packages/hub/src/events/migrations.ts#L129), [`CREATE TRIGGER ingress_receipt_deleted`](../../../packages/hub/src/events/migrations.ts#L149), [`ALTER TABLE ingress_deliveries`](../../../packages/hub/src/events/migrations.ts#L164), [`CREATE TABLE ingress_prune_cursor`](../../../packages/hub/src/events/migrations.ts#L174), [`CREATE TABLE ingress_channel_sources`](../../../packages/hub/src/events/migrations.ts#L200), [`ALTER TABLE ingress_command_receipts`](../../../packages/hub/src/events/migrations.ts#L213).

#### [packages/hub/src/events/objects.ts](../../../packages/hub/src/events/objects.ts)

Defines object/client CBOR transports and generic shard and Sentinel object factories.

**Exports.** [`shardClient`](../../../packages/hub/src/events/objects.ts#L49) (function), [`sentinelClient`](../../../packages/hub/src/events/objects.ts#L89) (function), [`createIngestShardObject`](../../../packages/hub/src/events/objects.ts#L96) (function), [`createSentinelObject`](../../../packages/hub/src/events/objects.ts#L162) (function).

**Direct dependencies.** [`@hudson/events/wire`](../../../packages/hub/src/events/objects.ts#L1), [`@hudson/hub/alarm`](../../../packages/hub/src/events/objects.ts#L2), [`@hudson/protocol/events`](../../../packages/hub/src/events/objects.ts#L3), [`@hudson/protocol/ids`](../../../packages/hub/src/events/objects.ts#L4), [`@hudson/shared/sql`](../../../packages/hub/src/events/objects.ts#L5), [`../ingress/route.ts`](../../../packages/hub/src/events/objects.ts#L6), [`./hooks.ts`](../../../packages/hub/src/events/objects.ts#L7), [`./intake.ts`](../../../packages/hub/src/events/objects.ts#L8), [`./migrations.ts`](../../../packages/hub/src/events/objects.ts#L9), [`./sentinel.ts`](../../../packages/hub/src/events/objects.ts#L10), [`./shard.ts`](../../../packages/hub/src/events/objects.ts#L16), [`./storage.ts`](../../../packages/hub/src/events/objects.ts#L17).

**Declarations and members.** [`Storage`](../../../packages/hub/src/events/objects.ts#L19) (type), [`ObjectState`](../../../packages/hub/src/events/objects.ts#L20) (interface), [`Stub`](../../../packages/hub/src/events/objects.ts#L25) (interface), [`ShardSeed`](../../../packages/hub/src/events/objects.ts#L28) (type), [`Body`](../../../packages/hub/src/events/objects.ts#L29) (type), [`Forwarded`](../../../packages/hub/src/events/objects.ts#L30) (type), [`Command`](../../../packages/hub/src/events/objects.ts#L38) (type), [`invoke`](../../../packages/hub/src/events/objects.ts#L39) (function), [`shardClient.health`](../../../packages/hub/src/events/objects.ts#L51), [`shardClient.ingest`](../../../packages/hub/src/events/objects.ts#L57), [`shardClient.control`](../../../packages/hub/src/events/objects.ts#L78), [`sentinelClient.configure`](../../../packages/hub/src/events/objects.ts#L91), [`createIngestShardObject.IngestShardObject`](../../../packages/hub/src/events/objects.ts#L97), [`createIngestShardObject.IngestShardObject.constructor`](../../../packages/hub/src/events/objects.ts#L101), [`createIngestShardObject.IngestShardObject.constructor.newRequestId`](../../../packages/hub/src/events/objects.ts#L111), [`createIngestShardObject.IngestShardObject.constructor.flush`](../../../packages/hub/src/events/objects.ts#L112), [`createIngestShardObject.IngestShardObject.fetch`](../../../packages/hub/src/events/objects.ts#L117), [`createIngestShardObject.IngestShardObject.alarm`](../../../packages/hub/src/events/objects.ts#L156), [`createSentinelObject.SentinelObject`](../../../packages/hub/src/events/objects.ts#L165), [`createSentinelObject.SentinelObject.constructor`](../../../packages/hub/src/events/objects.ts#L167), [`createSentinelObject.SentinelObject.fetch`](../../../packages/hub/src/events/objects.ts#L174), [`createSentinelObject.SentinelObject.alarm`](../../../packages/hub/src/events/objects.ts#L182).

**Paths.** [`/health`](../../../packages/hub/src/events/objects.ts#L122), [`/control`](../../../packages/hub/src/events/objects.ts#L133), [`/deliver`](../../../packages/hub/src/events/objects.ts#L144), [`/configure`](../../../packages/hub/src/events/objects.ts#L175).

**Proof and durability boundaries.** [`state.blockConcurrencyWhile · createIngestShardObject.IngestShardObject.constructor`](../../../packages/hub/src/events/objects.ts#L104), [`state.blockConcurrencyWhile · createSentinelObject.SentinelObject.constructor`](../../../packages/hub/src/events/objects.ts#L168).

**Contract literals.** [`method=POST`](../../../packages/hub/src/events/objects.ts#L43).

**Errors.** [`Shard health is unavailable`](../../../packages/hub/src/events/objects.ts#L54).

#### [packages/hub/src/events/placement.ts](../../../packages/hub/src/events/placement.ts)

Fences and retargets held event and related hook state during placement changes.

**Exports.** [`placementFilter`](../../../packages/hub/src/events/placement.ts#L5) (function), [`stageHeldEventPlacement`](../../../packages/hub/src/events/placement.ts#L14) (function).

**Direct dependencies.** [`@hudson/protocol/ids`](../../../packages/hub/src/events/placement.ts#L1), [`@hudson/shared/sql`](../../../packages/hub/src/events/placement.ts#L2), [`./storage.ts`](../../../packages/hub/src/events/placement.ts#L3).

**Errors.** [`Missing event destination`](../../../packages/hub/src/events/placement.ts#L84).

#### [packages/hub/src/events/queue.ts](../../../packages/hub/src/events/queue.ts)

Stores sequence and credit, sends raw or aggregated held offers and consumes durable acknowledgements.

**Exports.** [`QueueHook`](../../../packages/hub/src/events/queue.ts#L33) (interface), [`EventQueue`](../../../packages/hub/src/events/queue.ts#L95) (class).

**Direct dependencies.** [`@hudson/events/wire`](../../../packages/hub/src/events/queue.ts#L1), [`@hudson/protocol/events`](../../../packages/hub/src/events/queue.ts#L2), [`@hudson/protocol/hub`](../../../packages/hub/src/events/queue.ts#L3), [`./placement.ts`](../../../packages/hub/src/events/queue.ts#L10), [`./shard.ts`](../../../packages/hub/src/events/queue.ts#L11), [`./storage.ts`](../../../packages/hub/src/events/queue.ts#L12).

**Declarations and members.** [`Sample`](../../../packages/hub/src/events/queue.ts#L14) (type), [`Group`](../../../packages/hub/src/events/queue.ts#L15) (type), [`urgencyOrder`](../../../packages/hub/src/events/queue.ts#L38), [`windowLimit`](../../../packages/hub/src/events/queue.ts#L39), [`draftBuffer`](../../../packages/hub/src/events/queue.ts#L40) (function), [`compressedId`](../../../packages/hub/src/events/queue.ts#L45) (function), [`deliveryIds`](../../../packages/hub/src/events/queue.ts#L61) (function), [`frame`](../../../packages/hub/src/events/queue.ts#L72) (function), [`Host`](../../../packages/hub/src/events/queue.ts#L94) (type), [`EventQueue.db`](../../../packages/hub/src/events/queue.ts#L96), [`EventQueue.#filter`](../../../packages/hub/src/events/queue.ts#L97), [`EventQueue.#next`](../../../packages/hub/src/events/queue.ts#L98), [`EventQueue.constructor`](../../../packages/hub/src/events/queue.ts#L99), [`EventQueue.host`](../../../packages/hub/src/events/queue.ts#L104), [`EventQueue.append`](../../../packages/hub/src/events/queue.ts#L113), [`EventQueue.appendRaw`](../../../packages/hub/src/events/queue.ts#L146), [`EventQueue.appendDelta`](../../../packages/hub/src/events/queue.ts#L172), [`EventQueue.fold`](../../../packages/hub/src/events/queue.ts#L191), [`EventQueue.connect`](../../../packages/hub/src/events/queue.ts#L313), [`EventQueue.window`](../../../packages/hub/src/events/queue.ts#L324), [`EventQueue.ack`](../../../packages/hub/src/events/queue.ts#L328), [`EventQueue.offer`](../../../packages/hub/src/events/queue.ts#L347), [`EventQueue.ackGroups`](../../../packages/hub/src/events/queue.ts#L453), [`EventQueue.expire`](../../../packages/hub/src/events/queue.ts#L497).

**Contract literals.** [`kind=EV_OFFER`](../../../packages/hub/src/events/queue.ts#L403), [`type=held.expired`](../../../packages/hub/src/events/queue.ts#L512), [`title=Held events expired`](../../../packages/hub/src/events/queue.ts#L517), [`title=Held event acknowledgement expired`](../../../packages/hub/src/events/queue.ts#L576).

**Errors.** [`Held group has no samples`](../../../packages/hub/src/events/queue.ts#L75), [`Missing event host sequence`](../../../packages/hub/src/events/queue.ts#L110), [`Missing held group delivery identities`](../../../packages/hub/src/events/queue.ts#L227), [`Invalid legacy group identities`](../../../packages/hub/src/events/queue.ts#L230), [`Invalid event credit`](../../../packages/hub/src/events/queue.ts#L325), [`Invalid event acknowledgement`](../../../packages/hub/src/events/queue.ts#L332), [`Incomplete group acknowledgements`](../../../packages/hub/src/events/queue.ts#L459).

#### [packages/hub/src/events/retention.ts](../../../packages/hub/src/events/retention.ts)

Stores and retrieves encrypted event payloads, tracks readers, and prunes expired or deleted-project state.

**Exports.** [`PayloadStore`](../../../packages/hub/src/events/retention.ts#L5) (interface), [`EventRetention`](../../../packages/hub/src/events/retention.ts#L9) (class).

**Direct dependencies.** [`@hudson/protocol/events`](../../../packages/hub/src/events/retention.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/events/retention.ts#L2), [`./placement.ts`](../../../packages/hub/src/events/retention.ts#L3), [`./storage.ts`](../../../packages/hub/src/events/retention.ts#L4).

**Declarations and members.** [`EventRetention.#db`](../../../packages/hub/src/events/retention.ts#L10), [`EventRetention.#filter`](../../../packages/hub/src/events/retention.ts#L11), [`EventRetention.#bucket`](../../../packages/hub/src/events/retention.ts#L12), [`EventRetention.constructor`](../../../packages/hub/src/events/retention.ts#L13), [`EventRetention.keep`](../../../packages/hub/src/events/retention.ts#L18), [`EventRetention.fetch`](../../../packages/hub/src/events/retention.ts#L31), [`EventRetention.fetched`](../../../packages/hub/src/events/retention.ts#L46), [`EventRetention.collect`](../../../packages/hub/src/events/retention.ts#L55), [`EventRetention.expire`](../../../packages/hub/src/events/retention.ts#L62), [`EventRetention.deleting`](../../../packages/hub/src/events/retention.ts#L78), [`EventRetention.deleteProjectPass`](../../../packages/hub/src/events/retention.ts#L81).

**Errors.** [`Event payload bucket unavailable`](../../../packages/hub/src/events/retention.ts#L33), [`Event payload bucket unavailable`](../../../packages/hub/src/events/retention.ts#L56), [`Invalid deletion budget`](../../../packages/hub/src/events/retention.ts#L83).

#### [packages/hub/src/events/sentinel-account.ts](../../../packages/hub/src/events/sentinel-account.ts)

Adapts account hook projections to Sentinel and authenticates runner callbacks into the account.

**Exports.** [`accountSentinelControl`](../../../packages/hub/src/events/sentinel-account.ts#L15) (function), [`restoreAccountSentinels`](../../../packages/hub/src/events/sentinel-account.ts#L19) (function), [`sentinelAccountEndpoint`](../../../packages/hub/src/events/sentinel-account.ts#L40) (function), [`Sentinel`](../../../packages/hub/src/events/sentinel-account.ts#L100), [`sentinelRunnerBindings`](../../../packages/hub/src/events/sentinel-account.ts#L112) (function).

**Direct dependencies.** [`@hudson/events/wire`](../../../packages/hub/src/events/sentinel-account.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/events/sentinel-account.ts#L2), [`@hudson/shared/clock`](../../../packages/hub/src/events/sentinel-account.ts#L3), [`@hudson/shared/ids`](../../../packages/hub/src/events/sentinel-account.ts#L4), [`./intake.ts`](../../../packages/hub/src/events/sentinel-account.ts#L5), [`./objects.ts`](../../../packages/hub/src/events/sentinel-account.ts#L6), [`./github-app.ts`](../../../packages/hub/src/events/sentinel-account.ts#L7), [`./hooks-sentinel.ts`](../../../packages/hub/src/events/sentinel-account.ts#L8), [`./hooks.ts`](../../../packages/hub/src/events/sentinel-account.ts#L9), [`./sentinel.ts`](../../../packages/hub/src/events/sentinel-account.ts#L10), [`./storage.ts`](../../../packages/hub/src/events/sentinel-account.ts#L11).

**Declarations and members.** [`Namespace`](../../../packages/hub/src/events/sentinel-account.ts#L13) (type), [`prefix`](../../../packages/hub/src/events/sentinel-account.ts#L14), [`sentinelRunnerBindings.githubToken`](../../../packages/hub/src/events/sentinel-account.ts#L130), [`sentinelRunnerBindings.hasDelivery`](../../../packages/hub/src/events/sentinel-account.ts#L135), [`sentinelRunnerBindings.ingest`](../../../packages/hub/src/events/sentinel-account.ts#L140).

**Headers.** [`x-hudson-account`](../../../packages/hub/src/events/sentinel-account.ts#L51), [`x-hudson-account`](../../../packages/hub/src/events/sentinel-account.ts#L122).

**Contract literals.** [`method=POST`](../../../packages/hub/src/events/sentinel-account.ts#L121).

**Errors.** [`Unable to synchronize sentinel configuration`](../../../packages/hub/src/events/sentinel-account.ts#L37), [`GitHub App token unavailable`](../../../packages/hub/src/events/sentinel-account.ts#L132), [`Delivery reconciliation unavailable`](../../../packages/hub/src/events/sentinel-account.ts#L137), [`Sentinel occurrence awaiting delivery`](../../../packages/hub/src/events/sentinel-account.ts#L142).

#### [packages/hub/src/events/sentinel.ts](../../../packages/hub/src/events/sentinel.ts)

Runs durable cloud checks and GitHub redelivery reconciliation under job generation and receipts.

**Exports.** [`SentinelConfig`](../../../packages/hub/src/events/sentinel.ts#L23) (type), [`SentinelCommand`](../../../packages/hub/src/events/sentinel.ts#L40) (type), [`SentinelOccurrence`](../../../packages/hub/src/events/sentinel.ts#L43) (type), [`SentinelBindings`](../../../packages/hub/src/events/sentinel.ts#L44) (interface), [`ensureSentinel`](../../../packages/hub/src/events/sentinel.ts#L54) (function), [`sentinelMigrations`](../../../packages/hub/src/events/sentinel.ts#L95), [`githubAppJwt`](../../../packages/hub/src/events/sentinel.ts#L126) (function), [`EventSentinel`](../../../packages/hub/src/events/sentinel.ts#L150) (class).

**Direct dependencies.** [`@hudson/events/sources`](../../../packages/hub/src/events/sentinel.ts#L1), [`@hudson/events/watch`](../../../packages/hub/src/events/sentinel.ts#L2), [`@hudson/hub/alarm`](../../../packages/hub/src/events/sentinel.ts#L3), [`@hudson/protocol/canonical`](../../../packages/hub/src/events/sentinel.ts#L9), [`@hudson/protocol/ids`](../../../packages/hub/src/events/sentinel.ts#L10), [`@hudson/shared/sql`](../../../packages/hub/src/events/sentinel.ts#L11), [`@hudson/shared/clock`](../../../packages/hub/src/events/sentinel.ts#L20), [`./storage.ts`](../../../packages/hub/src/events/sentinel.ts#L21).

**Declarations and members.** [`SentinelClient`](../../../packages/hub/src/events/sentinel.ts#L51) (interface), [`Row`](../../../packages/hub/src/events/sentinel.ts#L65) (type), [`schema`](../../../packages/hub/src/events/sentinel.ts#L79), [`commandLedger`](../../../packages/hub/src/events/sentinel.ts#L87), [`ExistingSentinelGeneration`](../../../packages/hub/src/events/sentinel.ts#L88) (`extends Error`), [`ExistingSentinelGeneration.status`](../../../packages/hub/src/events/sentinel.ts#L89), [`ExistingSentinelGeneration.constructor`](../../../packages/hub/src/events/sentinel.ts#L90), [`binary`](../../../packages/hub/src/events/sentinel.ts#L121), [`githubApi`](../../../packages/hub/src/events/sentinel.ts#L122), [`b64`](../../../packages/hub/src/events/sentinel.ts#L123) (function), [`nextCursor`](../../../packages/hub/src/events/sentinel.ts#L132) (function), [`EventSentinel.ready`](../../../packages/hub/src/events/sentinel.ts#L151), [`EventSentinel.#db`](../../../packages/hub/src/events/sentinel.ts#L152), [`EventSentinel.#sql`](../../../packages/hub/src/events/sentinel.ts#L153), [`EventSentinel.#alarm`](../../../packages/hub/src/events/sentinel.ts#L154), [`EventSentinel.#bindings`](../../../packages/hub/src/events/sentinel.ts#L155), [`EventSentinel.#alarmHttp`](../../../packages/hub/src/events/sentinel.ts#L156), [`EventSentinel.#running`](../../../packages/hub/src/events/sentinel.ts#L157), [`EventSentinel.constructor`](../../../packages/hub/src/events/sentinel.ts#L158), [`EventSentinel.row`](../../../packages/hub/src/events/sentinel.ts#L204), [`EventSentinel.configure`](../../../packages/hub/src/events/sentinel.ts#L207), [`EventSentinel.applySchedule`](../../../packages/hub/src/events/sentinel.ts#L249), [`EventSentinel.alarm`](../../../packages/hub/src/events/sentinel.ts#L290), [`EventSentinel.emit`](../../../packages/hub/src/events/sentinel.ts#L302), [`EventSentinel.flush`](../../../packages/hub/src/events/sentinel.ts#L310), [`EventSentinel.check`](../../../packages/hub/src/events/sentinel.ts#L323), [`EventSentinel.retireAttempts`](../../../packages/hub/src/events/sentinel.ts#L358), [`EventSentinel.reconcile`](../../../packages/hub/src/events/sentinel.ts#L390), [`sentinelMigrations.apply`](../../../packages/hub/src/events/sentinel.ts#L98), [`sentinelMigrations.apply`](../../../packages/hub/src/events/sentinel.ts#L104), [`sentinelMigrations.apply`](../../../packages/hub/src/events/sentinel.ts#L112), [`EventSentinel.constructor.run`](../../../packages/hub/src/events/sentinel.ts#L171).

**Paths.** [`/app/hook/deliveries`](../../../packages/hub/src/events/sentinel.ts#L139).

**Proof and durability boundaries.** [`this.#alarm.withTransaction · EventSentinel.configure`](../../../packages/hub/src/events/sentinel.ts#L235).

**Headers.** [`X-GitHub-Api-Version`](../../../packages/hub/src/events/sentinel.ts#L409).

**Schema changes.** [`CREATE TABLE IF NOT EXISTS sentinel_jobs`](../../../packages/hub/src/events/sentinel.ts#L81), [`CREATE TABLE IF NOT EXISTS sentinel_generations`](../../../packages/hub/src/events/sentinel.ts#L82), [`CREATE TABLE IF NOT EXISTS sentinel_commands`](../../../packages/hub/src/events/sentinel.ts#L83), [`CREATE TABLE IF NOT EXISTS sentinel_events`](../../../packages/hub/src/events/sentinel.ts#L84), [`CREATE TABLE IF NOT EXISTS sentinel_attempts`](../../../packages/hub/src/events/sentinel.ts#L85), [`CREATE TABLE IF NOT EXISTS sentinel_account`](../../../packages/hub/src/events/sentinel.ts#L106), [`DROP TABLE sentinel_commands`](../../../packages/hub/src/events/sentinel.ts#L117).

**Contract literals.** [`kind=external`](../../../packages/hub/src/events/sentinel.ts#L170), [`kind=stored`](../../../packages/hub/src/events/sentinel.ts#L240), [`kind='sentinel.${(JSON.parse(prior.config) as SentinelConfig).kind}'`](../../../packages/hub/src/events/sentinel.ts#L268), [`kind='sentinel.${config.kind}'`](../../../packages/hub/src/events/sentinel.ts#L288), [`type=coverage.gap`](../../../packages/hub/src/events/sentinel.ts#L371), [`title=GitHub redelivery was not confirmed`](../../../packages/hub/src/events/sentinel.ts#L372), [`method=POST`](../../../packages/hub/src/events/sentinel.ts#L455), [`type=coverage.gap`](../../../packages/hub/src/events/sentinel.ts#L511), [`title=GitHub delivery coverage is unconfirmed`](../../../packages/hub/src/events/sentinel.ts#L512).

**Errors.** [`Invalid GitHub deliveries cursor`](../../../packages/hub/src/events/sentinel.ts#L143), [`Missing GitHub deliveries cursor`](../../../packages/hub/src/events/sentinel.ts#L145), [`GitHub cursor loop`](../../../packages/hub/src/events/sentinel.ts#L412), [`GitHub delivery list unavailable`](../../../packages/hub/src/events/sentinel.ts#L421), [`Invalid GitHub deliveries page`](../../../packages/hub/src/events/sentinel.ts#L423), [`Invalid GitHub delivery`](../../../packages/hub/src/events/sentinel.ts#L431), [`GitHub redelivery unavailable`](../../../packages/hub/src/events/sentinel.ts#L469), [`GitHub delivery cursor repeated`](../../../packages/hub/src/events/sentinel.ts#L473), [`GitHub delivery cursor fell outside retention`](../../../packages/hub/src/events/sentinel.ts#L486).

#### [packages/hub/src/events/shard.ts](../../../packages/hub/src/events/shard.ts)

Accumulates and flushes durable delta packets and offers with retry and receipt accounting.

**Exports.** [`ShardDelta`](../../../packages/hub/src/events/shard.ts#L9) (interface), [`ShardPacket`](../../../packages/hub/src/events/shard.ts#L25) (interface), [`ShardBindings`](../../../packages/hub/src/events/shard.ts#L29) (interface), [`mergeDelta`](../../../packages/hub/src/events/shard.ts#L39) (function), [`foldShardRequest`](../../../packages/hub/src/events/shard.ts#L54) (function), [`EventShard`](../../../packages/hub/src/events/shard.ts#L102) (class).

**Direct dependencies.** [`@hudson/events/wire`](../../../packages/hub/src/events/shard.ts#L1), [`@hudson/hub/alarm`](../../../packages/hub/src/events/shard.ts#L2), [`@hudson/protocol/events`](../../../packages/hub/src/events/shard.ts#L3), [`@hudson/protocol/ids`](../../../packages/hub/src/events/shard.ts#L4), [`@hudson/shared/clock`](../../../packages/hub/src/events/shard.ts#L5), [`./storage.ts`](../../../packages/hub/src/events/shard.ts#L6).

**Declarations and members.** [`Sample`](../../../packages/hub/src/events/shard.ts#L8) (type), [`rank`](../../../packages/hub/src/events/shard.ts#L35), [`examples`](../../../packages/hub/src/events/shard.ts#L36) (function), [`EventShard.#db`](../../../packages/hub/src/events/shard.ts#L103), [`EventShard.#bindings`](../../../packages/hub/src/events/shard.ts#L104), [`EventShard.constructor`](../../../packages/hub/src/events/shard.ts#L105), [`EventShard.pending`](../../../packages/hub/src/events/shard.ts#L116), [`EventShard.commit`](../../../packages/hub/src/events/shard.ts#L122), [`EventShard.append`](../../../packages/hub/src/events/shard.ts#L140), [`EventShard.flush`](../../../packages/hub/src/events/shard.ts#L157), [`EventShard.constructor.run`](../../../packages/hub/src/events/shard.ts#L110).

**Contract literals.** [`kind=external`](../../../packages/hub/src/events/shard.ts#L109), [`kind=events.shard.flush`](../../../packages/hub/src/events/shard.ts#L133).

**Errors.** [`Missing transient shard payload`](../../../packages/hub/src/events/shard.ts#L93).

#### [packages/hub/src/events/storage.ts](../../../packages/hub/src/events/storage.ts)

Defines the synchronous EventSql adapter for SQLite reads, writes and transactions.

**Exports.** [`Value`](../../../packages/hub/src/events/storage.ts#L1) (type), [`EventStorage`](../../../packages/hub/src/events/storage.ts#L2) (interface), [`EventSql`](../../../packages/hub/src/events/storage.ts#L9) (class).

**Declarations and members.** [`EventSql.storage`](../../../packages/hub/src/events/storage.ts#L10), [`EventSql.constructor`](../../../packages/hub/src/events/storage.ts#L11), [`EventSql.run`](../../../packages/hub/src/events/storage.ts#L14), [`EventSql.one`](../../../packages/hub/src/events/storage.ts#L17), [`EventSql.rows`](../../../packages/hub/src/events/storage.ts#L21), [`EventSql.atomic`](../../../packages/hub/src/events/storage.ts#L24).

**Proof and durability boundaries.** [`this.storage.transactionSync · EventSql.atomic`](../../../packages/hub/src/events/storage.ts#L25).

### `packages/hub/src`

#### [packages/hub/src/first-attach.ts](../../../packages/hub/src/first-attach.ts)

Verifies and applies signed seed placement for the first account attachment.

**Exports.** [`requiresFirstAttachSeed`](../../../packages/hub/src/first-attach.ts#L36) (function), [`handleFirstAttachRequest`](../../../packages/hub/src/first-attach.ts#L61) (function).

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../packages/hub/src/first-attach.ts#L1), [`@hudson/protocol/crypto`](../../../packages/hub/src/first-attach.ts#L2), [`@hudson/protocol/hub`](../../../packages/hub/src/first-attach.ts#L3), [`@hudson/protocol/ids`](../../../packages/hub/src/first-attach.ts#L9), [`@hudson/shared/clock`](../../../packages/hub/src/first-attach.ts#L10), [`@hudson/shared/sql`](../../../packages/hub/src/first-attach.ts#L11), [`./auth.ts`](../../../packages/hub/src/first-attach.ts#L12), [`./placement.ts`](../../../packages/hub/src/first-attach.ts#L13).

**Declarations and members.** [`AttachContext`](../../../packages/hub/src/first-attach.ts#L15) (interface), [`AttachmentState`](../../../packages/hub/src/first-attach.ts#L22) (interface), [`headers`](../../../packages/hub/src/first-attach.ts#L31), [`errorResponse`](../../../packages/hub/src/first-attach.ts#L32) (function), [`validateRows`](../../../packages/hub/src/first-attach.ts#L44) (function).

#### [packages/hub/src/free-quota.ts](../../../packages/hub/src/free-quota.ts)

Recognizes platform daily rate cap failures and renders the free-plan allowance.

**Exports.** [`dailyAllowance`](../../../packages/hub/src/free-quota.ts#L3) (function), [`platformDailyCap`](../../../packages/hub/src/free-quota.ts#L7) (function), [`dailyCapResponse`](../../../packages/hub/src/free-quota.ts#L15) (function).

**Direct dependencies.** [`@hudson/protocol/hub`](../../../packages/hub/src/free-quota.ts#L1).

**Contract literals.** [`kind=daily_cap`](../../../packages/hub/src/free-quota.ts#L4), [`kind=daily_cap`](../../../packages/hub/src/free-quota.ts#L17).

#### [packages/hub/src/generation.ts](../../../packages/hub/src/generation.ts)

Maintains sandbox boot and rotation claims, records keeper turnover attempts, and returns generation facts for the edge to sign.

**Exports.** [`initializeGenerations`](../../../packages/hub/src/generation.ts#L14) (function), [`recordGenerationClaim`](../../../packages/hub/src/generation.ts#L28) (function), [`acceptTurnover`](../../../packages/hub/src/generation.ts#L49) (function), [`handleGeneration`](../../../packages/hub/src/generation.ts#L218) (function).

**Direct dependencies.** [`@hudson/protocol/ids`](../../../packages/hub/src/generation.ts#L1), [`@hudson/protocol/keeper`](../../../packages/hub/src/generation.ts#L2), [`@hudson/shared/sql`](../../../packages/hub/src/generation.ts#L8), [`zod`](../../../packages/hub/src/generation.ts#L9), [`./host-authority.ts`](../../../packages/hub/src/generation.ts#L10), [`./auth.ts`](../../../packages/hub/src/generation.ts#L11), [`./request-body.ts`](../../../packages/hub/src/generation.ts#L12).

**Declarations and members.** [`turnoverEvent`](../../../packages/hub/src/generation.ts#L41), [`generationState`](../../../packages/hub/src/generation.ts#L143) (function).

**Headers.** [`x-hudson-keeper`](../../../packages/hub/src/generation.ts#L50), [`x-hudson-keeper-internal`](../../../packages/hub/src/generation.ts#L54), [`x-hudson-generation-epoch`](../../../packages/hub/src/generation.ts#L139), [`x-hudson-scope`](../../../packages/hub/src/generation.ts#L232).

**Schema changes.** [`CREATE TABLE sandbox_generation_claims`](../../../packages/hub/src/generation.ts#L16), [`CREATE TABLE sandbox_turnover_attempts`](../../../packages/hub/src/generation.ts#L19), [`CREATE UNIQUE INDEX sandbox_turnover_live`](../../../packages/hub/src/generation.ts#L22).

**Schema literals.** [`["started", "created", "destroyed"]`](../../../packages/hub/src/generation.ts#L42).

#### [packages/hub/src/git-installation.ts](../../../packages/hub/src/git-installation.ts)

Admits coding-app installation token exchange and checks bounded repo and installed app authority.

**Exports.** [`GitInstallationEnvironment`](../../../packages/hub/src/git-installation.ts#L18) (interface), [`gitInstallationToken`](../../../packages/hub/src/git-installation.ts#L27) (function).

**Re-exports.** [`registerCodingApp`](../../../packages/hub/src/git-installation.ts#L16) from `./git-registration.ts`.

**Direct dependencies.** [`@hudson/protocol/ids`](../../../packages/hub/src/git-installation.ts#L1), [`@hudson/protocol/hub`](../../../packages/hub/src/git-installation.ts#L2), [`./events/github-app.ts`](../../../packages/hub/src/git-installation.ts#L11), [`./events/sentinel.ts`](../../../packages/hub/src/git-installation.ts#L12), [`./request-body.ts`](../../../packages/hub/src/git-installation.ts#L13), [`./ingress/hook.ts`](../../../packages/hub/src/git-installation.ts#L14).

**Declarations and members.** [`answer`](../../../packages/hub/src/git-installation.ts#L25).

**Paths.** [`/access_tokens`](../../../packages/hub/src/git-installation.ts#L79).

**Headers.** [`x-github-api-version`](../../../packages/hub/src/git-installation.ts#L89).

**Contract literals.** [`method=POST`](../../../packages/hub/src/git-installation.ts#L81).

#### [packages/hub/src/git-registration.ts](../../../packages/hub/src/git-registration.ts)

Converts or confirms coding-app registration and updates Worker install bindings under retry rules.

**Exports.** [`gitRegistrationSchedule`](../../../packages/hub/src/git-registration.ts#L17), [`registerCodingApp`](../../../packages/hub/src/git-registration.ts#L32) (function).

**Direct dependencies.** [`@hudson/protocol/hub`](../../../packages/hub/src/git-registration.ts#L1), [`@hudson/protocol/crypto`](../../../packages/hub/src/git-registration.ts#L9), [`@hudson/shared/retry`](../../../packages/hub/src/git-registration.ts#L10), [`@hudson/shared/clock`](../../../packages/hub/src/git-registration.ts#L11), [`./events/github-app.ts`](../../../packages/hub/src/git-registration.ts#L12), [`./events/sentinel.ts`](../../../packages/hub/src/git-registration.ts#L13), [`./git-installation.ts`](../../../packages/hub/src/git-registration.ts#L14), [`./request-body.ts`](../../../packages/hub/src/git-registration.ts#L15).

**Declarations and members.** [`encoder`](../../../packages/hub/src/git-registration.ts#L25), [`response`](../../../packages/hub/src/git-registration.ts#L26), [`textSecret`](../../../packages/hub/src/git-registration.ts#L31), [`registerCodingApp.onError`](../../../packages/hub/src/git-registration.ts#L125).

**Paths.** [`/workers/scripts/`](../../../packages/hub/src/git-registration.ts#L94), [`/secrets-bulk`](../../../packages/hub/src/git-registration.ts#L96), [`/app-manifests/`](../../../packages/hub/src/git-registration.ts#L134), [`/conversions`](../../../packages/hub/src/git-registration.ts#L134), [`/app/installations/`](../../../packages/hub/src/git-registration.ts#L162).

**Proof and durability boundaries.** [`constantTimeEqual · registerCodingApp`](../../../packages/hub/src/git-registration.ts#L45).

**Headers.** [`x-github-api-version`](../../../packages/hub/src/git-registration.ts#L76).

**Contract literals.** [`kind=exponential`](../../../packages/hub/src/git-registration.ts#L18), [`type=secret_text`](../../../packages/hub/src/git-registration.ts#L31), [`error=setup_inactive`](../../../packages/hub/src/git-registration.ts#L40), [`error=invalid_setup`](../../../packages/hub/src/git-registration.ts#L53), [`error=invalid`](../../../packages/hub/src/git-registration.ts#L56), [`method=PATCH`](../../../packages/hub/src/git-registration.ts#L98), [`error=existing_registration`](../../../packages/hub/src/git-registration.ts#L132), [`error=wrong_owner`](../../../packages/hub/src/git-registration.ts#L137), [`error=registration_pending`](../../../packages/hub/src/git-registration.ts#L147), [`error=existing_installation`](../../../packages/hub/src/git-registration.ts#L149), [`error=installation_in_use`](../../../packages/hub/src/git-registration.ts#L155), [`error=wrong_installation`](../../../packages/hub/src/git-registration.ts#L169), [`error=registration_failed`](../../../packages/hub/src/git-registration.ts#L186).

**Errors.** [`github_setup_failed`](../../../packages/hub/src/git-registration.ts#L83), [`secret_write_temporarily_unavailable`](../../../packages/hub/src/git-registration.ts#L109), [`secret_write_failed`](../../../packages/hub/src/git-registration.ts#L110).

#### [packages/hub/src/head-attestations.ts](../../../packages/hub/src/head-attestations.ts)

Verifies, stores and reads authenticated membership-head evidence.

**Exports.** [`HeadAttestationReceipt`](../../../packages/hub/src/head-attestations.ts#L14) (type), [`readHeadAttestations`](../../../packages/hub/src/head-attestations.ts#L44) (function), [`AccountHeadAttestations`](../../../packages/hub/src/head-attestations.ts#L56) (class).

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../packages/hub/src/head-attestations.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/head-attestations.ts#L2), [`@hudson/protocol/trust`](../../../packages/hub/src/head-attestations.ts#L3), [`@hudson/shared/clock`](../../../packages/hub/src/head-attestations.ts#L10), [`@hudson/shared/sql`](../../../packages/hub/src/head-attestations.ts#L11).

**Declarations and members.** [`Actor`](../../../packages/hub/src/head-attestations.ts#L13) (type), [`LogRow`](../../../packages/hub/src/head-attestations.ts#L21) (type), [`encodeHash`](../../../packages/hub/src/head-attestations.ts#L22) (function), [`authorized`](../../../packages/hub/src/head-attestations.ts#L29) (function), [`persisted`](../../../packages/hub/src/head-attestations.ts#L38) (function), [`AccountHeadAttestations.#sql`](../../../packages/hub/src/head-attestations.ts#L57), [`AccountHeadAttestations.#account`](../../../packages/hub/src/head-attestations.ts#L58), [`AccountHeadAttestations.#clock`](../../../packages/hub/src/head-attestations.ts#L59), [`AccountHeadAttestations.constructor`](../../../packages/hub/src/head-attestations.ts#L61), [`AccountHeadAttestations.initialize`](../../../packages/hub/src/head-attestations.ts#L67), [`AccountHeadAttestations.record`](../../../packages/hub/src/head-attestations.ts#L85), [`AccountHeadAttestations.initialize.apply`](../../../packages/hub/src/head-attestations.ts#L74).

**Schema changes.** [`CREATE TABLE IF NOT EXISTS attestations`](../../../packages/hub/src/head-attestations.ts#L76).

**Errors.** [`Invalid stored head attestation`](../../../packages/hub/src/head-attestations.ts#L40).

#### [packages/hub/src/host-authority.ts](../../../packages/hub/src/host-authority.ts)

Checks current host actor against the exact membership head, principal or dependent epoch.

**Exports.** [`hostAuthorityCurrent`](../../../packages/hub/src/host-authority.ts#L3) (function).

**Direct dependencies.** [`@hudson/shared/sql`](../../../packages/hub/src/host-authority.ts#L1), [`./auth.ts`](../../../packages/hub/src/host-authority.ts#L2).

#### [packages/hub/src/host-departure.ts](../../../packages/hub/src/host-departure.ts)

Checks removal authority and writes host departure or returns related placement facts.

**Exports.** [`hostRemovalEndpoint`](../../../packages/hub/src/host-departure.ts#L6) (function).

**Direct dependencies.** [`@hudson/protocol/hub`](../../../packages/hub/src/host-departure.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/host-departure.ts#L2), [`@hudson/shared/sql`](../../../packages/hub/src/host-departure.ts#L3), [`./auth.ts`](../../../packages/hub/src/host-departure.ts#L4).

**Headers.** [`x-hudson-scope`](../../../packages/hub/src/host-departure.ts#L21).

**Contract literals.** [`error=not_authorised`](../../../packages/hub/src/host-departure.ts#L15), [`error=invalid`](../../../packages/hub/src/host-departure.ts#L30).

**Errors.** [`Missing host departure receipt`](../../../packages/hub/src/host-departure.ts#L62).

#### [packages/hub/src/hub.ts](../../../packages/hub/src/hub.ts)

Implements AccountHub lifecycle, alarm and socket callbacks and account HTTP/internal dispatcher.

**Exports.** [`AccountHub`](../../../packages/hub/src/hub.ts#L69) (class).

**Re-exports.** [`accountSealedObject`](../../../packages/hub/src/hub.ts#L7) from `./channel-retrieval.ts`, [`custodyProofAddress`](../../../packages/hub/src/hub.ts#L13) from `./custody-proof.ts`, [`logControlOperation`](../../../packages/hub/src/hub.ts#L66) from `./operation-log.ts`, [`dailyAllowance, dailyCapResponse, platformDailyCap`](../../../packages/hub/src/hub.ts#L67) from `./free-quota.ts`.

**Direct dependencies.** [`node:events`](../../../packages/hub/src/hub.ts#L1), [`@hudson/protocol/events`](../../../packages/hub/src/hub.ts#L2), [`./commerce.ts`](../../../packages/hub/src/hub.ts#L3), [`@hudson/protocol/noise`](../../../packages/hub/src/hub.ts#L4), [`./noise-enrollment.ts`](../../../packages/hub/src/hub.ts#L5), [`./channel-retrieval.ts`](../../../packages/hub/src/hub.ts#L6), [`./ingress/endpoints.ts`](../../../packages/hub/src/hub.ts#L8), [`./channel-location.ts`](../../../packages/hub/src/hub.ts#L9), [`@hudson/protocol/keeper`](../../../packages/hub/src/hub.ts#L10), [`./generation.ts`](../../../packages/hub/src/hub.ts#L11), [`./custody-proof.ts`](../../../packages/hub/src/hub.ts#L12), [`./thread-retirement.ts`](../../../packages/hub/src/hub.ts#L14), [`./audit-witnesses.ts`](../../../packages/hub/src/hub.ts#L15), [`./host-departure.ts`](../../../packages/hub/src/hub.ts#L16), [`./channel-notice-push.ts`](../../../packages/hub/src/hub.ts#L17), [`./channel-burst.ts`](../../../packages/hub/src/hub.ts#L18), [`./channel-ledger-metrics.ts`](../../../packages/hub/src/hub.ts#L19), [`./channel-outbound-file.ts`](../../../packages/hub/src/hub.ts#L21), [`./channel-agent-tool.ts`](../../../packages/hub/src/hub.ts#L22), [`@hudson/protocol/hub`](../../../packages/hub/src/hub.ts#L23), [`./account-archive.ts`](../../../packages/hub/src/hub.ts#L28), [`./account-retirement.ts`](../../../packages/hub/src/hub.ts#L35), [`./device-code.ts`](../../../packages/hub/src/hub.ts#L36), [`./sealed-registry.ts`](../../../packages/hub/src/hub.ts#L37), [`@hudson/protocol/ids`](../../../packages/hub/src/hub.ts#L38), [`@hudson/protocol/trust`](../../../packages/hub/src/hub.ts#L39), [`@hudson/shared/clock`](../../../packages/hub/src/hub.ts#L46), [`./account.ts`](../../../packages/hub/src/hub.ts#L47), [`./first-attach.ts`](../../../packages/hub/src/hub.ts#L48), [`./blob-grants.ts`](../../../packages/hub/src/hub.ts#L49), [`./kept-blobs.ts`](../../../packages/hub/src/hub.ts#L50), [`./channels/host-answer.ts`](../../../packages/hub/src/hub.ts#L51), [`./listener-uplink.ts`](../../../packages/hub/src/hub.ts#L52), [`./keeper-notice.ts`](../../../packages/hub/src/hub.ts#L53), [`./key-wraps.ts`](../../../packages/hub/src/hub.ts#L54), [`./membership.ts`](../../../packages/hub/src/hub.ts#L56), [`./passkeys.ts`](../../../packages/hub/src/hub.ts#L57), [`./recovery.ts`](../../../packages/hub/src/hub.ts#L58), [`./push/fold-preference.ts`](../../../packages/hub/src/hub.ts#L60), [`./request-usage.ts`](../../../packages/hub/src/hub.ts#L61), [`./account-audit.ts`](../../../packages/hub/src/hub.ts#L62), [`./connector-callback.ts`](../../../packages/hub/src/hub.ts#L63), [`./free-quota.ts`](../../../packages/hub/src/hub.ts#L64).

**Declarations and members.** [`AccountHub.#usage`](../../../packages/hub/src/hub.ts#L70), [`AccountHub.#until`](../../../packages/hub/src/hub.ts#L71), [`AccountHub.#state`](../../../packages/hub/src/hub.ts#L72), [`AccountHub.#clock`](../../../packages/hub/src/hub.ts#L73), [`AccountHub.#env`](../../../packages/hub/src/hub.ts#L74), [`AccountHub.#account`](../../../packages/hub/src/hub.ts#L75), [`AccountHub.#blobs`](../../../packages/hub/src/hub.ts#L76), [`AccountHub.#kept`](../../../packages/hub/src/hub.ts#L77), [`AccountHub.#registered`](../../../packages/hub/src/hub.ts#L78), [`AccountHub.#erasing`](../../../packages/hub/src/hub.ts#L79), [`AccountHub.#deletion`](../../../packages/hub/src/hub.ts#L80), [`AccountHub.#erasureDelivery`](../../../packages/hub/src/hub.ts#L81), [`AccountHub.#loading`](../../../packages/hub/src/hub.ts#L88), [`AccountHub.#activation`](../../../packages/hub/src/hub.ts#L89), [`AccountHub.#runtimeReady`](../../../packages/hub/src/hub.ts#L90), [`AccountHub.constructor`](../../../packages/hub/src/hub.ts#L91), [`AccountHub.#storedId`](../../../packages/hub/src/hub.ts#L118), [`AccountHub.#prepare`](../../../packages/hub/src/hub.ts#L125), [`AccountHub.#activate`](../../../packages/hub/src/hub.ts#L156), [`AccountHub.#start`](../../../packages/hub/src/hub.ts#L164), [`AccountHub.#resume`](../../../packages/hub/src/hub.ts#L181), [`AccountHub.#pause`](../../../packages/hub/src/hub.ts#L190), [`AccountHub.alarm`](../../../packages/hub/src/hub.ts#L207), [`AccountHub.webSocketMessage`](../../../packages/hub/src/hub.ts#L223), [`AccountHub.webSocketClose`](../../../packages/hub/src/hub.ts#L246), [`AccountHub.webSocketError`](../../../packages/hub/src/hub.ts#L251), [`AccountHub.fetch`](../../../packages/hub/src/hub.ts#L256), [`AccountHub.#fetch`](../../../packages/hub/src/hub.ts#L268), [`AccountHub.#fetch.announceDeletion`](../../../packages/hub/src/hub.ts#L731), [`AccountHub.#fetch.disconnect`](../../../packages/hub/src/hub.ts#L771), [`AccountHub.#fetch.eraseExternal`](../../../packages/hub/src/hub.ts#L777).

**Paths.** [`/v1/token`](../../../packages/hub/src/hub.ts#L276), [`/v1/accounts`](../../../packages/hub/src/hub.ts#L279), [`/keys`](../../../packages/hub/src/hub.ts#L289), [`/setup/github/`](../../../packages/hub/src/hub.ts#L293), [`/internal/connector-callback`](../../../packages/hub/src/hub.ts#L298), [`/internal/channels/notice-push`](../../../packages/hub/src/hub.ts#L300), [`/internal/channels/burst`](../../../packages/hub/src/hub.ts#L302), [`/internal/channels/answer`](../../../packages/hub/src/hub.ts#L304), [`/internal/channels/ledger-metrics`](../../../packages/hub/src/hub.ts#L306), [`/internal/channels/resources/`](../../../packages/hub/src/hub.ts#L308), [`/internal/channels/listener/`](../../../packages/hub/src/hub.ts#L310), [`/internal/generation-turnover`](../../../packages/hub/src/hub.ts#L317), [`/internal/keepers/`](../../../packages/hub/src/hub.ts#L318), [`/v1/hub`](../../../packages/hub/src/hub.ts#L358), [`/v1/pairings`](../../../packages/hub/src/hub.ts#L365), [`/v1/pairings/`](../../../packages/hub/src/hub.ts#L365), [`/v1/webauthn/options`](../../../packages/hub/src/hub.ts#L386), [`/v1/webauthn/verify`](../../../packages/hub/src/hub.ts#L387), [`/v1/webauthn/exchange`](../../../packages/hub/src/hub.ts#L388), [`/verify`](../../../packages/hub/src/hub.ts#L393), [`/options`](../../../packages/hub/src/hub.ts#L558), [`/v1/hub/ticket`](../../../packages/hub/src/hub.ts#L620), [`/setup/github`](../../../packages/hub/src/hub.ts#L651), [`/v1/principals/`](../../../packages/hub/src/hub.ts#L718), [`/retire`](../../../packages/hub/src/hub.ts#L718), [`/approve`](../../../packages/hub/src/hub.ts#L845), [`/v1/sessions/`](../../../packages/hub/src/hub.ts#L851), [`/v1/cmd`](../../../packages/hub/src/hub.ts#L967), [`/keys/`](../../../packages/hub/src/hub.ts#L977).

**Route expressions.** [`/^\/v1\/accounts\/([^/]+)\/threads\/([^/]+)\/retire$/u`](../../../packages/hub/src/hub.ts#L686), [`/^\/v1\/accounts\/([^/]+)\/hosts\/([^/]+)\/audit-checkpoints$/u`](../../../packages/hub/src/hub.ts#L692), [`/^\/v1\/accounts\/([^/]+)\/hosts\/([^/]+)\/(placements\|departure)$/u`](../../../packages/hub/src/hub.ts#L698), [`/^\/v1\/(sessions\|sealed)\/[^/]+$/u`](../../../packages/hub/src/hub.ts#L850), [`/^\/v1\/accounts\/([^/]+)\/kept\/([^/]+)$/u`](../../../packages/hub/src/hub.ts#L872).

**Proof and durability boundaries.** [`state.setWebSocketAutoResponse · AccountHub.constructor`](../../../packages/hub/src/hub.ts#L109), [`state.blockConcurrencyWhile · AccountHub.constructor`](../../../packages/hub/src/hub.ts#L110), [`this.#state.storage.setAlarm · AccountHub.alarm`](../../../packages/hub/src/hub.ts#L221).

**Headers.** [`x-hudson-account`](../../../packages/hub/src/hub.ts#L271), [`x-hudson-register`](../../../packages/hub/src/hub.ts#L281), [`x-hudson-device-code-proof`](../../../packages/hub/src/hub.ts#L324), [`x-hudson-kept`](../../../packages/hub/src/hub.ts#L344), [`x-hudson-principal`](../../../packages/hub/src/hub.ts#L360), [`x-hudson-kid`](../../../packages/hub/src/hub.ts#L361), [`x-hudson-pairing-guest`](../../../packages/hub/src/hub.ts#L366), [`x-hudson-passkey-discovery-expiry`](../../../packages/hub/src/hub.ts#L394), [`x-hudson-recovery`](../../../packages/hub/src/hub.ts#L399), [`x-hudson-proof`](../../../packages/hub/src/hub.ts#L400), [`x-hudson-token-kind`](../../../packages/hub/src/hub.ts#L493), [`x-hudson-token-epoch`](../../../packages/hub/src/hub.ts#L494), [`x-hudson-token-resume`](../../../packages/hub/src/hub.ts#L496), [`x-hudson-scope`](../../../packages/hub/src/hub.ts#L500), [`x-hudson-account-jurisdiction`](../../../packages/hub/src/hub.ts#L675), [`x-hudson-account-jurisdiction`](../../../packages/hub/src/hub.ts#L779), [`x-hudson-account`](../../../packages/hub/src/hub.ts#L787).

**Contract literals.** [`error=deletion_pending`](../../../packages/hub/src/hub.ts#L277), [`error=unknown_account`](../../../packages/hub/src/hub.ts#L283), [`error=not_authenticated`](../../../packages/hub/src/hub.ts#L419), [`error=invalid_certificate`](../../../packages/hub/src/hub.ts#L432), [`error=invalid_placement`](../../../packages/hub/src/hub.ts#L445), [`error=invalid_epoch`](../../../packages/hub/src/hub.ts#L455), [`kind=host_kept`](../../../packages/hub/src/hub.ts#L476), [`kind=self_kept`](../../../packages/hub/src/hub.ts#L477), [`error=not_authorised`](../../../packages/hub/src/hub.ts#L489), [`error=stale_authority`](../../../packages/hub/src/hub.ts#L499), [`error=insufficient_scope`](../../../packages/hub/src/hub.ts#L502), [`error=placement_seed_pending`](../../../packages/hub/src/hub.ts#L622), [`error=resume_required`](../../../packages/hub/src/hub.ts#L650), [`method=DELETE`](../../../packages/hub/src/hub.ts#L786), [`error=home_unavailable`](../../../packages/hub/src/hub.ts#L898), [`kind=principal`](../../../packages/hub/src/hub.ts#L984).

**Errors.** [`Account erasure bindings unavailable`](../../../packages/hub/src/hub.ts#L783), [`Keeper erasure is pending`](../../../packages/hub/src/hub.ts#L792), [`Gateway erasure is pending`](../../../packages/hub/src/hub.ts#L797), [`Account blob binding is incomplete`](../../../packages/hub/src/hub.ts#L805).

**Response and close literals.** [`1011`](../../../packages/hub/src/hub.ts#L254), [`1001 Account deleting`](../../../packages/hub/src/hub.ts#L775).

### `packages/hub/src/ingress`

#### [packages/hub/src/ingress/channel-webhook.ts](../../../packages/hub/src/ingress/channel-webhook.ts)

Publishes and resolves public channel webhook routes across available jurisdictions.

**Exports.** [`channelWebhookPublisher`](../../../packages/hub/src/ingress/channel-webhook.ts#L13) (function), [`publicChannelWebhook`](../../../packages/hub/src/ingress/channel-webhook.ts#L31) (function).

**Direct dependencies.** [`zod`](../../../packages/hub/src/ingress/channel-webhook.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/ingress/channel-webhook.ts#L2), [`../listener-uplink.ts`](../../../packages/hub/src/ingress/channel-webhook.ts#L3), [`./endpoints.ts`](../../../packages/hub/src/ingress/channel-webhook.ts#L4).

**Declarations and members.** [`Bucket`](../../../packages/hub/src/ingress/channel-webhook.ts#L6) (interface), [`address`](../../../packages/hub/src/ingress/channel-webhook.ts#L11), [`routeKey`](../../../packages/hub/src/ingress/channel-webhook.ts#L12).

**Schema literals.** [`["default", "eu"]`](../../../packages/hub/src/ingress/channel-webhook.ts#L11).

#### [packages/hub/src/ingress/email-routes.ts](../../../packages/hub/src/ingress/email-routes.ts)

Publishes tokenized address routing and forwards raw email and metadata to its account.

**Exports.** [`publishMailAddress`](../../../packages/hub/src/ingress/email-routes.ts#L14) (function), [`resolveMailRoute`](../../../packages/hub/src/ingress/email-routes.ts#L40) (function), [`forwardRoutedEmail`](../../../packages/hub/src/ingress/email-routes.ts#L55) (function), [`EmailRouteObject`](../../../packages/hub/src/ingress/email-routes.ts#L84) (class).

**Direct dependencies.** [`@hudson/events/wire`](../../../packages/hub/src/ingress/email-routes.ts#L1), [`./hook.ts`](../../../packages/hub/src/ingress/email-routes.ts#L2), [`@hudson/protocol/canonical`](../../../packages/hub/src/ingress/email-routes.ts#L3), [`@hudson/protocol/crypto`](../../../packages/hub/src/ingress/email-routes.ts#L4), [`@hudson/protocol/ids`](../../../packages/hub/src/ingress/email-routes.ts#L5), [`zod`](../../../packages/hub/src/ingress/email-routes.ts#L6), [`../event-shard.ts`](../../../packages/hub/src/ingress/email-routes.ts#L7), [`../events/storage.ts`](../../../packages/hub/src/ingress/email-routes.ts#L8).

**Declarations and members.** [`routeShape`](../../../packages/hub/src/ingress/email-routes.ts#L10), [`mailHost`](../../../packages/hub/src/ingress/email-routes.ts#L11), [`path`](../../../packages/hub/src/ingress/email-routes.ts#L12), [`EmailRouteObject.#db`](../../../packages/hub/src/ingress/email-routes.ts#L85), [`EmailRouteObject.constructor`](../../../packages/hub/src/ingress/email-routes.ts#L87), [`EmailRouteObject.fetch`](../../../packages/hub/src/ingress/email-routes.ts#L91).

**Paths.** [`/route`](../../../packages/hub/src/ingress/email-routes.ts#L12).

**Headers.** [`x-hudson-account`](../../../packages/hub/src/ingress/email-routes.ts#L70).

**Schema changes.** [`CREATE TABLE IF NOT EXISTS mail_route`](../../../packages/hub/src/ingress/email-routes.ts#L107).

**Contract literals.** [`method=PUT`](../../../packages/hub/src/ingress/email-routes.ts#L31), [`method=POST`](../../../packages/hub/src/ingress/email-routes.ts#L69).

**Errors.** [`Invalid inbound email domain`](../../../packages/hub/src/ingress/email-routes.ts#L25), [`The email address route could not be registered`](../../../packages/hub/src/ingress/email-routes.ts#L36), [`The email address registry is unavailable`](../../../packages/hub/src/ingress/email-routes.ts#L51).

#### [packages/hub/src/ingress/endpoints.ts](../../../packages/hub/src/ingress/endpoints.ts)

Dispatches generic HTTP ingress, GitHub/commerce/channel endpoints, and inbound email validation.

**Exports.** [`channelEndpoint`](../../../packages/hub/src/ingress/endpoints.ts#L29) (function), [`githubSetupEndpoint`](../../../packages/hub/src/ingress/endpoints.ts#L37) (function), [`ingressFetch`](../../../packages/hub/src/ingress/endpoints.ts#L51) (function), [`ingressEmail`](../../../packages/hub/src/ingress/endpoints.ts#L103) (function).

**Direct dependencies.** [`@hudson/protocol/ids`](../../../packages/hub/src/ingress/endpoints.ts#L1), [`../events/github-app.ts`](../../../packages/hub/src/ingress/endpoints.ts#L7), [`./hook.ts`](../../../packages/hub/src/ingress/endpoints.ts#L8), [`./token.ts`](../../../packages/hub/src/ingress/endpoints.ts#L9).

**Declarations and members.** [`GithubAppEndpoint`](../../../packages/hub/src/ingress/endpoints.ts#L11) (type), [`HttpEndpoints`](../../../packages/hub/src/ingress/endpoints.ts#L12) (interface), [`method`](../../../packages/hub/src/ingress/endpoints.ts#L25) (function), [`RoutedEmail`](../../../packages/hub/src/ingress/endpoints.ts#L77) (interface), [`EmailEndpoints`](../../../packages/hub/src/ingress/endpoints.ts#L86) (interface).

**Paths.** [`/setup/github/`](../../../packages/hub/src/ingress/endpoints.ts#L43), [`/h/`](../../../packages/hub/src/ingress/endpoints.ts#L56), [`/.well-known/http-message-signatures-directory`](../../../packages/hub/src/ingress/endpoints.ts#L57).

**Proof and durability boundaries.** [`message.setReject · ingressEmail`](../../../packages/hub/src/ingress/endpoints.ts#L111).

**Errors.** [`Email ingress temporarily unavailable`](../../../packages/hub/src/ingress/endpoints.ts#L133).

#### [packages/hub/src/ingress/github-deployment.ts](../../../packages/hub/src/ingress/github-deployment.ts)

Coordinates browser setup, app authority, installation links and authenticated deployment-hook ingress.

**Exports.** [`githubDeploymentRouter`](../../../packages/hub/src/ingress/github-deployment.ts#L79) (function), [`GithubDeploymentPorts`](../../../packages/hub/src/ingress/github-deployment.ts#L106) (interface), [`githubDeployment`](../../../packages/hub/src/ingress/github-deployment.ts#L124) (function).

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../packages/hub/src/ingress/github-deployment.ts#L1), [`@hudson/protocol/crypto`](../../../packages/hub/src/ingress/github-deployment.ts#L2), [`@hudson/protocol/ids`](../../../packages/hub/src/ingress/github-deployment.ts#L3), [`@hudson/protocol/trust/seal`](../../../packages/hub/src/ingress/github-deployment.ts#L11), [`../auth.ts`](../../../packages/hub/src/ingress/github-deployment.ts#L12), [`../events/github-app.ts`](../../../packages/hub/src/ingress/github-deployment.ts#L13), [`../events/hooks.ts`](../../../packages/hub/src/ingress/github-deployment.ts#L14), [`../events/intake.ts`](../../../packages/hub/src/ingress/github-deployment.ts#L15), [`../events/storage.ts`](../../../packages/hub/src/ingress/github-deployment.ts#L16), [`../listener-uplink.ts`](../../../packages/hub/src/ingress/github-deployment.ts#L17), [`./github-gateway.ts`](../../../packages/hub/src/ingress/github-deployment.ts#L18), [`./hook.ts`](../../../packages/hub/src/ingress/github-deployment.ts#L19), [`./token.ts`](../../../packages/hub/src/ingress/github-deployment.ts#L20).

**Declarations and members.** [`prefix`](../../../packages/hub/src/ingress/github-deployment.ts#L22), [`cookie`](../../../packages/hub/src/ingress/github-deployment.ts#L23), [`lifetime`](../../../packages/hub/src/ingress/github-deployment.ts#L24), [`enc`](../../../packages/hub/src/ingress/github-deployment.ts#L25), [`Setup`](../../../packages/hub/src/ingress/github-deployment.ts#L26) (type), [`Auth`](../../../packages/hub/src/ingress/github-deployment.ts#L38) (type), [`Part`](../../../packages/hub/src/ingress/github-deployment.ts#L42) (type), [`GithubSetupRejected`](../../../packages/hub/src/ingress/github-deployment.ts#L44) (`extends Error`), [`random`](../../../packages/hub/src/ingress/github-deployment.ts#L45) (function), [`hash`](../../../packages/hub/src/ingress/github-deployment.ts#L48) (function), [`route`](../../../packages/hub/src/ingress/github-deployment.ts#L51) (function), [`failed`](../../../packages/hub/src/ingress/github-deployment.ts#L73) (function), [`githubDeployment.hook`](../../../packages/hub/src/ingress/github-deployment.ts#L142), [`githubDeployment.aad`](../../../packages/hub/src/ingress/github-deployment.ts#L150), [`githubDeployment.data`](../../../packages/hub/src/ingress/github-deployment.ts#L158), [`githubDeployment.begin`](../../../packages/hub/src/ingress/github-deployment.ts#L171), [`githubDeployment.handle`](../../../packages/hub/src/ingress/github-deployment.ts#L231), [`githubDeployment.handle.key`](../../../packages/hub/src/ingress/github-deployment.ts#L308), [`githubDeployment.handle.owner`](../../../packages/hub/src/ingress/github-deployment.ts#L309), [`githubDeployment.handle.connect`](../../../packages/hub/src/ingress/github-deployment.ts#L317), [`githubDeployment.handle.manifest`](../../../packages/hub/src/ingress/github-deployment.ts#L325), [`githubDeployment.handle.fetch`](../../../packages/hub/src/ingress/github-deployment.ts#L333), [`githubDeployment.handle.activate`](../../../packages/hub/src/ingress/github-deployment.ts#L334), [`githubDeployment.comment`](../../../packages/hub/src/ingress/github-deployment.ts#L356), [`githubDeployment.beginEndpoint`](../../../packages/hub/src/ingress/github-deployment.ts#L380).

**Paths.** [`/setup/github/`](../../../packages/hub/src/ingress/github-deployment.ts#L22), [`/github/issues`](../../../packages/hub/src/ingress/github-deployment.ts#L280), [`/github/sources`](../../../packages/hub/src/ingress/github-deployment.ts#L280), [`/h/`](../../../packages/hub/src/ingress/github-deployment.ts#L329), [`/v1/accounts/`](../../../packages/hub/src/ingress/github-deployment.ts#L382), [`/setup/github`](../../../packages/hub/src/ingress/github-deployment.ts#L382).

**Proof and durability boundaries.** [`openObject · githubDeployment.data`](../../../packages/hub/src/ingress/github-deployment.ts#L159), [`sealObject · githubDeployment.begin`](../../../packages/hub/src/ingress/github-deployment.ts#L191).

**Headers.** [`x-hudson-account`](../../../packages/hub/src/ingress/github-deployment.ts#L100).

**Errors.** [`GitHub deployment requires its configured HTTPS origin`](../../../packages/hub/src/ingress/github-deployment.ts#L127), [`GitHub setup ownership changed`](../../../packages/hub/src/ingress/github-deployment.ts#L318), [`GitHub hook authority changed`](../../../packages/hub/src/ingress/github-deployment.ts#L346).

#### [packages/hub/src/ingress/github-gateway.ts](../../../packages/hub/src/ingress/github-gateway.ts)

Calls the channel gateway for deployment app requests and serves the account owner-control endpoint.

**Exports.** [`githubOwnerControlUrl`](../../../packages/hub/src/ingress/github-gateway.ts#L15), [`GithubGatewayUnavailable`](../../../packages/hub/src/ingress/github-gateway.ts#L17) (`extends Error`), [`githubGateway`](../../../packages/hub/src/ingress/github-gateway.ts#L19) (function), [`githubOwnerEndpoint`](../../../packages/hub/src/ingress/github-gateway.ts#L61) (function).

**Direct dependencies.** [`@hudson/events/wire`](../../../packages/hub/src/ingress/github-gateway.ts#L1), [`@hudson/protocol/events`](../../../packages/hub/src/ingress/github-gateway.ts#L2), [`@hudson/protocol/ids`](../../../packages/hub/src/ingress/github-gateway.ts#L3), [`../channels/control.ts`](../../../packages/hub/src/ingress/github-gateway.ts#L10), [`../events/github-channel-setup.ts`](../../../packages/hub/src/ingress/github-gateway.ts#L11), [`../listener-uplink.ts`](../../../packages/hub/src/ingress/github-gateway.ts#L12), [`./hook.ts`](../../../packages/hub/src/ingress/github-gateway.ts#L13).

**Declarations and members.** [`githubGateway.available`](../../../packages/hub/src/ingress/github-gateway.ts#L26), [`githubGateway.connect`](../../../packages/hub/src/ingress/github-gateway.ts#L40), [`githubGateway.comment`](../../../packages/hub/src/ingress/github-gateway.ts#L48).

**Paths.** [`/github`](../../../packages/hub/src/ingress/github-gateway.ts#L50).

**Contract literals.** [`method=POST`](../../../packages/hub/src/ingress/github-gateway.ts#L43), [`method=POST`](../../../packages/hub/src/ingress/github-gateway.ts#L51).

**Errors.** [`GitHub account changed`](../../../packages/hub/src/ingress/github-gateway.ts#L41).

#### [packages/hub/src/ingress/github-provider.ts](../../../packages/hub/src/ingress/github-provider.ts)

Relays the constrained GitHub provider HTTP operations through the integration boundary.

**Exports.** [`githubProviderRelay`](../../../packages/hub/src/ingress/github-provider.ts#L1) (function).

**Paths.** [`/user`](../../../packages/hub/src/ingress/github-provider.ts#L15).

**Headers.** [`x-github-api-version`](../../../packages/hub/src/ingress/github-provider.ts#L27).

#### [packages/hub/src/ingress/hook.ts](../../../packages/hub/src/ingress/hook.ts)

Parses and authenticates the hook route, rate/method/body checks, and dispatches bytes or staging pointer.

**Exports.** [`HookRoute`](../../../packages/hub/src/ingress/hook.ts#L4) (interface), [`HookIngressBindings`](../../../packages/hub/src/ingress/hook.ts#L16) (interface), [`bodyWithin`](../../../packages/hub/src/ingress/hook.ts#L48) (function), [`hookIngress`](../../../packages/hub/src/ingress/hook.ts#L87) (function).

**Direct dependencies.** [`@hudson/protocol/ids`](../../../packages/hub/src/ingress/hook.ts#L1), [`./token.ts`](../../../packages/hub/src/ingress/hook.ts#L2).

**Declarations and members.** [`HookLimits`](../../../packages/hub/src/ingress/hook.ts#L11) (interface), [`parseRoute`](../../../packages/hub/src/ingress/hook.ts#L32) (function).

#### [packages/hub/src/ingress/route.ts](../../../packages/hub/src/ingress/route.ts)

Re-exports ingress entry points and adapters used by the Worker.

**Re-exports.** [`publicChannelWebhook`](../../../packages/hub/src/ingress/route.ts#L1) from `./channel-webhook.ts`, [`githubSetupEndpoint, ingressEmail, ingressFetch`](../../../packages/hub/src/ingress/route.ts#L2) from `./endpoints.ts`, [`type HookIngressBindings, type HookRoute, hookIngress`](../../../packages/hub/src/ingress/route.ts#L3) from `./hook.ts`, [`IngressStaging`](../../../packages/hub/src/ingress/route.ts#L4) from `./staging.ts`, [`mintHookToken`](../../../packages/hub/src/ingress/route.ts#L5) from `./token.ts`, [`githubDeployment, githubDeploymentRouter, type GithubDeploymentPorts`](../../../packages/hub/src/ingress/route.ts#L6) from `./github-deployment.ts`, [`githubGateway, githubOwnerEndpoint`](../../../packages/hub/src/ingress/route.ts#L11) from `./github-gateway.ts`, [`channelControl, channelControlUrl, channelServiceClient`](../../../packages/hub/src/ingress/route.ts#L12) from `../channels/control.ts`, [`githubProviderRelay`](../../../packages/hub/src/ingress/route.ts#L13) from `./github-provider.ts`, [`forwardRoutedEmail, resolveMailRoute`](../../../packages/hub/src/ingress/route.ts#L14) from `./email-routes.ts`.

#### [packages/hub/src/ingress/staging.ts](../../../packages/hub/src/ingress/staging.ts)

Writes and reopens encrypted temporary hook bodies with object-name AAD and cleanup.

**Exports.** [`IngressStaging`](../../../packages/hub/src/ingress/staging.ts#L18) (class).

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../packages/hub/src/ingress/staging.ts#L1), [`@hudson/protocol/crypto`](../../../packages/hub/src/ingress/staging.ts#L2), [`@hudson/protocol/ids`](../../../packages/hub/src/ingress/staging.ts#L3), [`@hudson/protocol/trust/seal`](../../../packages/hub/src/ingress/staging.ts#L4), [`@hudson/shared/clock`](../../../packages/hub/src/ingress/staging.ts#L5).

**Declarations and members.** [`StageBucket`](../../../packages/hub/src/ingress/staging.ts#L7) (interface), [`Scope`](../../../packages/hub/src/ingress/staging.ts#L16) (type), [`IngressStaging.#bucket`](../../../packages/hub/src/ingress/staging.ts#L19), [`IngressStaging.#key`](../../../packages/hub/src/ingress/staging.ts#L20), [`IngressStaging.#clock`](../../../packages/hub/src/ingress/staging.ts#L21), [`IngressStaging.constructor`](../../../packages/hub/src/ingress/staging.ts#L22), [`IngressStaging.stage`](../../../packages/hub/src/ingress/staging.ts#L28), [`IngressStaging.read`](../../../packages/hub/src/ingress/staging.ts#L46), [`IngressStaging.discard`](../../../packages/hub/src/ingress/staging.ts#L73).

**Proof and durability boundaries.** [`sealObject · IngressStaging.stage`](../../../packages/hub/src/ingress/staging.ts#L41), [`openObject · IngressStaging.read`](../../../packages/hub/src/ingress/staging.ts#L68).

**Errors.** [`Invalid or expired ingress staging reference`](../../../packages/hub/src/ingress/staging.ts#L64), [`Missing staged webhook body`](../../../packages/hub/src/ingress/staging.ts#L66), [`Invalid staged webhook content`](../../../packages/hub/src/ingress/staging.ts#L70).

#### [packages/hub/src/ingress/token.ts](../../../packages/hub/src/ingress/token.ts)

Mints and verifies account/hook-bound bearer tokens and constant-time digest checks.

**Exports.** [`mintHookToken`](../../../packages/hub/src/ingress/token.ts#L16) (function), [`authenticateHookToken`](../../../packages/hub/src/ingress/token.ts#L33) (function), [`matchesStoredHookToken`](../../../packages/hub/src/ingress/token.ts#L48) (function).

**Direct dependencies.** [`@hudson/protocol/crypto`](../../../packages/hub/src/ingress/token.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/ingress/token.ts#L2).

**Declarations and members.** [`encoder`](../../../packages/hub/src/ingress/token.ts#L4), [`Bytes`](../../../packages/hub/src/ingress/token.ts#L5) (type), [`tag`](../../../packages/hub/src/ingress/token.ts#L7) (function).

**Proof and durability boundaries.** [`hmacSha256 · tag`](../../../packages/hub/src/ingress/token.ts#L13), [`constantTimeEqual · authenticateHookToken`](../../../packages/hub/src/ingress/token.ts#L45), [`constantTimeEqual · matchesStoredHookToken`](../../../packages/hub/src/ingress/token.ts#L52).

**Errors.** [`ingress key requires at least 32 bytes`](../../../packages/hub/src/ingress/token.ts#L8).

### `packages/hub/src`

#### [packages/hub/src/keeper-notice.ts](../../../packages/hub/src/keeper-notice.ts)

Handles keeper attention/loss receipts, directory updates, current placement, and push.

**Exports.** [`keeperNoticeMigrations`](../../../packages/hub/src/keeper-notice.ts#L81), [`deliverKeeperPlacementAttention`](../../../packages/hub/src/keeper-notice.ts#L178) (function), [`handleKeeperNotice`](../../../packages/hub/src/keeper-notice.ts#L234) (function).

**Direct dependencies.** [`@hudson/protocol/keeper`](../../../packages/hub/src/keeper-notice.ts#L1), [`./sealed-registry.ts`](../../../packages/hub/src/keeper-notice.ts#L2), [`@hudson/protocol/arbiter`](../../../packages/hub/src/keeper-notice.ts#L3), [`@hudson/protocol/ids`](../../../packages/hub/src/keeper-notice.ts#L4), [`@hudson/protocol/trust`](../../../packages/hub/src/keeper-notice.ts#L14), [`@hudson/shared/ids`](../../../packages/hub/src/keeper-notice.ts#L15), [`@hudson/shared/sql`](../../../packages/hub/src/keeper-notice.ts#L16), [`./account.ts`](../../../packages/hub/src/keeper-notice.ts#L17), [`./alarm.ts`](../../../packages/hub/src/keeper-notice.ts#L18), [`./keeper/adapter.ts`](../../../packages/hub/src/keeper-notice.ts#L19), [`./push/system.ts`](../../../packages/hub/src/keeper-notice.ts#L20).

**Declarations and members.** [`Notice`](../../../packages/hub/src/keeper-notice.ts#L22) (type), [`LossReceipt`](../../../packages/hub/src/keeper-notice.ts#L23) (interface), [`AuthorityRow`](../../../packages/hub/src/keeper-notice.ts#L31) (interface), [`deny`](../../../packages/hub/src/keeper-notice.ts#L38) (function), [`invalid`](../../../packages/hub/src/keeper-notice.ts#L41) (function), [`parseNotice`](../../../packages/hub/src/keeper-notice.ts#L44) (function), [`lossCommand`](../../../packages/hub/src/keeper-notice.ts#L98) (function), [`lossKey`](../../../packages/hub/src/keeper-notice.ts#L101) (function), [`lossReceipt`](../../../packages/hub/src/keeper-notice.ts#L109) (function), [`authorityRow`](../../../packages/hub/src/keeper-notice.ts#L115) (function), [`currentAuthority`](../../../packages/hub/src/keeper-notice.ts#L132) (function), [`queueAttention`](../../../packages/hub/src/keeper-notice.ts#L153) (function), [`keeperNoticeMigrations.apply`](../../../packages/hub/src/keeper-notice.ts#L84), [`queueAttention.now`](../../../packages/hub/src/keeper-notice.ts#L159).

**Route expressions.** [`/^\/internal\/keepers\/([^/]+)\/deposit\/([^/]+)$/u`](../../../packages/hub/src/keeper-notice.ts#L242), [`/^\/internal\/keepers\/([^/]+)\/(lost\|attention)$/u`](../../../packages/hub/src/keeper-notice.ts#L267).

**Proof and durability boundaries.** [`runtime.alarm.withTransaction · deliverKeeperPlacementAttention`](../../../packages/hub/src/keeper-notice.ts#L187), [`runtime.alarm.withTransaction · handleKeeperNotice`](../../../packages/hub/src/keeper-notice.ts#L289).

**Schema changes.** [`CREATE TABLE IF NOT EXISTS keeper_loss_receipts`](../../../packages/hub/src/keeper-notice.ts#L85), [`CREATE TABLE IF NOT EXISTS keeper_attention_receipts`](../../../packages/hub/src/keeper-notice.ts#L90).

**Switch cases.** [`unreachable`](../../../packages/hub/src/keeper-notice.ts#L69), [`refused`](../../../packages/hub/src/keeper-notice.ts#L70), [`rate_limited`](../../../packages/hub/src/keeper-notice.ts#L71), [`not_found`](../../../packages/hub/src/keeper-notice.ts#L72), [`quota_exceeded`](../../../packages/hub/src/keeper-notice.ts#L73), [`unavailable`](../../../packages/hub/src/keeper-notice.ts#L74), [`lost`](../../../packages/hub/src/keeper-notice.ts#L75).

**Contract literals.** [`kind=keeper`](../../../packages/hub/src/keeper-notice.ts#L104), [`reason=lost`](../../../packages/hub/src/keeper-notice.ts#L204), [`kind=DIR_SUB`](../../../packages/hub/src/keeper-notice.ts#L225), [`kind=keeper`](../../../packages/hub/src/keeper-notice.ts#L337).

### `packages/hub/src/keeper-providers`

#### [packages/hub/src/keeper-providers/fly-adapter.ts](../../../packages/hub/src/keeper-providers/fly-adapter.ts)

Implements Fly machine/volume/exec operations with ownership labels, idempotent recovery and result mapping.

**Exports.** [`flyFailure`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L29) (function), [`flyKeeperAdapter`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L81) (function).

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L1), [`@hudson/protocol/keeper`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L2), [`../keeper/adapter.ts`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L9).

**Declarations and members.** [`Transport`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L17) (type), [`ObjectFields`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L18) (type), [`FlyError`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L20) (`extends Error`), [`FlyError.reason`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L21), [`FlyError.httpStatus`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L22), [`FlyError.constructor`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L23), [`object`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L40) (function), [`requireScope`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L45) (function), [`attempt`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L48) (function), [`machineState`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L66) (function), [`flyKeeperAdapter.boundHandle`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L92), [`flyKeeperAdapter.client`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L100), [`flyKeeperAdapter.client.request`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L103), [`flyKeeperAdapter.client.readVolume`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L121), [`flyKeeperAdapter.client.inspectVolume`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L135), [`flyKeeperAdapter.client.listOwned`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L140), [`flyKeeperAdapter.client.verifyMachine`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L149), [`flyKeeperAdapter.client.inspect`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L178), [`flyKeeperAdapter.client.daemonStatus`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L201), [`flyKeeperAdapter.client.started`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L225), [`flyKeeperAdapter.resize`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L244), [`flyKeeperAdapter.reconcileGenerations`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L281), [`flyKeeperAdapter.pause`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L325), [`flyKeeperAdapter.get`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L341), [`flyKeeperAdapter.daemon`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L347), [`flyKeeperAdapter.resume`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L372), [`flyKeeperAdapter.create`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L387), [`flyKeeperAdapter.releaseStorage`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L448), [`flyKeeperAdapter.destroy`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L467).

**Paths.** [`/volumes/`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L124), [`/machines?`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L145), [`/workspace`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L166), [`/workspace/.hudson`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L169), [`/machines/`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L190), [`/machines/`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L204), [`/exec`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L204), [`/machines/`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L263), [`/start`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L269), [`/machines/`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L311), [`/machines/`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L334), [`/suspend`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L334), [`/machines/`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L358), [`/exec`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L358), [`/restart`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L381), [`/start`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L381), [`/machines/`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L382), [`/machines`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L422), [`/workspace`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L432), [`/workspace/.hudson`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L433), [`/volumes/`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L459), [`/machines/`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L474).

**Switch cases.** [`started`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L68), [`suspended`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L70), [`stopped`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L72), [`destroyed`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L74).

**Contract literals.** [`reason=unreachable`](../../../packages/hub/src/keeper-providers/fly-adapter.ts#L63).

#### [packages/hub/src/keeper-providers/fly-grant.ts](../../../packages/hub/src/keeper-providers/fly-grant.ts)

Decodes the opened deposit and checks its enrolled recipe, machine and resize binding against keeper state.

**Exports.** [`openFlyKeeperGrant`](../../../packages/hub/src/keeper-providers/fly-grant.ts#L5) (function).

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../packages/hub/src/keeper-providers/fly-grant.ts#L1), [`@hudson/protocol/keeper`](../../../packages/hub/src/keeper-providers/fly-grant.ts#L2), [`./fly-adapter.ts`](../../../packages/hub/src/keeper-providers/fly-grant.ts#L3).

**Errors.** [`Invalid sealed Fly enrollment`](../../../packages/hub/src/keeper-providers/fly-grant.ts#L7), [`Fly grant does not match armed sandbox`](../../../packages/hub/src/keeper-providers/fly-grant.ts#L19), [`Fly resize receipt does not match the enrolled sandbox`](../../../packages/hub/src/keeper-providers/fly-grant.ts#L29).

#### [packages/hub/src/keeper-providers/fly-provision.ts](../../../packages/hub/src/keeper-providers/fly-provision.ts)

Creates a first Fly keeper machine and workspace with effect-derived identity and enrollment.

**Exports.** [`flyAppName`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L53) (function), [`flyKeeperProvision`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L57) (function).

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L2), [`@hudson/protocol/keeper`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L3), [`@hudson/protocol/trust`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L4), [`zod`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L5), [`../keeper/adapter.ts`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L6), [`./fly-adapter.ts`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L12).

**Declarations and members.** [`Transport`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L14) (type), [`Provision`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L15) (type), [`machinesApi`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L17), [`machineName`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L18), [`volumeName`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L19), [`enrollmentPath`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L20), [`defaultDiskGb`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L21), [`Refusal`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L23) (`extends Error`), [`Refusal.reason`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L24), [`Refusal.httpStatus`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L25), [`Refusal.constructor`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L26), [`volume`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L32), [`machine`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L38), [`execution`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L43), [`guestIdentity`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L48), [`flyKeeperProvision.call`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L70), [`flyKeeperProvision.json`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L87), [`flyKeeperProvision.ensureApp`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L90), [`flyKeeperProvision.ensureVolume`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L97), [`flyKeeperProvision.ensureMachine`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L111), [`flyKeeperProvision.readIdentity`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L144).

**Paths.** [`/run/hudson/enroll.json`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L20), [`/volumes`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L98), [`/machines?`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L118), [`/machines`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L123), [`/workspace`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L129), [`/workspace/.hudson`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L130), [`/machines/`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L146), [`/wait?state=started&timeout=60`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L146), [`/exec`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L151).

**Schema literals.** [`"EC"`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L50).

**Contract literals.** [`reason=refused`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L62), [`reason=unavailable`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L201), [`reason=unreachable`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L202).

**Response and close literals.** [`POST`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L104), [`POST`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L123), [`POST`](../../../packages/hub/src/keeper-providers/fly-provision.ts#L151).

#### [packages/hub/src/keeper-providers/fly.ts](../../../packages/hub/src/keeper-providers/fly.ts)

Exports the Fly keeper adapter, escrow grant, provision and enrollment contracts.

**Re-exports.** [`flyKeeperAdapter`](../../../packages/hub/src/keeper-providers/fly.ts#L1) from `./fly-adapter.ts`, [`openFlyKeeperGrant`](../../../packages/hub/src/keeper-providers/fly.ts#L2) from `./fly-grant.ts`, [`flyAppName, flyKeeperProvision`](../../../packages/hub/src/keeper-providers/fly.ts#L3) from `./fly-provision.ts`, [`parseFlyKeeperEnrollment, sealFlyKeeperGrant, type FlyKeeperEnrollment`](../../../packages/hub/src/keeper-providers/fly.ts#L4) from `@hudson/protocol/keeper`.

### `packages/hub/src/keeper`

#### [packages/hub/src/keeper/adapter.ts](../../../packages/hub/src/keeper/adapter.ts)

Defines provider states, effects, renew/capture/restore, provisioning and notification ports.

**Exports.** [`KeeperMachineState`](../../../packages/hub/src/keeper/adapter.ts#L10) (type), [`KeeperFailureReason`](../../../packages/hub/src/keeper/adapter.ts#L11) (type), [`KeeperProviderResult`](../../../packages/hub/src/keeper/adapter.ts#L18) (type), [`KeeperRestore`](../../../packages/hub/src/keeper/adapter.ts#L21) (type), [`KeeperEffect`](../../../packages/hub/src/keeper/adapter.ts#L29) (interface), [`KeeperAdapter`](../../../packages/hub/src/keeper/adapter.ts#L33) (interface), [`KeeperProvisionRequest`](../../../packages/hub/src/keeper/adapter.ts#L104) (interface), [`KeeperProvisioned`](../../../packages/hub/src/keeper/adapter.ts#L112) (interface), [`KeeperProviderBinding`](../../../packages/hub/src/keeper/adapter.ts#L118) (interface), [`KeeperNotice`](../../../packages/hub/src/keeper/adapter.ts#L130) (interface), [`KeeperTurnover`](../../../packages/hub/src/keeper/adapter.ts#L139) (type), [`KeeperBindings`](../../../packages/hub/src/keeper/adapter.ts#L147) (interface).

**Direct dependencies.** [`@hudson/protocol/ids`](../../../packages/hub/src/keeper/adapter.ts#L1), [`@hudson/protocol/keeper`](../../../packages/hub/src/keeper/adapter.ts#L2), [`@hudson/shared/clock`](../../../packages/hub/src/keeper/adapter.ts#L8).

#### [packages/hub/src/keeper/container-inactivity.ts](../../../packages/hub/src/keeper/container-inactivity.ts)

Extends keeper-managed container inactivity scheduling through the provider shim.

**Exports.** [`extendKeeperContainerInactivity`](../../../packages/hub/src/keeper/container-inactivity.ts#L8) (function).

**Direct dependencies.** [`@hudson/protocol/ids`](../../../packages/hub/src/keeper/container-inactivity.ts#L1), [`@hudson/protocol/keeper`](../../../packages/hub/src/keeper/container-inactivity.ts#L2).

**Declarations and members.** [`BoundMachine`](../../../packages/hub/src/keeper/container-inactivity.ts#L4) (type).

#### [packages/hub/src/keeper/index.ts](../../../packages/hub/src/keeper/index.ts)

Implements SandboxKeeper Durable Object authority, operation routing, reservation and provider creation.

**Exports.** [`KeeperObjectState`](../../../packages/hub/src/keeper/index.ts#L95) (interface), [`SandboxKeeper`](../../../packages/hub/src/keeper/index.ts#L101) (class), [`createSandboxKeeper`](../../../packages/hub/src/keeper/index.ts#L847) (function).

**Re-exports.** [`publishKeeperTurnover`](../../../packages/hub/src/keeper/index.ts#L21) from `./turnover.ts`, [`extendKeeperContainerInactivity`](../../../packages/hub/src/keeper/index.ts#L22) from `./container-inactivity.ts`, [`type KeeperAdapter, type KeeperBindings, type KeeperEffect, type KeeperNotice, type KeeperProviderResult, type KeeperProviderBinding, type KeeperProvisioned, type KeeperProvisionRequest, type KeeperRestore`](../../../packages/hub/src/keeper/index.ts#L32) from `./adapter.ts`.

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../packages/hub/src/keeper/index.ts#L1), [`../request-body.ts`](../../../packages/hub/src/keeper/index.ts#L2), [`@hudson/protocol/ids`](../../../packages/hub/src/keeper/index.ts#L3), [`@hudson/protocol/keeper`](../../../packages/hub/src/keeper/index.ts#L4), [`@hudson/protocol/trust`](../../../packages/hub/src/keeper/index.ts#L16), [`@hudson/shared/sql`](../../../packages/hub/src/keeper/index.ts#L17), [`../alarm.ts`](../../../packages/hub/src/keeper/index.ts#L18), [`./adapter.ts`](../../../packages/hub/src/keeper/index.ts#L19), [`./container-inactivity.ts`](../../../packages/hub/src/keeper/index.ts#L20), [`./lifecycle.ts`](../../../packages/hub/src/keeper/index.ts#L23), [`./storage.ts`](../../../packages/hub/src/keeper/index.ts#L24).

**Declarations and members.** [`Path`](../../../packages/hub/src/keeper/index.ts#L44) (type), [`timer`](../../../packages/hub/src/keeper/index.ts#L45), [`ack`](../../../packages/hub/src/keeper/index.ts#L46), [`jobsAllowsPeer`](../../../packages/hub/src/keeper/index.ts#L47) (function), [`reject`](../../../packages/hub/src/keeper/index.ts#L50) (function), [`parsePath`](../../../packages/hub/src/keeper/index.ts#L63) (function), [`verifiedProof`](../../../packages/hub/src/keeper/index.ts#L71) (function), [`SandboxKeeper.#state`](../../../packages/hub/src/keeper/index.ts#L102), [`SandboxKeeper.#bind`](../../../packages/hub/src/keeper/index.ts#L103), [`SandboxKeeper.#store`](../../../packages/hub/src/keeper/index.ts#L104), [`SandboxKeeper.#alarm`](../../../packages/hub/src/keeper/index.ts#L105), [`SandboxKeeper.#lifecycle`](../../../packages/hub/src/keeper/index.ts#L106), [`SandboxKeeper.#ready`](../../../packages/hub/src/keeper/index.ts#L107), [`SandboxKeeper.#doing`](../../../packages/hub/src/keeper/index.ts#L108), [`SandboxKeeper.#tables`](../../../packages/hub/src/keeper/index.ts#L109), [`SandboxKeeper.constructor`](../../../packages/hub/src/keeper/index.ts#L110), [`SandboxKeeper.#runKeeper`](../../../packages/hub/src/keeper/index.ts#L157), [`SandboxKeeper.#migrate`](../../../packages/hub/src/keeper/index.ts#L169), [`SandboxKeeper.alarm`](../../../packages/hub/src/keeper/index.ts#L173), [`SandboxKeeper.#authorized`](../../../packages/hub/src/keeper/index.ts#L188), [`SandboxKeeper.#schedule`](../../../packages/hub/src/keeper/index.ts#L295), [`SandboxKeeper.#eraseAccount`](../../../packages/hub/src/keeper/index.ts#L306), [`SandboxKeeper.fetch`](../../../packages/hub/src/keeper/index.ts#L325), [`SandboxKeeper.#create`](../../../packages/hub/src/keeper/index.ts#L496), [`SandboxKeeper.#route`](../../../packages/hub/src/keeper/index.ts#L609), [`SandboxKeeper.constructor.run`](../../../packages/hub/src/keeper/index.ts#L118), [`SandboxKeeper.constructor.next`](../../../packages/hub/src/keeper/index.ts#L127), [`SandboxKeeper.constructor.run`](../../../packages/hub/src/keeper/index.ts#L139), [`createSandboxKeeper.BoundSandboxKeeper`](../../../packages/hub/src/keeper/index.ts#L850), [`createSandboxKeeper.BoundSandboxKeeper.constructor`](../../../packages/hub/src/keeper/index.ts#L851).

**Paths.** [`/internal/restore-source`](../../../packages/hub/src/keeper/index.ts#L328), [`/keepers/account`](../../../packages/hub/src/keeper/index.ts#L357).

**Route expressions.** [`/^\/v1\/accounts\/([^/]+)\/keepers\/([^/]+)\/([^/]+)$/u`](../../../packages/hub/src/keeper/index.ts#L64).

**Proof and durability boundaries.** [`state.blockConcurrencyWhile · SandboxKeeper.constructor`](../../../packages/hub/src/keeper/index.ts#L147), [`this.#state.blockConcurrencyWhile · SandboxKeeper.fetch`](../../../packages/hub/src/keeper/index.ts#L459), [`this.#state.storage.transactionSync · SandboxKeeper.fetch`](../../../packages/hub/src/keeper/index.ts#L473), [`this.#state.blockConcurrencyWhile · SandboxKeeper.#create`](../../../packages/hub/src/keeper/index.ts#L520).

**Headers.** [`x-hudson-proof`](../../../packages/hub/src/keeper/index.ts#L72), [`x-hudson-thumbprint`](../../../packages/hub/src/keeper/index.ts#L73), [`x-hudson-keeper-internal`](../../../packages/hub/src/keeper/index.ts#L198), [`x-hudson-proof`](../../../packages/hub/src/keeper/index.ts#L198), [`x-hudson-keeper-scope`](../../../packages/hub/src/keeper/index.ts#L202), [`x-hudson-principal`](../../../packages/hub/src/keeper/index.ts#L203), [`x-hudson-kind`](../../../packages/hub/src/keeper/index.ts#L206), [`x-hudson-keeper-owner-release`](../../../packages/hub/src/keeper/index.ts#L211), [`x-hudson-epoch`](../../../packages/hub/src/keeper/index.ts#L238), [`x-hudson-keeper-reconcile`](../../../packages/hub/src/keeper/index.ts#L270), [`x-hudson-keeper-arm-host`](../../../packages/hub/src/keeper/index.ts#L287), [`x-hudson-keeper-arm-key`](../../../packages/hub/src/keeper/index.ts#L288), [`x-hudson-keeper-arm-epoch`](../../../packages/hub/src/keeper/index.ts#L289), [`x-hudson-account`](../../../packages/hub/src/keeper/index.ts#L307), [`x-hudson-keeper-internal`](../../../packages/hub/src/keeper/index.ts#L331), [`x-hudson-account`](../../../packages/hub/src/keeper/index.ts#L346), [`x-hudson-keeper`](../../../packages/hub/src/keeper/index.ts#L347), [`x-hudson-principal`](../../../packages/hub/src/keeper/index.ts#L435).

**Switch cases.** [`beat`](../../../packages/hub/src/keeper/index.ts#L712), [`checkpoint`](../../../packages/hub/src/keeper/index.ts#L747), [`appoint`](../../../packages/hub/src/keeper/index.ts#L758), [`mail`](../../../packages/hub/src/keeper/index.ts#L768), [`status`](../../../packages/hub/src/keeper/index.ts#L774), [`resume`](../../../packages/hub/src/keeper/index.ts#L801), [`destroy`](../../../packages/hub/src/keeper/index.ts#L810), [`disarm`](../../../packages/hub/src/keeper/index.ts#L839).

**Contract literals.** [`kind=keeper.tick`](../../../packages/hub/src/keeper/index.ts#L45), [`kind=external`](../../../packages/hub/src/keeper/index.ts#L117), [`name=ECDSA`](../../../packages/hub/src/keeper/index.ts#L246), [`state=running`](../../../packages/hub/src/keeper/index.ts#L591), [`state=running`](../../../packages/hub/src/keeper/index.ts#L638), [`kind=pause`](../../../packages/hub/src/keeper/index.ts#L657), [`state=pausing`](../../../packages/hub/src/keeper/index.ts#L669), [`state=paused`](../../../packages/hub/src/keeper/index.ts#L763), [`state=resuming`](../../../packages/hub/src/keeper/index.ts#L807), [`state=destroying`](../../../packages/hub/src/keeper/index.ts#L827).

**Response and close literals.** [`not_authorised 403`](../../../packages/hub/src/keeper/index.ts#L308), [`not_authorised 403`](../../../packages/hub/src/keeper/index.ts#L333), [`unknown_keeper 404`](../../../packages/hub/src/keeper/index.ts#L335), [`invalid 400`](../../../packages/hub/src/keeper/index.ts#L359), [`provider_unavailable 503`](../../../packages/hub/src/keeper/index.ts#L388), [`no_key_deposited 404`](../../../packages/hub/src/keeper/index.ts#L390), [`conflict 409`](../../../packages/hub/src/keeper/index.ts#L405), [`stale_epoch 409`](../../../packages/hub/src/keeper/index.ts#L469), [`invalid 400`](../../../packages/hub/src/keeper/index.ts#L502), [`conflict 409`](../../../packages/hub/src/keeper/index.ts#L512), [`provider_unavailable 503`](../../../packages/hub/src/keeper/index.ts#L517), [`invalid 400`](../../../packages/hub/src/keeper/index.ts#L620), [`conflict 409`](../../../packages/hub/src/keeper/index.ts#L624), [`provider_unavailable 503`](../../../packages/hub/src/keeper/index.ts#L625), [`unknown_keeper 404`](../../../packages/hub/src/keeper/index.ts#L648), [`stale_epoch 409`](../../../packages/hub/src/keeper/index.ts#L652), [`not_authorised 403`](../../../packages/hub/src/keeper/index.ts#L770).

#### [packages/hub/src/keeper/lifecycle.ts](../../../packages/hub/src/keeper/lifecycle.ts)

Drives keeper state and provider jobs, capture, pause, wake, resize, turnover, loss and cleanup.

**Exports.** [`keeperMinute`](../../../packages/hub/src/keeper/lifecycle.ts#L26), [`nextKeeperWake`](../../../packages/hub/src/keeper/lifecycle.ts#L43) (function), [`KeeperLifecycle`](../../../packages/hub/src/keeper/lifecycle.ts#L61) (class).

**Direct dependencies.** [`./storage.ts`](../../../packages/hub/src/keeper/lifecycle.ts#L1), [`@hudson/shared/ids`](../../../packages/hub/src/keeper/lifecycle.ts#L2), [`@hudson/shared/retry`](../../../packages/hub/src/keeper/lifecycle.ts#L3), [`@hudson/protocol/keeper`](../../../packages/hub/src/keeper/lifecycle.ts#L4), [`./adapter.ts`](../../../packages/hub/src/keeper/lifecycle.ts#L16).

**Declarations and members.** [`silence`](../../../packages/hub/src/keeper/lifecycle.ts#L27), [`attentionDelay`](../../../packages/hub/src/keeper/lifecycle.ts#L28), [`retry`](../../../packages/hub/src/keeper/lifecycle.ts#L29), [`Record`](../../../packages/hub/src/keeper/lifecycle.ts#L36) (type), [`Failure`](../../../packages/hub/src/keeper/lifecycle.ts#L37) (type), [`appointmentWake`](../../../packages/hub/src/keeper/lifecycle.ts#L39) (function), [`KeeperLifecycle.#store`](../../../packages/hub/src/keeper/lifecycle.ts#L62), [`KeeperLifecycle.#bind`](../../../packages/hub/src/keeper/lifecycle.ts#L63), [`KeeperLifecycle.#state`](../../../packages/hub/src/keeper/lifecycle.ts#L64), [`KeeperLifecycle.constructor`](../../../packages/hub/src/keeper/lifecycle.ts#L65), [`KeeperLifecycle.newJob`](../../../packages/hub/src/keeper/lifecycle.ts#L70), [`KeeperLifecycle.#notice`](../../../packages/hub/src/keeper/lifecycle.ts#L88), [`KeeperLifecycle.#provider`](../../../packages/hub/src/keeper/lifecycle.ts#L100), [`KeeperLifecycle.renew`](../../../packages/hub/src/keeper/lifecycle.ts#L135), [`KeeperLifecycle.#deleteCheckpoint`](../../../packages/hub/src/keeper/lifecycle.ts#L151), [`KeeperLifecycle.#capture`](../../../packages/hub/src/keeper/lifecycle.ts#L160), [`KeeperLifecycle.#finishCapture`](../../../packages/hub/src/keeper/lifecycle.ts#L186), [`KeeperLifecycle.#retireUnconfirmedCapture`](../../../packages/hub/src/keeper/lifecycle.ts#L212), [`KeeperLifecycle.capture`](../../../packages/hub/src/keeper/lifecycle.ts#L246), [`KeeperLifecycle.#turnover`](../../../packages/hub/src/keeper/lifecycle.ts#L264), [`KeeperLifecycle.#save`](../../../packages/hub/src/keeper/lifecycle.ts#L288), [`KeeperLifecycle.#advance`](../../../packages/hub/src/keeper/lifecycle.ts#L293), [`KeeperLifecycle.#finish`](../../../packages/hub/src/keeper/lifecycle.ts#L296), [`KeeperLifecycle.#failure`](../../../packages/hub/src/keeper/lifecycle.ts#L315), [`KeeperLifecycle.#choose`](../../../packages/hub/src/keeper/lifecycle.ts#L341), [`KeeperLifecycle.run`](../../../packages/hub/src/keeper/lifecycle.ts#L370), [`KeeperLifecycle.#step`](../../../packages/hub/src/keeper/lifecycle.ts#L428).

**Proof and durability boundaries.** [`this.#state.transactionSync · KeeperLifecycle.#capture`](../../../packages/hub/src/keeper/lifecycle.ts#L174), [`this.#state.transactionSync · KeeperLifecycle.#finishCapture`](../../../packages/hub/src/keeper/lifecycle.ts#L201), [`this.#state.transactionSync · KeeperLifecycle.#retireUnconfirmedCapture`](../../../packages/hub/src/keeper/lifecycle.ts#L234), [`this.#state.transactionSync · KeeperLifecycle.capture`](../../../packages/hub/src/keeper/lifecycle.ts#L260), [`this.#state.transactionSync · KeeperLifecycle.#finish`](../../../packages/hub/src/keeper/lifecycle.ts#L297), [`this.#state.transactionSync · KeeperLifecycle.#failure`](../../../packages/hub/src/keeper/lifecycle.ts#L316), [`this.#state.transactionSync · KeeperLifecycle.run`](../../../packages/hub/src/keeper/lifecycle.ts#L386), [`this.#state.transactionSync · KeeperLifecycle.#step`](../../../packages/hub/src/keeper/lifecycle.ts#L464).

**Switch cases.** [`guest_pause`](../../../packages/hub/src/keeper/lifecycle.ts#L452), [`reconcile`](../../../packages/hub/src/keeper/lifecycle.ts#L474), [`inspect`](../../../packages/hub/src/keeper/lifecycle.ts#L475), [`confirm`](../../../packages/hub/src/keeper/lifecycle.ts#L476), [`release_confirm`](../../../packages/hub/src/keeper/lifecycle.ts#L477), [`daemon`](../../../packages/hub/src/keeper/lifecycle.ts#L537), [`start`](../../../packages/hub/src/keeper/lifecycle.ts#L538), [`resize`](../../../packages/hub/src/keeper/lifecycle.ts#L550), [`resume`](../../../packages/hub/src/keeper/lifecycle.ts#L591), [`reboot`](../../../packages/hub/src/keeper/lifecycle.ts#L592), [`destroy`](../../../packages/hub/src/keeper/lifecycle.ts#L614), [`release`](../../../packages/hub/src/keeper/lifecycle.ts#L615), [`create`](../../../packages/hub/src/keeper/lifecycle.ts#L628), [`lost`](../../../packages/hub/src/keeper/lifecycle.ts#L720), [`release_snapshots`](../../../packages/hub/src/keeper/lifecycle.ts#L725).

**Contract literals.** [`kind=steps`](../../../packages/hub/src/keeper/lifecycle.ts#L30), [`reason=unavailable`](../../../packages/hub/src/keeper/lifecycle.ts#L111), [`reason=unreachable`](../../../packages/hub/src/keeper/lifecycle.ts#L132), [`reason=unavailable`](../../../packages/hub/src/keeper/lifecycle.ts#L145), [`kind=checkpoint`](../../../packages/hub/src/keeper/lifecycle.ts#L156), [`reason=unavailable`](../../../packages/hub/src/keeper/lifecycle.ts#L173), [`reason=unavailable`](../../../packages/hub/src/keeper/lifecycle.ts#L228), [`error=stale_epoch`](../../../packages/hub/src/keeper/lifecycle.ts#L239), [`state=unknown`](../../../packages/hub/src/keeper/lifecycle.ts#L324), [`state=resuming`](../../../packages/hub/src/keeper/lifecycle.ts#L345), [`reason=refused`](../../../packages/hub/src/keeper/lifecycle.ts#L462), [`state=paused`](../../../packages/hub/src/keeper/lifecycle.ts#L470), [`state=destroyed`](../../../packages/hub/src/keeper/lifecycle.ts#L489), [`reason=unreachable`](../../../packages/hub/src/keeper/lifecycle.ts#L496), [`state=turning_over`](../../../packages/hub/src/keeper/lifecycle.ts#L500), [`state=running`](../../../packages/hub/src/keeper/lifecycle.ts#L545), [`reason=unavailable`](../../../packages/hub/src/keeper/lifecycle.ts#L619), [`kind=machine`](../../../packages/hub/src/keeper/lifecycle.ts#L622), [`kind=checkpoint`](../../../packages/hub/src/keeper/lifecycle.ts#L641), [`kind=disk`](../../../packages/hub/src/keeper/lifecycle.ts#L648), [`state=started`](../../../packages/hub/src/keeper/lifecycle.ts#L661), [`state=created`](../../../packages/hub/src/keeper/lifecycle.ts#L682), [`state=lost`](../../../packages/hub/src/keeper/lifecycle.ts#L721).

**Errors.** [`Checkpoint reservation changed`](../../../packages/hub/src/keeper/lifecycle.ts#L203).

#### [packages/hub/src/keeper/restore.ts](../../../packages/hub/src/keeper/restore.ts)

Reads a keeper's authenticated restore-source evidence during sandbox boot.

**Exports.** [`KeeperRestoreUnavailable`](../../../packages/hub/src/keeper/restore.ts#L7) (`extends Error`), [`readBootCheckpoint`](../../../packages/hub/src/keeper/restore.ts#L8) (function).

**Direct dependencies.** [`@hudson/protocol/ids`](../../../packages/hub/src/keeper/restore.ts#L1), [`@hudson/protocol/keeper`](../../../packages/hub/src/keeper/restore.ts#L2), [`@hudson/protocol/trust`](../../../packages/hub/src/keeper/restore.ts#L3), [`@hudson/shared/sql`](../../../packages/hub/src/keeper/restore.ts#L4), [`../mail-delivery.ts`](../../../packages/hub/src/keeper/restore.ts#L5).

**Headers.** [`x-hudson-keeper-internal`](../../../packages/hub/src/keeper/restore.ts#L36), [`x-hudson-account`](../../../packages/hub/src/keeper/restore.ts#L37), [`x-hudson-keeper`](../../../packages/hub/src/keeper/restore.ts#L38).

**Contract literals.** [`method=POST`](../../../packages/hub/src/keeper/restore.ts#L34).

#### [packages/hub/src/keeper/storage.ts](../../../packages/hub/src/keeper/storage.ts)

Persists keeper rows, job steps, proof receipts, appointments, checkpoints, successor and release authority.

**Exports.** [`KeeperJobStep`](../../../packages/hub/src/keeper/storage.ts#L23) (type), [`KeeperJob`](../../../packages/hub/src/keeper/storage.ts#L39) (interface), [`KeeperSql`](../../../packages/hub/src/keeper/storage.ts#L61) (interface), [`KeeperTransaction`](../../../packages/hub/src/keeper/storage.ts#L67) (interface), [`KeeperBeatProof`](../../../packages/hub/src/keeper/storage.ts#L70) (interface), [`keeperMigrations`](../../../packages/hub/src/keeper/storage.ts#L74), [`KeeperStorage`](../../../packages/hub/src/keeper/storage.ts#L182) (class).

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../packages/hub/src/keeper/storage.ts#L1), [`@hudson/protocol/trust`](../../../packages/hub/src/keeper/storage.ts#L2), [`@hudson/protocol/keeper`](../../../packages/hub/src/keeper/storage.ts#L3), [`./adapter.ts`](../../../packages/hub/src/keeper/storage.ts#L4), [`@hudson/shared/sql`](../../../packages/hub/src/keeper/storage.ts#L5), [`../alarm.ts`](../../../packages/hub/src/keeper/storage.ts#L6), [`@hudson/protocol/hub`](../../../packages/hub/src/keeper/storage.ts#L7), [`@hudson/protocol/ids`](../../../packages/hub/src/keeper/storage.ts#L8).

**Declarations and members.** [`ownedKeeperRecord`](../../../packages/hub/src/keeper/storage.ts#L54) (function), [`KeeperStorage.sql`](../../../packages/hub/src/keeper/storage.ts#L183), [`KeeperStorage.constructor`](../../../packages/hub/src/keeper/storage.ts#L184), [`KeeperStorage.record`](../../../packages/hub/src/keeper/storage.ts#L187), [`KeeperStorage.save`](../../../packages/hub/src/keeper/storage.ts#L209), [`KeeperStorage.authorizeRelease`](../../../packages/hub/src/keeper/storage.ts#L239), [`KeeperStorage.releaseAuthority`](../../../packages/hub/src/keeper/storage.ts#L259), [`KeeperStorage.recordSuccessor`](../../../packages/hub/src/keeper/storage.ts#L272), [`KeeperStorage.successorFor`](../../../packages/hub/src/keeper/storage.ts#L281), [`KeeperStorage.forgetSuccessor`](../../../packages/hub/src/keeper/storage.ts#L291), [`KeeperStorage.recordRestoreSource`](../../../packages/hub/src/keeper/storage.ts#L294), [`KeeperStorage.checkpointHistory`](../../../packages/hub/src/keeper/storage.ts#L314), [`KeeperStorage.restoreSource`](../../../packages/hub/src/keeper/storage.ts#L331), [`KeeperStorage.finishGenerationScan`](../../../packages/hub/src/keeper/storage.ts#L348), [`KeeperStorage.admitProof`](../../../packages/hub/src/keeper/storage.ts#L358), [`KeeperStorage.proof`](../../../packages/hub/src/keeper/storage.ts#L375), [`KeeperStorage.startWindow`](../../../packages/hub/src/keeper/storage.ts#L381), [`KeeperStorage.appointment`](../../../packages/hub/src/keeper/storage.ts#L384), [`KeeperStorage.nextAppointment`](../../../packages/hub/src/keeper/storage.ts#L431), [`KeeperStorage.visibleAppointment`](../../../packages/hub/src/keeper/storage.ts#L437), [`KeeperStorage.saveRetry`](../../../packages/hub/src/keeper/storage.ts#L445), [`KeeperStorage.clearAppointments`](../../../packages/hub/src/keeper/storage.ts#L457), [`KeeperStorage.removeAppointment`](../../../packages/hub/src/keeper/storage.ts#L460), [`KeeperStorage.checkpoint`](../../../packages/hub/src/keeper/storage.ts#L463), [`KeeperStorage.retireBeyond`](../../../packages/hub/src/keeper/storage.ts#L473), [`KeeperStorage.retireDetachedSnapshot`](../../../packages/hub/src/keeper/storage.ts#L498), [`KeeperStorage.latestCheckpoint`](../../../packages/hub/src/keeper/storage.ts#L507), [`KeeperStorage.retireAll`](../../../packages/hub/src/keeper/storage.ts#L515), [`KeeperStorage.retired`](../../../packages/hub/src/keeper/storage.ts#L521), [`KeeperStorage.removeRetired`](../../../packages/hub/src/keeper/storage.ts#L528), [`KeeperStorage.job`](../../../packages/hub/src/keeper/storage.ts#L531), [`KeeperStorage.saveJob`](../../../packages/hub/src/keeper/storage.ts#L535), [`KeeperStorage.clearJob`](../../../packages/hub/src/keeper/storage.ts#L541), [`KeeperStorage.pendingCaptures`](../../../packages/hub/src/keeper/storage.ts#L545), [`KeeperStorage.capturedSnapshot`](../../../packages/hub/src/keeper/storage.ts#L560), [`KeeperStorage.retireSnapshot`](../../../packages/hub/src/keeper/storage.ts#L570), [`KeeperStorage.guestResult`](../../../packages/hub/src/keeper/storage.ts#L573), [`KeeperStorage.guestOperation`](../../../packages/hub/src/keeper/storage.ts#L582), [`KeeperStorage.finishGuestOperation`](../../../packages/hub/src/keeper/storage.ts#L599), [`KeeperStorage.clear`](../../../packages/hub/src/keeper/storage.ts#L612), [`keeperMigrations.apply`](../../../packages/hub/src/keeper/storage.ts#L77), [`keeperMigrations.apply`](../../../packages/hub/src/keeper/storage.ts#L105), [`keeperMigrations.apply`](../../../packages/hub/src/keeper/storage.ts#L113), [`keeperMigrations.apply`](../../../packages/hub/src/keeper/storage.ts#L121), [`keeperMigrations.apply`](../../../packages/hub/src/keeper/storage.ts#L135), [`keeperMigrations.apply`](../../../packages/hub/src/keeper/storage.ts#L143), [`keeperMigrations.apply`](../../../packages/hub/src/keeper/storage.ts#L159), [`keeperMigrations.apply`](../../../packages/hub/src/keeper/storage.ts#L167), [`keeperMigrations.apply`](../../../packages/hub/src/keeper/storage.ts#L175).

**Schema changes.** [`CREATE TABLE IF NOT EXISTS keeper_record`](../../../packages/hub/src/keeper/storage.ts#L78), [`CREATE TABLE IF NOT EXISTS keeper_appointments`](../../../packages/hub/src/keeper/storage.ts#L83), [`CREATE TABLE IF NOT EXISTS keeper_checkpoints`](../../../packages/hub/src/keeper/storage.ts#L86), [`CREATE TABLE IF NOT EXISTS keeper_retired_snapshots`](../../../packages/hub/src/keeper/storage.ts#L89), [`CREATE TABLE IF NOT EXISTS keeper_proofs`](../../../packages/hub/src/keeper/storage.ts#L92), [`CREATE TABLE IF NOT EXISTS keeper_job`](../../../packages/hub/src/keeper/storage.ts#L95), [`CREATE TABLE IF NOT EXISTS keeper_retry_appointment`](../../../packages/hub/src/keeper/storage.ts#L98), [`ALTER TABLE keeper_record`](../../../packages/hub/src/keeper/storage.ts#L108), [`CREATE TABLE IF NOT EXISTS keeper_guest_operations`](../../../packages/hub/src/keeper/storage.ts#L115), [`ALTER TABLE keeper_guest_operations`](../../../packages/hub/src/keeper/storage.ts#L147), [`CREATE INDEX IF NOT EXISTS keeper_capture_pending`](../../../packages/hub/src/keeper/storage.ts#L150), [`CREATE INDEX IF NOT EXISTS keeper_capture_id`](../../../packages/hub/src/keeper/storage.ts#L153), [`CREATE TABLE IF NOT EXISTS keeper_successor`](../../../packages/hub/src/keeper/storage.ts#L161), [`CREATE TABLE IF NOT EXISTS keeper_release_authority`](../../../packages/hub/src/keeper/storage.ts#L169), [`CREATE TABLE IF NOT EXISTS keeper_turnover_appointments`](../../../packages/hub/src/keeper/storage.ts#L177).

**Contract literals.** [`reason=provider_retry`](../../../packages/hub/src/keeper/storage.ts#L449), [`kind=conflict`](../../../packages/hub/src/keeper/storage.ts#L591), [`kind=complete`](../../../packages/hub/src/keeper/storage.ts#L593), [`kind=pending`](../../../packages/hub/src/keeper/storage.ts#L594), [`kind=absent`](../../../packages/hub/src/keeper/storage.ts#L595).

#### [packages/hub/src/keeper/turnover.ts](../../../packages/hub/src/keeper/turnover.ts)

Publishes keeper generation progress and handles the account's superseded-generation response.

**Exports.** [`publishKeeperTurnover`](../../../packages/hub/src/keeper/turnover.ts#L2) (function).

**Direct dependencies.** [`./adapter.ts`](../../../packages/hub/src/keeper/turnover.ts#L1).

**Headers.** [`x-hudson-account`](../../../packages/hub/src/keeper/turnover.ts#L12), [`x-hudson-keeper`](../../../packages/hub/src/keeper/turnover.ts#L13), [`x-hudson-keeper-internal`](../../../packages/hub/src/keeper/turnover.ts#L14), [`x-hudson-generation-epoch`](../../../packages/hub/src/keeper/turnover.ts#L22).

**Contract literals.** [`method=POST`](../../../packages/hub/src/keeper/turnover.ts#L9).

### `packages/hub/src`

#### [packages/hub/src/kept-blobs.ts](../../../packages/hub/src/kept-blobs.ts)

Authorizes placement-bound encrypted bundles, component access, retained bytes, and garbage work.

**Exports.** [`keptBlobBucket`](../../../packages/hub/src/kept-blobs.ts#L36) (function), [`keptBlobError`](../../../packages/hub/src/kept-blobs.ts#L59) (function), [`KeptBlobs`](../../../packages/hub/src/kept-blobs.ts#L97) (class).

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../packages/hub/src/kept-blobs.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/kept-blobs.ts#L2), [`@hudson/protocol/trust`](../../../packages/hub/src/kept-blobs.ts#L3), [`@hudson/shared/sql`](../../../packages/hub/src/kept-blobs.ts#L9), [`./alarm.ts`](../../../packages/hub/src/kept-blobs.ts#L10), [`./auth.ts`](../../../packages/hub/src/kept-blobs.ts#L11).

**Declarations and members.** [`KeptPhase`](../../../packages/hub/src/kept-blobs.ts#L13) (type), [`Bundle`](../../../packages/hub/src/kept-blobs.ts#L14) (type), [`Component`](../../../packages/hub/src/kept-blobs.ts#L26) (type), [`Bucket`](../../../packages/hub/src/kept-blobs.ts#L35) (type), [`cleanupKind`](../../../packages/hub/src/kept-blobs.ts#L48), [`pageSize`](../../../packages/hub/src/kept-blobs.ts#L49), [`garbageBatch`](../../../packages/hub/src/kept-blobs.ts#L50), [`statuses`](../../../packages/hub/src/kept-blobs.ts#L51), [`KeptError`](../../../packages/hub/src/kept-blobs.ts#L57) (type), [`decode`](../../../packages/hub/src/kept-blobs.ts#L62) (function), [`root`](../../../packages/hub/src/kept-blobs.ts#L65) (function), [`pin`](../../../packages/hub/src/kept-blobs.ts#L68), [`retained`](../../../packages/hub/src/kept-blobs.ts#L72), [`keptBlobMigrations`](../../../packages/hub/src/kept-blobs.ts#L74), [`KeptBlobs.#storage`](../../../packages/hub/src/kept-blobs.ts#L98), [`KeptBlobs.#account`](../../../packages/hub/src/kept-blobs.ts#L99), [`KeptBlobs.#initializing`](../../../packages/hub/src/kept-blobs.ts#L100), [`KeptBlobs.constructor`](../../../packages/hub/src/kept-blobs.ts#L102), [`KeptBlobs.initialize`](../../../packages/hub/src/kept-blobs.ts#L107), [`KeptBlobs.lookup`](../../../packages/hub/src/kept-blobs.ts#L119), [`KeptBlobs.key`](../../../packages/hub/src/kept-blobs.ts#L128), [`KeptBlobs.#member`](../../../packages/hub/src/kept-blobs.ts#L132), [`KeptBlobs.#target`](../../../packages/hub/src/kept-blobs.ts#L144), [`KeptBlobs.#writer`](../../../packages/hub/src/kept-blobs.ts#L161), [`KeptBlobs.#currentActor`](../../../packages/hub/src/kept-blobs.ts#L182), [`KeptBlobs.checkUpload`](../../../packages/hub/src/kept-blobs.ts#L191), [`KeptBlobs.register`](../../../packages/hub/src/kept-blobs.ts#L237), [`KeptBlobs.#components`](../../../packages/hub/src/kept-blobs.ts#L254), [`KeptBlobs.complete`](../../../packages/hub/src/kept-blobs.ts#L265), [`KeptBlobs.#reader`](../../../packages/hub/src/kept-blobs.ts#L313), [`KeptBlobs.visible`](../../../packages/hub/src/kept-blobs.ts#L328), [`KeptBlobs.authorizeRead`](../../../packages/hub/src/kept-blobs.ts#L338), [`KeptBlobs.retainedBytes`](../../../packages/hub/src/kept-blobs.ts#L342), [`KeptBlobs.list`](../../../packages/hub/src/kept-blobs.ts#L359), [`KeptBlobs.#stage`](../../../packages/hub/src/kept-blobs.ts#L408), [`KeptBlobs.hasEntries`](../../../packages/hub/src/kept-blobs.ts#L459), [`KeptBlobs.sweep`](../../../packages/hub/src/kept-blobs.ts#L467), [`KeptBlobs.releaseByPlacement`](../../../packages/hub/src/kept-blobs.ts#L522), [`KeptBlobs.attach`](../../../packages/hub/src/kept-blobs.ts#L572), [`KeptBlobs.arm`](../../../packages/hub/src/kept-blobs.ts#L577), [`keptBlobMigrations.apply`](../../../packages/hub/src/kept-blobs.ts#L77).

**Proof and durability boundaries.** [`this.#storage.transactionSync · KeptBlobs.list`](../../../packages/hub/src/kept-blobs.ts#L369), [`this.#storage.transactionSync · KeptBlobs.sweep`](../../../packages/hub/src/kept-blobs.ts#L472), [`this.#storage.transactionSync · KeptBlobs.releaseByPlacement`](../../../packages/hub/src/kept-blobs.ts#L542).

**Schema changes.** [`CREATE TABLE IF NOT EXISTS kept_bundles`](../../../packages/hub/src/kept-blobs.ts#L78), [`CREATE UNIQUE INDEX IF NOT EXISTS kept_current_exports`](../../../packages/hub/src/kept-blobs.ts#L83), [`CREATE UNIQUE INDEX IF NOT EXISTS kept_current_configs`](../../../packages/hub/src/kept-blobs.ts#L85), [`CREATE TABLE IF NOT EXISTS kept_members`](../../../packages/hub/src/kept-blobs.ts#L87), [`CREATE TABLE IF NOT EXISTS kept_garbage`](../../../packages/hub/src/kept-blobs.ts#L90).

**Contract literals.** [`kind=relay`](../../../packages/hub/src/kept-blobs.ts#L307), [`error=invalid`](../../../packages/hub/src/kept-blobs.ts#L368), [`error=not_authorised`](../../../packages/hub/src/kept-blobs.ts#L380).

**Errors.** [`Kept blob cleanup requires the BLOBS binding`](../../../packages/hub/src/kept-blobs.ts#L480).

#### [packages/hub/src/key-wraps.ts](../../../packages/hub/src/key-wraps.ts)

Admits and reads signed directory, inbound, and host-account wraps for distinct recipient classes.

**Exports.** [`AccountKeyKind`](../../../packages/hub/src/key-wraps.ts#L24) (type), [`accountKeyWrapMigrations`](../../../packages/hub/src/key-wraps.ts#L26), [`KeyWrapActor`](../../../packages/hub/src/key-wraps.ts#L39) (type), [`AccountKeyWrapRepository`](../../../packages/hub/src/key-wraps.ts#L170) (class), [`AccountKeyWrapContext`](../../../packages/hub/src/key-wraps.ts#L467) (interface), [`handleAccountKeyWrapRequest`](../../../packages/hub/src/key-wraps.ts#L472) (function).

**Direct dependencies.** [`@hudson/protocol/ids`](../../../packages/hub/src/key-wraps.ts#L1), [`@hudson/protocol/trust`](../../../packages/hub/src/key-wraps.ts#L6), [`@hudson/shared/clock`](../../../packages/hub/src/key-wraps.ts#L13), [`@hudson/shared/sql`](../../../packages/hub/src/key-wraps.ts#L14), [`./auth.ts`](../../../packages/hub/src/key-wraps.ts#L20).

**Declarations and members.** [`maxWrapBytes`](../../../packages/hub/src/key-wraps.ts#L22), [`hostAccountWrapBytes`](../../../packages/hub/src/key-wraps.ts#L23), [`KeyAddress`](../../../packages/hub/src/key-wraps.ts#L52) (interface), [`Recipient`](../../../packages/hub/src/key-wraps.ts#L57) (type), [`Snapshot`](../../../packages/hub/src/key-wraps.ts#L61) (type), [`Authority`](../../../packages/hub/src/key-wraps.ts#L65) (type), [`Failure`](../../../packages/hub/src/key-wraps.ts#L79) (type), [`Read`](../../../packages/hub/src/key-wraps.ts#L80) (type), [`thumbprint`](../../../packages/hub/src/key-wraps.ts#L84), [`credentialId`](../../../packages/hub/src/key-wraps.ts#L85), [`validEpoch`](../../../packages/hub/src/key-wraps.ts#L86), [`base64`](../../../packages/hub/src/key-wraps.ts#L87) (function), [`parseRecipient`](../../../packages/hub/src/key-wraps.ts#L93) (function), [`parseKind`](../../../packages/hub/src/key-wraps.ts#L109) (function), [`validWrap`](../../../packages/hub/src/key-wraps.ts#L116) (function), [`currentHead`](../../../packages/hub/src/key-wraps.ts#L128) (function), [`currentPrincipal`](../../../packages/hub/src/key-wraps.ts#L134) (function), [`stillEligible`](../../../packages/hub/src/key-wraps.ts#L148) (function), [`AccountKeyWrapRepository.#exec`](../../../packages/hub/src/key-wraps.ts#L171), [`AccountKeyWrapRepository.#auth`](../../../packages/hub/src/key-wraps.ts#L172), [`AccountKeyWrapRepository.#clock`](../../../packages/hub/src/key-wraps.ts#L173), [`AccountKeyWrapRepository.account`](../../../packages/hub/src/key-wraps.ts#L174), [`AccountKeyWrapRepository.constructor`](../../../packages/hub/src/key-wraps.ts#L175), [`AccountKeyWrapRepository.initialize`](../../../packages/hub/src/key-wraps.ts#L181), [`AccountKeyWrapRepository.#now`](../../../packages/hub/src/key-wraps.ts#L186), [`AccountKeyWrapRepository.#snapshot`](../../../packages/hub/src/key-wraps.ts#L189), [`AccountKeyWrapRepository.#recipient`](../../../packages/hub/src/key-wraps.ts#L217), [`AccountKeyWrapRepository.put`](../../../packages/hub/src/key-wraps.ts#L290), [`AccountKeyWrapRepository.#passkeyReader`](../../../packages/hub/src/key-wraps.ts#L343), [`AccountKeyWrapRepository.get`](../../../packages/hub/src/key-wraps.ts#L373), [`readWrap`](../../../packages/hub/src/key-wraps.ts#L442) (function), [`accountKeyWrapMigrations.apply`](../../../packages/hub/src/key-wraps.ts#L29).

**Route expressions.** [`/^\/v1\/accounts\/([^/]+)\/keys\/([^/]+)\/([^/]+)$/u`](../../../packages/hub/src/key-wraps.ts#L478).

**Schema changes.** [`CREATE TABLE IF NOT EXISTS dir_keys`](../../../packages/hub/src/key-wraps.ts#L30).

**Contract literals.** [`kind=principal`](../../../packages/hub/src/key-wraps.ts#L96), [`kind=passkey`](../../../packages/hub/src/key-wraps.ts#L100), [`kind=recovery`](../../../packages/hub/src/key-wraps.ts#L105), [`kind=key`](../../../packages/hub/src/key-wraps.ts#L228), [`kind=principal`](../../../packages/hub/src/key-wraps.ts#L252), [`kind=dependent`](../../../packages/hub/src/key-wraps.ts#L283).

#### [packages/hub/src/listener-uplink.ts](../../../packages/hub/src/listener-uplink.ts)

Authenticates listener binding and relays text frames and disconnection to the placed Gateway.

**Exports.** [`ListenerGatewayNamespace`](../../../packages/hub/src/listener-uplink.ts#L16) (interface), [`accountListenerTransport`](../../../packages/hub/src/listener-uplink.ts#L21) (function), [`accountListenerEndpoint`](../../../packages/hub/src/listener-uplink.ts#L53) (function), [`listenerUplink`](../../../packages/hub/src/listener-uplink.ts#L116) (function).

**Direct dependencies.** [`@hudson/channels/listener`](../../../packages/hub/src/listener-uplink.ts#L1), [`@hudson/events/wire`](../../../packages/hub/src/listener-uplink.ts#L6), [`@hudson/protocol/ids`](../../../packages/hub/src/listener-uplink.ts#L7), [`@hudson/protocol/trust`](../../../packages/hub/src/listener-uplink.ts#L8), [`@hudson/shared/sql`](../../../packages/hub/src/listener-uplink.ts#L9), [`./channels/control.ts`](../../../packages/hub/src/listener-uplink.ts#L10), [`./socket-peer.ts`](../../../packages/hub/src/listener-uplink.ts#L11).

**Declarations and members.** [`Stub`](../../../packages/hub/src/listener-uplink.ts#L13) (interface), [`accountListenerTransport.url`](../../../packages/hub/src/listener-uplink.ts#L22), [`accountListenerTransport.hostKey`](../../../packages/hub/src/listener-uplink.ts#L27), [`accountListenerTransport.send`](../../../packages/hub/src/listener-uplink.ts#L39), [`listenerUplink.receive`](../../../packages/hub/src/listener-uplink.ts#L118), [`listenerUplink.disconnected`](../../../packages/hub/src/listener-uplink.ts#L146).

**Route expressions.** [`/^\/internal\/channels\/listener\/([^/]+)\/(key\|frame)$/u`](../../../packages/hub/src/listener-uplink.ts#L68).

**Headers.** [`x-hudson-account`](../../../packages/hub/src/listener-uplink.ts#L25), [`x-hudson-account`](../../../packages/hub/src/listener-uplink.ts#L85).

**Contract literals.** [`name=ECDH`](../../../packages/hub/src/listener-uplink.ts#L34), [`method=POST`](../../../packages/hub/src/listener-uplink.ts#L42), [`code=invalid`](../../../packages/hub/src/listener-uplink.ts#L128), [`code=unavailable`](../../../packages/hub/src/listener-uplink.ts#L132), [`code=listener_rejected`](../../../packages/hub/src/listener-uplink.ts#L143), [`method=POST`](../../../packages/hub/src/listener-uplink.ts#L150), [`type=listener.disconnected`](../../../packages/hub/src/listener-uplink.ts#L155).

#### [packages/hub/src/mail-delivery.ts](../../../packages/hub/src/mail-delivery.ts)

Admits mailbox transports, drives offers and keeper/custodian wake, and polls terminal receipts.

**Exports.** [`KeeperMailBinding`](../../../packages/hub/src/mail-delivery.ts#L36) (interface), [`keeperMailHandoff`](../../../packages/hub/src/mail-delivery.ts#L40) (function), [`HubMailDelivery`](../../../packages/hub/src/mail-delivery.ts#L75) (class).

**Direct dependencies.** [`@hudson/protocol/hub`](../../../packages/hub/src/mail-delivery.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/mail-delivery.ts#L8), [`@hudson/shared/clock`](../../../packages/hub/src/mail-delivery.ts#L9), [`@hudson/shared/sql`](../../../packages/hub/src/mail-delivery.ts#L10), [`./alarm.ts`](../../../packages/hub/src/mail-delivery.ts#L11), [`./mailbox.ts`](../../../packages/hub/src/mail-delivery.ts#L12), [`./sockets.ts`](../../../packages/hub/src/mail-delivery.ts#L21).

**Declarations and members.** [`outcomes`](../../../packages/hub/src/mail-delivery.ts#L23), [`sweepKind`](../../../packages/hub/src/mail-delivery.ts#L31), [`KeeperMailNamespace`](../../../packages/hub/src/mail-delivery.ts#L32) (interface), [`HubMailDelivery.mailbox`](../../../packages/hub/src/mail-delivery.ts#L76), [`HubMailDelivery.#account`](../../../packages/hub/src/mail-delivery.ts#L77), [`HubMailDelivery.#sql`](../../../packages/hub/src/mail-delivery.ts#L78), [`HubMailDelivery.#sockets`](../../../packages/hub/src/mail-delivery.ts#L79), [`HubMailDelivery.#alarm`](../../../packages/hub/src/mail-delivery.ts#L80), [`HubMailDelivery.#keeper`](../../../packages/hub/src/mail-delivery.ts#L81), [`HubMailDelivery.#sent`](../../../packages/hub/src/mail-delivery.ts#L82), [`HubMailDelivery.constructor`](../../../packages/hub/src/mail-delivery.ts#L84), [`HubMailDelivery.#hasMail`](../../../packages/hub/src/mail-delivery.ts#L112), [`HubMailDelivery.initialize`](../../../packages/hub/src/mail-delivery.ts#L120), [`HubMailDelivery.recover`](../../../packages/hub/src/mail-delivery.ts#L124), [`HubMailDelivery.reconcileKeepers`](../../../packages/hub/src/mail-delivery.ts#L130), [`HubMailDelivery.#wakeKeeper`](../../../packages/hub/src/mail-delivery.ts#L135), [`HubMailDelivery.#actor`](../../../packages/hub/src/mail-delivery.ts#L140), [`HubMailDelivery.#publish`](../../../packages/hub/src/mail-delivery.ts#L143), [`HubMailDelivery.#deliver`](../../../packages/hub/src/mail-delivery.ts#L160), [`HubMailDelivery.connected`](../../../packages/hub/src/mail-delivery.ts#L179), [`HubMailDelivery.#afterStore`](../../../packages/hub/src/mail-delivery.ts#L184), [`HubMailDelivery.#dispatchStored`](../../../packages/hub/src/mail-delivery.ts#L190), [`HubMailDelivery.putConnectorCallback`](../../../packages/hub/src/mail-delivery.ts#L210), [`HubMailDelivery.binary`](../../../packages/hub/src/mail-delivery.ts#L215), [`HubMailDelivery.drop`](../../../packages/hub/src/mail-delivery.ts#L242), [`HubMailDelivery.http`](../../../packages/hub/src/mail-delivery.ts#L259), [`HubMailDelivery.poll`](../../../packages/hub/src/mail-delivery.ts#L308), [`HubMailDelivery.constructor.run`](../../../packages/hub/src/mail-delivery.ts#L100).

**Headers.** [`x-hudson-account`](../../../packages/hub/src/mail-delivery.ts#L59), [`x-hudson-keeper-internal`](../../../packages/hub/src/mail-delivery.ts#L60).

**Contract literals.** [`method=POST`](../../../packages/hub/src/mail-delivery.ts#L56), [`kind=external`](../../../packages/hub/src/mail-delivery.ts#L99), [`error=too_large`](../../../packages/hub/src/mail-delivery.ts#L262), [`error=invalid`](../../../packages/hub/src/mail-delivery.ts#L264).

**Errors.** [`Self-kept sandbox mailbox requires the KEEPER binding`](../../../packages/hub/src/mail-delivery.ts#L50).

#### [packages/hub/src/mailbox.ts](../../../packages/hub/src/mailbox.ts)

Owns sealed mail, duplicate/conflict/withdrawal, offers and acknowledgement, TTL, OAuth and move repoint.

**Exports.** [`ConnectorCallbackInput`](../../../packages/hub/src/mailbox.ts#L24) (interface), [`connectorCallbackExpiry`](../../../packages/hub/src/mailbox.ts#L33), [`mailboxMigrations`](../../../packages/hub/src/mailbox.ts#L43), [`VerifiedMailboxPeer`](../../../packages/hub/src/mailbox.ts#L125) (interface), [`MailPending`](../../../packages/hub/src/mailbox.ts#L130) (interface), [`KeeperMailNotice`](../../../packages/hub/src/mailbox.ts#L137) (interface), [`DependentMailNotice`](../../../packages/hub/src/mailbox.ts#L142) (type), [`MailAccept`](../../../packages/hub/src/mailbox.ts#L153) (type), [`MailReceipt`](../../../packages/hub/src/mailbox.ts#L171) (interface), [`DeliveryItem`](../../../packages/hub/src/mailbox.ts#L198) (type), [`AccountMailbox`](../../../packages/hub/src/mailbox.ts#L308) (class), [`MailboxRepoint`](../../../packages/hub/src/mailbox.ts#L991) (interface), [`repointSealedMailInTransaction`](../../../packages/hub/src/mailbox.ts#L1002) (function).

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../packages/hub/src/mailbox.ts#L1), [`@hudson/protocol/crypto`](../../../packages/hub/src/mailbox.ts#L2), [`@hudson/protocol/hub`](../../../packages/hub/src/mailbox.ts#L3), [`@hudson/protocol/ids`](../../../packages/hub/src/mailbox.ts#L10), [`@hudson/protocol/trust`](../../../packages/hub/src/mailbox.ts#L19), [`@hudson/shared/clock`](../../../packages/hub/src/mailbox.ts#L20), [`@hudson/shared/sql`](../../../packages/hub/src/mailbox.ts#L21), [`./auth.ts`](../../../packages/hub/src/mailbox.ts#L22), [`./alarm.ts`](../../../packages/hub/src/mailbox.ts#L23), [`./counters.ts`](../../../packages/hub/src/mailbox.ts#L30).

**Declarations and members.** [`capacity`](../../../packages/hub/src/mailbox.ts#L32), [`connectorTimer`](../../../packages/hub/src/mailbox.ts#L34), [`activeMail`](../../../packages/hub/src/mailbox.ts#L35), [`encapsulationLength`](../../../packages/hub/src/mailbox.ts#L36), [`Frame`](../../../packages/hub/src/mailbox.ts#L37) (type), [`sealedDigest`](../../../packages/hub/src/mailbox.ts#L39) (function), [`MailRow`](../../../packages/hub/src/mailbox.ts#L178) (interface), [`KeyRecipient`](../../../packages/hub/src/mailbox.ts#L193) (type), [`Recipient`](../../../packages/hub/src/mailbox.ts#L206) (type), [`Dependent`](../../../packages/hub/src/mailbox.ts#L207) (interface), [`Placement`](../../../packages/hub/src/mailbox.ts#L212) (interface), [`output`](../../../packages/hub/src/mailbox.ts#L217) (function), [`asAckStatus`](../../../packages/hub/src/mailbox.ts#L228) (function), [`headUnchanged`](../../../packages/hub/src/mailbox.ts#L233) (function), [`hostCurrent`](../../../packages/hub/src/mailbox.ts#L237) (function), [`senderCurrent`](../../../packages/hub/src/mailbox.ts#L255) (function), [`deliverable`](../../../packages/hub/src/mailbox.ts#L265), [`offeredIds`](../../../packages/hub/src/mailbox.ts#L269) (function), [`publishOffers`](../../../packages/hub/src/mailbox.ts#L280) (function), [`RedirectedMailEntry`](../../../packages/hub/src/mailbox.ts#L302) (type), [`mailRepointGeneration`](../../../packages/hub/src/mailbox.ts#L306), [`AccountMailbox.#exec`](../../../packages/hub/src/mailbox.ts#L309), [`AccountMailbox.#auth`](../../../packages/hub/src/mailbox.ts#L310), [`AccountMailbox.#account`](../../../packages/hub/src/mailbox.ts#L311), [`AccountMailbox.#clock`](../../../packages/hub/src/mailbox.ts#L312), [`AccountMailbox.#redirected`](../../../packages/hub/src/mailbox.ts#L313), [`AccountMailbox.#redirectedGen`](../../../packages/hub/src/mailbox.ts#L314), [`AccountMailbox.constructor`](../../../packages/hub/src/mailbox.ts#L315), [`AccountMailbox.#loadRedirected`](../../../packages/hub/src/mailbox.ts#L321), [`AccountMailbox.initialize`](../../../packages/hub/src/mailbox.ts#L342), [`AccountMailbox.#now`](../../../packages/hub/src/mailbox.ts#L347), [`AccountMailbox.#actor`](../../../packages/hub/src/mailbox.ts#L350), [`AccountMailbox.#destination`](../../../packages/hub/src/mailbox.ts#L355), [`AccountMailbox.#exchangeKey`](../../../packages/hub/src/mailbox.ts#L368), [`AccountMailbox.connectorRecipient`](../../../packages/hub/src/mailbox.ts#L388), [`AccountMailbox.putConnectorCallback`](../../../packages/hub/src/mailbox.ts#L399), [`AccountMailbox.sweepConnectorCallbacks`](../../../packages/hub/src/mailbox.ts#L473), [`AccountMailbox.deliveredConnectorCallback`](../../../packages/hub/src/mailbox.ts#L484), [`AccountMailbox.#notice`](../../../packages/hub/src/mailbox.ts#L495), [`AccountMailbox.#pending`](../../../packages/hub/src/mailbox.ts#L513), [`AccountMailbox.put`](../../../packages/hub/src/mailbox.ts#L535), [`AccountMailbox.putHttp`](../../../packages/hub/src/mailbox.ts#L538), [`AccountMailbox.httpReceipt`](../../../packages/hub/src/mailbox.ts#L541), [`AccountMailbox.#store`](../../../packages/hub/src/mailbox.ts#L556), [`AccountMailbox.pendingKeeperMail`](../../../packages/hub/src/mailbox.ts#L706), [`AccountMailbox.items`](../../../packages/hub/src/mailbox.ts#L721), [`AccountMailbox.heldForRepoint`](../../../packages/hub/src/mailbox.ts#L761), [`AccountMailbox.ack`](../../../packages/hub/src/mailbox.ts#L792), [`AccountMailbox.drop`](../../../packages/hub/src/mailbox.ts#L847), [`AccountMailbox.sweepExpired`](../../../packages/hub/src/mailbox.ts#L913), [`AccountMailbox.expiredForSender`](../../../packages/hub/src/mailbox.ts#L938), [`AccountMailbox.markExpiryReported`](../../../packages/hub/src/mailbox.ts#L956), [`AccountMailbox.dependentsPending`](../../../packages/hub/src/mailbox.ts#L967), [`mailboxMigrations.apply`](../../../packages/hub/src/mailbox.ts#L46), [`mailboxMigrations.apply`](../../../packages/hub/src/mailbox.ts#L63), [`mailboxMigrations.apply`](../../../packages/hub/src/mailbox.ts#L72), [`mailboxMigrations.apply`](../../../packages/hub/src/mailbox.ts#L78), [`mailboxMigrations.apply`](../../../packages/hub/src/mailbox.ts#L85), [`mailboxMigrations.apply`](../../../packages/hub/src/mailbox.ts#L115).

**Proof and durability boundaries.** [`alarm.withTransaction · AccountMailbox.putConnectorCallback`](../../../packages/hub/src/mailbox.ts#L414).

**Schema changes.** [`CREATE TABLE IF NOT EXISTS mail`](../../../packages/hub/src/mailbox.ts#L47), [`CREATE TABLE IF NOT EXISTS mail_delivery_offers`](../../../packages/hub/src/mailbox.ts#L52), [`CREATE TABLE IF NOT EXISTS expired_mail_receipts`](../../../packages/hub/src/mailbox.ts#L55), [`CREATE TABLE IF NOT EXISTS http_mail_receipts`](../../../packages/hub/src/mailbox.ts#L64), [`ALTER TABLE http_mail_receipts`](../../../packages/hub/src/mailbox.ts#L73), [`ALTER TABLE mail`](../../../packages/hub/src/mailbox.ts#L79), [`CREATE TABLE IF NOT EXISTS mail_withdrawals`](../../../packages/hub/src/mailbox.ts#L116).

**Contract literals.** [`status=too_large`](../../../packages/hub/src/mailbox.ts#L405), [`status=wrong_host`](../../../packages/hub/src/mailbox.ts#L407), [`status=forbidden`](../../../packages/hub/src/mailbox.ts#L424), [`status=duplicate`](../../../packages/hub/src/mailbox.ts#L430), [`status=full`](../../../packages/hub/src/mailbox.ts#L438), [`status=stored`](../../../packages/hub/src/mailbox.ts#L466), [`kind=custodian`](../../../packages/hub/src/mailbox.ts#L509), [`kind=keeper`](../../../packages/hub/src/mailbox.ts#L510), [`status=too_large`](../../../packages/hub/src/mailbox.ts#L563), [`status=forbidden`](../../../packages/hub/src/mailbox.ts#L572), [`status=invalid`](../../../packages/hub/src/mailbox.ts#L574), [`status=withdrawn`](../../../packages/hub/src/mailbox.ts#L590), [`status=duplicate`](../../../packages/hub/src/mailbox.ts#L610), [`status=request_conflict`](../../../packages/hub/src/mailbox.ts#L614), [`status=wrong_host`](../../../packages/hub/src/mailbox.ts#L626), [`status=full`](../../../packages/hub/src/mailbox.ts#L677), [`status=stored`](../../../packages/hub/src/mailbox.ts#L702), [`kind=oauth.code`](../../../packages/hub/src/mailbox.ts#L749), [`kind=MAIL_ITEM`](../../../packages/hub/src/mailbox.ts#L755), [`kind=MAIL_ITEM`](../../../packages/hub/src/mailbox.ts#L784).

**Errors.** [`Invalid mailbox delivery fence`](../../../packages/hub/src/mailbox.ts#L277), [`Host mailbox receipt is missing its ACK`](../../../packages/hub/src/mailbox.ts#L615), [`Missing resealed mailbox envelope`](../../../packages/hub/src/mailbox.ts#L1056).

#### [packages/hub/src/membership.ts](../../../packages/hub/src/membership.ts)

Verifies, appends and rebuilds membership chains, head and principal/passkey projections and serves views.

**Exports.** [`membershipMigrations`](../../../packages/hub/src/membership.ts#L90), [`MembershipSession`](../../../packages/hub/src/membership.ts#L107) (type), [`MembershipRepository`](../../../packages/hub/src/membership.ts#L326) (class), [`MembershipRequestContext`](../../../packages/hub/src/membership.ts#L632) (interface), [`handleMembershipRequest`](../../../packages/hub/src/membership.ts#L655) (function).

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../packages/hub/src/membership.ts#L1), [`@hudson/protocol/hub`](../../../packages/hub/src/membership.ts#L2), [`@hudson/protocol/ids`](../../../packages/hub/src/membership.ts#L3), [`@hudson/protocol/trust`](../../../packages/hub/src/membership.ts#L4), [`@hudson/shared/clock`](../../../packages/hub/src/membership.ts#L13), [`@hudson/shared/sql`](../../../packages/hub/src/membership.ts#L14).

**Declarations and members.** [`principalTable`](../../../packages/hub/src/membership.ts#L16), [`ensureSandboxGrantProjection`](../../../packages/hub/src/membership.ts#L24) (function), [`originalMembershipMigration`](../../../packages/hub/src/membership.ts#L30), [`migrations`](../../../packages/hub/src/membership.ts#L49) (function), [`Member`](../../../packages/hub/src/membership.ts#L92) (type), [`Dependent`](../../../packages/hub/src/membership.ts#L98) (type), [`Recovery`](../../../packages/hub/src/membership.ts#L102) (type), [`Head`](../../../packages/hub/src/membership.ts#L109) (interface), [`LogStatus`](../../../packages/hub/src/membership.ts#L113) (type), [`LogRow`](../../../packages/hub/src/membership.ts#L114) (interface), [`Snapshot`](../../../packages/hub/src/membership.ts#L121) (interface), [`PrincipalPresence`](../../../packages/hub/src/membership.ts#L127) (interface), [`Rejection`](../../../packages/hub/src/membership.ts#L135) (type), [`AppendReceipt`](../../../packages/hub/src/membership.ts#L138) (type), [`ReadReceipt`](../../../packages/hub/src/membership.ts#L145) (type), [`fromBase64`](../../../packages/hub/src/membership.ts#L158) (function), [`toBase64`](../../../packages/hub/src/membership.ts#L163) (function), [`statusOf`](../../../packages/hub/src/membership.ts#L169) (function), [`writeMeta`](../../../packages/hub/src/membership.ts#L175) (function), [`readHead`](../../../packages/hub/src/membership.ts#L183) (function), [`sameHead`](../../../packages/hub/src/membership.ts#L189) (function), [`observedEntries`](../../../packages/hub/src/membership.ts#L193) (function), [`principalChanges`](../../../packages/hub/src/membership.ts#L196) (function), [`storeProjection`](../../../packages/hub/src/membership.ts#L226) (function), [`updateStatus`](../../../packages/hub/src/membership.ts#L310) (function), [`sessionMember`](../../../packages/hub/src/membership.ts#L318) (function), [`MembershipRepository.#exec`](../../../packages/hub/src/membership.ts#L327), [`MembershipRepository.#clock`](../../../packages/hub/src/membership.ts#L328), [`MembershipRepository.account`](../../../packages/hub/src/membership.ts#L329), [`MembershipRepository.#registered`](../../../packages/hub/src/membership.ts#L330), [`MembershipRepository.constructor`](../../../packages/hub/src/membership.ts#L331), [`MembershipRepository.initialize`](../../../packages/hub/src/membership.ts#L343), [`MembershipRepository.#snapshot`](../../../packages/hub/src/membership.ts#L348), [`MembershipRepository.#now`](../../../packages/hub/src/membership.ts#L370), [`MembershipRepository.register`](../../../packages/hub/src/membership.ts#L374), [`MembershipRepository.registerHosted`](../../../packages/hub/src/membership.ts#L378), [`MembershipRepository.#register`](../../../packages/hub/src/membership.ts#L386), [`MembershipRepository.append`](../../../packages/hub/src/membership.ts#L457), [`MembershipRepository.appendGuarded`](../../../packages/hub/src/membership.ts#L465), [`MembershipRepository.read`](../../../packages/hub/src/membership.ts#L555), [`MembershipRepository.rebuild`](../../../packages/hub/src/membership.ts#L608), [`respond`](../../../packages/hub/src/membership.ts#L638) (function), [`originalMembershipMigration.apply`](../../../packages/hub/src/membership.ts#L32), [`migrations.apply`](../../../packages/hub/src/membership.ts#L57), [`migrations.apply`](../../../packages/hub/src/membership.ts#L82).

**Paths.** [`/v1/accounts`](../../../packages/hub/src/membership.ts#L661).

**Route expressions.** [`/^\/v1\/accounts\/([^/]+)\/log$/u`](../../../packages/hub/src/membership.ts#L683).

**Proof and durability boundaries.** [`this.appendGuarded · MembershipRepository.append`](../../../packages/hub/src/membership.ts#L462).

**Schema changes.** [`CREATE TABLE IF NOT EXISTS principals`](../../../packages/hub/src/membership.ts#L16), [`ALTER TABLE principals`](../../../packages/hub/src/membership.ts#L27), [`CREATE TABLE IF NOT EXISTS meta`](../../../packages/hub/src/membership.ts#L34), [`CREATE TABLE IF NOT EXISTS log`](../../../packages/hub/src/membership.ts#L36), [`CREATE TABLE IF NOT EXISTS passkeys`](../../../packages/hub/src/membership.ts#L42), [`CREATE TABLE channel_grants`](../../../packages/hub/src/membership.ts#L84).

**Switch cases.** [`account.create`](../../../packages/hub/src/membership.ts#L204), [`principal.add`](../../../packages/hub/src/membership.ts#L209), [`principal.revoke`](../../../packages/hub/src/membership.ts#L212), [`passkey.add`](../../../packages/hub/src/membership.ts#L215), [`accepted`](../../../packages/hub/src/membership.ts#L640), [`conflict`](../../../packages/hub/src/membership.ts#L644), [`forbidden`](../../../packages/hub/src/membership.ts#L646), [`missing`](../../../packages/hub/src/membership.ts#L648), [`invalid`](../../../packages/hub/src/membership.ts#L650).

**Contract literals.** [`kind=conflict`](../../../packages/hub/src/membership.ts#L392), [`kind=invalid`](../../../packages/hub/src/membership.ts#L399), [`kind=accepted`](../../../packages/hub/src/membership.ts#L449), [`kind=invalid`](../../../packages/hub/src/membership.ts#L472), [`kind=forbidden`](../../../packages/hub/src/membership.ts#L475), [`kind=missing`](../../../packages/hub/src/membership.ts#L485), [`kind=conflict`](../../../packages/hub/src/membership.ts#L511), [`kind=accepted`](../../../packages/hub/src/membership.ts#L551), [`kind=forbidden`](../../../packages/hub/src/membership.ts#L556), [`kind=missing`](../../../packages/hub/src/membership.ts#L558), [`kind=accepted`](../../../packages/hub/src/membership.ts#L600), [`error=conflict`](../../../packages/hub/src/membership.ts#L645), [`error=not_authorised`](../../../packages/hub/src/membership.ts#L647), [`error=unknown_account`](../../../packages/hub/src/membership.ts#L649), [`error=invalid`](../../../packages/hub/src/membership.ts#L651), [`kind=forbidden`](../../../packages/hub/src/membership.ts#L662), [`kind=invalid`](../../../packages/hub/src/membership.ts#L670), [`kind=missing`](../../../packages/hub/src/membership.ts#L687), [`error=not_authenticated`](../../../packages/hub/src/membership.ts#L693).

**Errors.** [`Membership projection lacks an admission entry`](../../../packages/hub/src/membership.ts#L241), [`Membership projection lacks a credential entry`](../../../packages/hub/src/membership.ts#L286), [`Membership database belongs to a different account`](../../../packages/hub/src/membership.ts#L354), [`Membership database is missing its signed log`](../../../packages/hub/src/membership.ts#L360).

#### [packages/hub/src/move-plan-relay.ts](../../../packages/hub/src/move-plan-relay.ts)

Validates a move planning exchange and relays between admitted owner and placed host.

**Exports.** [`relayMovePlan`](../../../packages/hub/src/move-plan-relay.ts#L40) (function).

**Direct dependencies.** [`@hudson/protocol/hub`](../../../packages/hub/src/move-plan-relay.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/move-plan-relay.ts#L2), [`./auth.ts`](../../../packages/hub/src/move-plan-relay.ts#L3), [`./placement.ts`](../../../packages/hub/src/move-plan-relay.ts#L4), [`./socket-peer.ts`](../../../packages/hub/src/move-plan-relay.ts#L5), [`./sockets.ts`](../../../packages/hub/src/move-plan-relay.ts#L6).

**Declarations and members.** [`MovePlan`](../../../packages/hub/src/move-plan-relay.ts#L8) (type), [`PlanAuthority`](../../../packages/hub/src/move-plan-relay.ts#L9) (type), [`PlanServices`](../../../packages/hub/src/move-plan-relay.ts#L10) (type), [`currentHost`](../../../packages/hub/src/move-plan-relay.ts#L16) (function), [`availableHost`](../../../packages/hub/src/move-plan-relay.ts#L30) (function).

**Contract literals.** [`kind=owned`](../../../packages/hub/src/move-plan-relay.ts#L77).

#### [packages/hub/src/noise-enrollment.ts](../../../packages/hub/src/noise-enrollment.ts)

Returns sealed-session peer enrollment and eligible self-kept recipients under explicit actor rules.

**Exports.** [`readNoiseEnrollment`](../../../packages/hub/src/noise-enrollment.ts#L30) (function).

**Direct dependencies.** [`@hudson/protocol/noise`](../../../packages/hub/src/noise-enrollment.ts#L1), [`@hudson/shared/sql`](../../../packages/hub/src/noise-enrollment.ts#L7), [`@hudson/protocol/hub`](../../../packages/hub/src/noise-enrollment.ts#L8), [`./auth.ts`](../../../packages/hub/src/noise-enrollment.ts#L9), [`./host-authority.ts`](../../../packages/hub/src/noise-enrollment.ts#L10).

**Declarations and members.** [`CertificateRow`](../../../packages/hub/src/noise-enrollment.ts#L12) (type), [`enrollment`](../../../packages/hub/src/noise-enrollment.ts#L19) (function), [`privateHeaders`](../../../packages/hub/src/noise-enrollment.ts#L29).

#### [packages/hub/src/operation-log.ts](../../../packages/hub/src/operation-log.ts)

Emits structured control-plane operation measurements with bounded fields.

**Exports.** [`logControlOperation`](../../../packages/hub/src/operation-log.ts#L11) (function).

**Direct dependencies.** [`@hudson/protocol/ids`](../../../packages/hub/src/operation-log.ts#L1).

**Declarations and members.** [`Operation`](../../../packages/hub/src/operation-log.ts#L3) (type), [`OperationFields`](../../../packages/hub/src/operation-log.ts#L5) (interface).

#### [packages/hub/src/pairings.ts](../../../packages/hub/src/pairings.ts)

Owns device/host/sandbox pairing state, confirmation receipts, welcome binding and expiration.

**Exports.** [`pairingMigrations`](../../../packages/hub/src/pairings.ts#L24), [`VerifiedPairingCreator`](../../../packages/hub/src/pairings.ts#L49) (interface), [`PairingCreatorEvent`](../../../packages/hub/src/pairings.ts#L56) (type), [`PairingRepository`](../../../packages/hub/src/pairings.ts#L209) (class), [`PairingRequestContext`](../../../packages/hub/src/pairings.ts#L704) (interface), [`handlePairingRequest`](../../../packages/hub/src/pairings.ts#L740) (function).

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../packages/hub/src/pairings.ts#L1), [`@hudson/protocol/crypto`](../../../packages/hub/src/pairings.ts#L2), [`@hudson/protocol/hub`](../../../packages/hub/src/pairings.ts#L3), [`@hudson/protocol/ids`](../../../packages/hub/src/pairings.ts#L4), [`@hudson/protocol/trust`](../../../packages/hub/src/pairings.ts#L5), [`@hudson/shared/clock`](../../../packages/hub/src/pairings.ts#L13), [`@hudson/shared/sql`](../../../packages/hub/src/pairings.ts#L14), [`./auth.ts`](../../../packages/hub/src/pairings.ts#L15), [`./membership.ts`](../../../packages/hub/src/pairings.ts#L16).

**Declarations and members.** [`lifetimes`](../../../packages/hub/src/pairings.ts#L18), [`PairingKind`](../../../packages/hub/src/pairings.ts#L19) (type), [`digestPattern`](../../../packages/hub/src/pairings.ts#L20), [`pairingPattern`](../../../packages/hub/src/pairings.ts#L21), [`sealedPattern`](../../../packages/hub/src/pairings.ts#L22), [`PairingState`](../../../packages/hub/src/pairings.ts#L55) (type), [`Commitment`](../../../packages/hub/src/pairings.ts#L60) (type), [`Reveal`](../../../packages/hub/src/pairings.ts#L61) (type), [`Nonce`](../../../packages/hub/src/pairings.ts#L62) (type), [`Reply`](../../../packages/hub/src/pairings.ts#L64) (type), [`PairingRow`](../../../packages/hub/src/pairings.ts#L85) (interface), [`decode`](../../../packages/hub/src/pairings.ts#L104) (function), [`encode`](../../../packages/hub/src/pairings.ts#L109) (function), [`asObject`](../../../packages/hub/src/pairings.ts#L115) (function), [`exact`](../../../packages/hub/src/pairings.ts#L119) (function), [`accepted`](../../../packages/hub/src/pairings.ts#L125) (function), [`failure`](../../../packages/hub/src/pairings.ts#L128) (function), [`publicKey`](../../../packages/hub/src/pairings.ts#L131) (function), [`joinKeys`](../../../packages/hub/src/pairings.ts#L139) (function), [`readFrame`](../../../packages/hub/src/pairings.ts#L156) (function), [`isReceipt`](../../../packages/hub/src/pairings.ts#L169) (function), [`hasInvitation`](../../../packages/hub/src/pairings.ts#L177) (function), [`currentCreator`](../../../packages/hub/src/pairings.ts#L185) (function), [`PairingRepository.#exec`](../../../packages/hub/src/pairings.ts#L210), [`PairingRepository.#clock`](../../../packages/hub/src/pairings.ts#L211), [`PairingRepository.account`](../../../packages/hub/src/pairings.ts#L212), [`PairingRepository.constructor`](../../../packages/hub/src/pairings.ts#L213), [`PairingRepository.initialize`](../../../packages/hub/src/pairings.ts#L218), [`PairingRepository.#now`](../../../packages/hub/src/pairings.ts#L223), [`PairingRepository.create`](../../../packages/hub/src/pairings.ts#L226), [`PairingRepository.#read`](../../../packages/hub/src/pairings.ts#L264), [`PairingRepository.issuer`](../../../packages/hub/src/pairings.ts#L270), [`PairingRepository.#isCreator`](../../../packages/hub/src/pairings.ts#L303), [`PairingRepository.#fresh`](../../../packages/hub/src/pairings.ts#L310), [`PairingRepository.#expiry`](../../../packages/hub/src/pairings.ts#L313), [`PairingRepository.commit`](../../../packages/hub/src/pairings.ts#L326), [`PairingRepository.setNonce`](../../../packages/hub/src/pairings.ts#L349), [`PairingRepository.reveal`](../../../packages/hub/src/pairings.ts#L369), [`PairingRepository.confirm`](../../../packages/hub/src/pairings.ts#L436), [`PairingRepository.welcome`](../../../packages/hub/src/pairings.ts#L490), [`PairingRepository.certifyDependent`](../../../packages/hub/src/pairings.ts#L563), [`PairingRepository.result`](../../../packages/hub/src/pairings.ts#L607), [`PairingRepository.nextExpiry`](../../../packages/hub/src/pairings.ts#L652), [`PairingRepository.expireDue`](../../../packages/hub/src/pairings.ts#L660), [`PairingRepository.cancel`](../../../packages/hub/src/pairings.ts#L680), [`failures`](../../../packages/hub/src/pairings.ts#L714), [`response`](../../../packages/hub/src/pairings.ts#L724) (function), [`allowed`](../../../packages/hub/src/pairings.ts#L737) (function), [`pairingMigrations.apply`](../../../packages/hub/src/pairings.ts#L27), [`pairingMigrations.apply`](../../../packages/hub/src/pairings.ts#L43).

**Paths.** [`/v1/pairings`](../../../packages/hub/src/pairings.ts#L747).

**Route expressions.** [`/^\/v1\/pairings\/([^/]+)(?:\/(commit\|nonce\|join\|confirm\|welcome\|result\|issuer))?$/u`](../../../packages/hub/src/pairings.ts#L761).

**Proof and durability boundaries.** [`constantTimeEqual · isReceipt`](../../../packages/hub/src/pairings.ts#L174), [`constantTimeEqual · hasInvitation`](../../../packages/hub/src/pairings.ts#L182), [`constantTimeEqual · PairingRepository.reveal`](../../../packages/hub/src/pairings.ts#L414).

**Headers.** [`x-hudson-pairing-network`](../../../packages/hub/src/pairings.ts#L814).

**Schema changes.** [`CREATE TABLE IF NOT EXISTS pairings`](../../../packages/hub/src/pairings.ts#L28), [`CREATE INDEX IF NOT EXISTS pairing_expiry`](../../../packages/hub/src/pairings.ts#L34), [`CREATE TABLE IF NOT EXISTS pairing_confirmations`](../../../packages/hub/src/pairings.ts#L35), [`ALTER TABLE pairings`](../../../packages/hub/src/pairings.ts#L44).

**Switch cases.** [`commit`](../../../packages/hub/src/pairings.ts#L789), [`nonce`](../../../packages/hub/src/pairings.ts#L796), [`join`](../../../packages/hub/src/pairings.ts#L803), [`confirm`](../../../packages/hub/src/pairings.ts#L819), [`welcome`](../../../packages/hub/src/pairings.ts#L829).

**Contract literals.** [`kind=accepted`](../../../packages/hub/src/pairings.ts#L126), [`kind=error`](../../../packages/hub/src/pairings.ts#L129), [`kind=error`](../../../packages/hub/src/pairings.ts#L318), [`error=expired`](../../../packages/hub/src/pairings.ts#L319), [`kind=accepted`](../../../packages/hub/src/pairings.ts#L342), [`state=committed`](../../../packages/hub/src/pairings.ts#L343), [`state=committed`](../../../packages/hub/src/pairings.ts#L366), [`state=revealed`](../../../packages/hub/src/pairings.ts#L411), [`kind=accepted`](../../../packages/hub/src/pairings.ts#L429), [`kind=accepted`](../../../packages/hub/src/pairings.ts#L482), [`state=welcomed`](../../../packages/hub/src/pairings.ts#L507), [`state=welcomed`](../../../packages/hub/src/pairings.ts#L597), [`kind=accepted`](../../../packages/hub/src/pairings.ts#L695), [`state=cancelled`](../../../packages/hub/src/pairings.ts#L696).

#### [packages/hub/src/passkey-registration.ts](../../../packages/hub/src/passkey-registration.ts)

Reserves enrolled-device WebAuthn registration, checks attestation, and persists repeatable response.

**Exports.** [`passkeyRegistrationMigration`](../../../packages/hub/src/passkey-registration.ts#L10), [`registerPasskey`](../../../packages/hub/src/passkey-registration.ts#L56) (function).

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../packages/hub/src/passkey-registration.ts#L1), [`@hudson/protocol/crypto`](../../../packages/hub/src/passkey-registration.ts#L2), [`@hudson/protocol/ids`](../../../packages/hub/src/passkey-registration.ts#L3), [`@hudson/protocol/trust`](../../../packages/hub/src/passkey-registration.ts#L4), [`@hudson/shared/clock`](../../../packages/hub/src/passkey-registration.ts#L5), [`@hudson/shared/sql`](../../../packages/hub/src/passkey-registration.ts#L6), [`@simplewebauthn/server`](../../../packages/hub/src/passkey-registration.ts#L7), [`zod`](../../../packages/hub/src/passkey-registration.ts#L8).

**Declarations and members.** [`lifetime`](../../../packages/hub/src/passkey-registration.ts#L21), [`bindingResponse`](../../../packages/hub/src/passkey-registration.ts#L22), [`reject`](../../../packages/hub/src/passkey-registration.ts#L23), [`optionsInput`](../../../packages/hub/src/passkey-registration.ts#L25), [`transports`](../../../packages/hub/src/passkey-registration.ts#L26), [`clientContext`](../../../packages/hub/src/passkey-registration.ts#L27), [`assertionInput`](../../../packages/hub/src/passkey-registration.ts#L31), [`Attempt`](../../../packages/hub/src/passkey-registration.ts#L45) (interface), [`Binding`](../../../packages/hub/src/passkey-registration.ts#L54) (type), [`BindingReader`](../../../packages/hub/src/passkey-registration.ts#L55) (type), [`passkeyRegistrationMigration.apply`](../../../packages/hub/src/passkey-registration.ts#L12).

**Proof and durability boundaries.** [`verifyRegistrationResponse · registerPasskey`](../../../packages/hub/src/passkey-registration.ts#L135).

**Schema changes.** [`CREATE TABLE passkey_registrations`](../../../packages/hub/src/passkey-registration.ts#L13), [`CREATE INDEX passkey_registration_expiry`](../../../packages/hub/src/passkey-registration.ts#L18).

**Schema literals.** [`["ble", "cable", "hybrid", "internal", "nfc", "smart-card", "usb"]`](../../../packages/hub/src/passkey-registration.ts#L26), [`false`](../../../packages/hub/src/passkey-registration.ts#L28), [`"public-key"`](../../../packages/hub/src/passkey-registration.ts#L34).

**Contract literals.** [`error=invalid_registration`](../../../packages/hub/src/passkey-registration.ts#L24).

**Response and close literals.** [`400`](../../../packages/hub/src/passkey-registration.ts#L71), [`409`](../../../packages/hub/src/passkey-registration.ts#L75), [`404`](../../../packages/hub/src/passkey-registration.ts#L125), [`410`](../../../packages/hub/src/passkey-registration.ts#L126).

#### [packages/hub/src/passkeys.ts](../../../packages/hub/src/passkeys.ts)

Owns WebAuthn sign-in/admission, discoverable assertion replay, counters and desktop exchange.

**Exports.** [`passkeyEnrollmentMigrations`](../../../packages/hub/src/passkeys.ts#L30), [`PasskeyEnrollmentRepository`](../../../packages/hub/src/passkeys.ts#L216) (class), [`handlePasskeyEnrollment`](../../../packages/hub/src/passkeys.ts#L585) (function).

**Direct dependencies.** [`./passkey-registration.ts`](../../../packages/hub/src/passkeys.ts#L1), [`@hudson/protocol/canonical`](../../../packages/hub/src/passkeys.ts#L2), [`@hudson/protocol/ids`](../../../packages/hub/src/passkeys.ts#L3), [`@hudson/protocol/trust`](../../../packages/hub/src/passkeys.ts#L4), [`@hudson/shared/clock`](../../../packages/hub/src/passkeys.ts#L18), [`@hudson/shared/sql`](../../../packages/hub/src/passkeys.ts#L19), [`@simplewebauthn/server`](../../../packages/hub/src/passkeys.ts#L20), [`./membership.ts`](../../../packages/hub/src/passkeys.ts#L24).

**Declarations and members.** [`timeout`](../../../packages/hub/src/passkeys.ts#L26), [`maxBrowserLifetime`](../../../packages/hub/src/passkeys.ts#L27), [`digestPattern`](../../../packages/hub/src/passkeys.ts#L28), [`Draft`](../../../packages/hub/src/passkeys.ts#L71) (type), [`Credential`](../../../packages/hub/src/passkeys.ts#L72) (interface), [`Attempt`](../../../packages/hub/src/passkeys.ts#L77) (interface), [`Head`](../../../packages/hub/src/passkeys.ts#L86) (interface), [`Binding`](../../../packages/hub/src/passkeys.ts#L90) (interface), [`Failure`](../../../packages/hub/src/passkeys.ts#L95) (type), [`AssertionRejected`](../../../packages/hub/src/passkeys.ts#L99) (`extends Error`), [`AssertionRejected.receipt`](../../../packages/hub/src/passkeys.ts#L100), [`AssertionRejected.constructor`](../../../packages/hub/src/passkeys.ts#L101), [`getBinding`](../../../packages/hub/src/passkeys.ts#L107) (function), [`next`](../../../packages/hub/src/passkeys.ts#L125) (function), [`keyBytes`](../../../packages/hub/src/passkeys.ts#L128) (function), [`base64url`](../../../packages/hub/src/passkeys.ts#L131) (function), [`unbase64url`](../../../packages/hub/src/passkeys.ts#L137) (function), [`parsePasskeyDraft`](../../../packages/hub/src/passkeys.ts#L142) (function), [`eligibleForPasskeyRecovery`](../../../packages/hub/src/passkeys.ts#L179) (function), [`credentialByThumbprint`](../../../packages/hub/src/passkeys.ts#L194) (function), [`discoveryCredential`](../../../packages/hub/src/passkeys.ts#L209) (function), [`PasskeyEnrollmentRepository.#exec`](../../../packages/hub/src/passkeys.ts#L217), [`PasskeyEnrollmentRepository.#clock`](../../../packages/hub/src/passkeys.ts#L218), [`PasskeyEnrollmentRepository.#membership`](../../../packages/hub/src/passkeys.ts#L219), [`PasskeyEnrollmentRepository.account`](../../../packages/hub/src/passkeys.ts#L220), [`PasskeyEnrollmentRepository.constructor`](../../../packages/hub/src/passkeys.ts#L221), [`PasskeyEnrollmentRepository.initialize`](../../../packages/hub/src/passkeys.ts#L227), [`PasskeyEnrollmentRepository.#now`](../../../packages/hub/src/passkeys.ts#L232), [`PasskeyEnrollmentRepository.register`](../../../packages/hub/src/passkeys.ts#L235), [`PasskeyEnrollmentRepository.discover`](../../../packages/hub/src/passkeys.ts#L247), [`PasskeyEnrollmentRepository.options`](../../../packages/hub/src/passkeys.ts#L315), [`PasskeyEnrollmentRepository.verify`](../../../packages/hub/src/passkeys.ts#L375), [`PasskeyEnrollmentRepository.exchange`](../../../packages/hub/src/passkeys.ts#L515), [`Receipt`](../../../packages/hub/src/passkeys.ts#L548) (type), [`respond`](../../../packages/hub/src/passkeys.ts#L555) (function), [`passkeyEnrollmentMigrations.apply`](../../../packages/hub/src/passkeys.ts#L33), [`passkeyEnrollmentMigrations.apply`](../../../packages/hub/src/passkeys.ts#L46), [`passkeyEnrollmentMigrations.apply`](../../../packages/hub/src/passkeys.ts#L58).

**Paths.** [`/v1/webauthn/options`](../../../packages/hub/src/passkeys.ts#L592), [`/v1/webauthn/verify`](../../../packages/hub/src/passkeys.ts#L593), [`/v1/webauthn/exchange`](../../../packages/hub/src/passkeys.ts#L594), [`/verify`](../../../packages/hub/src/passkeys.ts#L609), [`/exchange`](../../../packages/hub/src/passkeys.ts#L615), [`/options`](../../../packages/hub/src/passkeys.ts#L616).

**Proof and durability boundaries.** [`verifyAuthenticationResponse · PasskeyEnrollmentRepository.discover`](../../../packages/hub/src/passkeys.ts#L263), [`verifyAuthenticationResponse · PasskeyEnrollmentRepository.verify`](../../../packages/hub/src/passkeys.ts#L420), [`this.#membership.appendGuarded · PasskeyEnrollmentRepository.verify`](../../../packages/hub/src/passkeys.ts#L450).

**Headers.** [`x-hudson-passkey-discovery-expiry`](../../../packages/hub/src/passkeys.ts#L600), [`x-hudson-account`](../../../packages/hub/src/passkeys.ts#L605).

**Schema changes.** [`CREATE TABLE IF NOT EXISTS passkey_attempts`](../../../packages/hub/src/passkeys.ts#L34), [`CREATE INDEX IF NOT EXISTS passkey_attempt_expiry`](../../../packages/hub/src/passkeys.ts#L40), [`CREATE TABLE IF NOT EXISTS passkey_discoveries`](../../../packages/hub/src/passkeys.ts#L47), [`CREATE INDEX IF NOT EXISTS passkey_discovery_expiry`](../../../packages/hub/src/passkeys.ts#L51), [`CREATE TABLE IF NOT EXISTS desktop_signins`](../../../packages/hub/src/passkeys.ts#L59), [`CREATE INDEX IF NOT EXISTS desktop_signin_expiry`](../../../packages/hub/src/passkeys.ts#L65).

**Switch cases.** [`ready`](../../../packages/hub/src/passkeys.ts#L557), [`accepted`](../../../packages/hub/src/passkeys.ts#L561), [`exchanged`](../../../packages/hub/src/passkeys.ts#L570), [`missing`](../../../packages/hub/src/passkeys.ts#L572), [`invalid`](../../../packages/hub/src/passkeys.ts#L574), [`forbidden`](../../../packages/hub/src/passkeys.ts#L576), [`expired`](../../../packages/hub/src/passkeys.ts#L578), [`conflict`](../../../packages/hub/src/passkeys.ts#L580).

**Contract literals.** [`kind=invalid`](../../../packages/hub/src/passkeys.ts#L327), [`kind=missing`](../../../packages/hub/src/passkeys.ts#L334), [`kind=conflict`](../../../packages/hub/src/passkeys.ts#L335), [`kind=forbidden`](../../../packages/hub/src/passkeys.ts#L337), [`kind=expired`](../../../packages/hub/src/passkeys.ts#L353), [`kind=ready`](../../../packages/hub/src/passkeys.ts#L372), [`kind=invalid`](../../../packages/hub/src/passkeys.ts#L377), [`kind=expired`](../../../packages/hub/src/passkeys.ts#L397), [`kind=forbidden`](../../../packages/hub/src/passkeys.ts#L404), [`kind=conflict`](../../../packages/hub/src/passkeys.ts#L407), [`kind=missing`](../../../packages/hub/src/passkeys.ts#L462), [`kind=invalid`](../../../packages/hub/src/passkeys.ts#L518), [`kind=expired`](../../../packages/hub/src/passkeys.ts#L532), [`kind=forbidden`](../../../packages/hub/src/passkeys.ts#L533), [`kind=exchanged`](../../../packages/hub/src/passkeys.ts#L536), [`error=passkey_unavailable`](../../../packages/hub/src/passkeys.ts#L573), [`error=invalid`](../../../packages/hub/src/passkeys.ts#L575), [`error=not_authorised`](../../../packages/hub/src/passkeys.ts#L577), [`error=passkey_challenge_expired`](../../../packages/hub/src/passkeys.ts#L579), [`error=conflict`](../../../packages/hub/src/passkeys.ts#L581), [`kind=invalid`](../../../packages/hub/src/passkeys.ts#L608), [`kind=forbidden`](../../../packages/hub/src/passkeys.ts#L613).

#### [packages/hub/src/placement-delivery.ts](../../../packages/hub/src/placement-delivery.ts)

Runs committed placement effects into peer controls, mail/events, keeper and retained export actions.

**Exports.** [`HeldPlacement`](../../../packages/hub/src/placement-delivery.ts#L8) (type), [`PlacementDeliveryPorts`](../../../packages/hub/src/placement-delivery.ts#L13) (interface), [`createPlacementDelivery`](../../../packages/hub/src/placement-delivery.ts#L30) (function).

**Direct dependencies.** [`@hudson/protocol/arbiter`](../../../packages/hub/src/placement-delivery.ts#L1), [`@hudson/protocol/hub`](../../../packages/hub/src/placement-delivery.ts#L2), [`@hudson/protocol/ids`](../../../packages/hub/src/placement-delivery.ts#L4), [`@hudson/shared/sql`](../../../packages/hub/src/placement-delivery.ts#L5), [`./placement.ts`](../../../packages/hub/src/placement-delivery.ts#L6).

**Declarations and members.** [`Notice`](../../../packages/hub/src/placement-delivery.ts#L9) (type), [`Delete`](../../../packages/hub/src/placement-delivery.ts#L10) (type), [`Fence`](../../../packages/hub/src/placement-delivery.ts#L11) (type), [`Deliver`](../../../packages/hub/src/placement-delivery.ts#L12) (type), [`createPlacementDelivery.send`](../../../packages/hub/src/placement-delivery.ts#L33), [`createPlacementDelivery.stage`](../../../packages/hub/src/placement-delivery.ts#L50), [`createPlacementDelivery.deliver`](../../../packages/hub/src/placement-delivery.ts#L67).

**Switch cases.** [`activate`](../../../packages/hub/src/placement-delivery.ts#L70), [`moved`](../../../packages/hub/src/placement-delivery.ts#L94), [`ask_source`](../../../packages/hub/src/placement-delivery.ts#L116), [`retarget`](../../../packages/hub/src/placement-delivery.ts#L131), [`release_held`](../../../packages/hub/src/placement-delivery.ts#L132), [`notify_owner`](../../../packages/hub/src/placement-delivery.ts#L140), [`sandbox_attention`](../../../packages/hub/src/placement-delivery.ts#L141), [`delete_export`](../../../packages/hub/src/placement-delivery.ts#L143), [`dependent_epoch`](../../../packages/hub/src/placement-delivery.ts#L152).

**Contract literals.** [`kind=owned`](../../../packages/hub/src/placement-delivery.ts#L38).

**Errors.** [`Expected authoritative placement`](../../../packages/hub/src/placement-delivery.ts#L128).

#### [packages/hub/src/placement.ts](../../../packages/hub/src/placement.ts)

Holds the fenced account arbiter and durable effect outbox and stages writes with move operations.

**Exports.** [`PlacementEffect`](../../../packages/hub/src/placement.ts#L41) (type), [`placementCaller`](../../../packages/hub/src/placement.ts#L298) (function), [`PlacementResponse`](../../../packages/hub/src/placement.ts#L325) (type), [`PlacementEffectSink`](../../../packages/hub/src/placement.ts#L332) (interface), [`AccountPlacement`](../../../packages/hub/src/placement.ts#L353) (class).

**Re-exports.** [`placementFrame`](../../../packages/hub/src/placement.ts#L22) from `@hudson/protocol/hub`.

**Direct dependencies.** [`@hudson/protocol/keeper`](../../../packages/hub/src/placement.ts#L1), [`./generation.ts`](../../../packages/hub/src/placement.ts#L2), [`@hudson/protocol/arbiter`](../../../packages/hub/src/placement.ts#L3), [`@hudson/protocol/ids`](../../../packages/hub/src/placement.ts#L4), [`@hudson/protocol/canonical`](../../../packages/hub/src/placement.ts#L21), [`@hudson/protocol/hub`](../../../packages/hub/src/placement.ts#L23), [`@hudson/shared/clock`](../../../packages/hub/src/placement.ts#L25), [`@hudson/shared/ids`](../../../packages/hub/src/placement.ts#L26), [`@hudson/shared/sql`](../../../packages/hub/src/placement.ts#L27), [`./alarm.ts`](../../../packages/hub/src/placement.ts#L34), [`./auth.ts`](../../../packages/hub/src/placement.ts#L35), [`./directory.ts`](../../../packages/hub/src/placement.ts#L36), [`./mailbox.ts`](../../../packages/hub/src/placement.ts#L37).

**Declarations and members.** [`Id`](../../../packages/hub/src/placement.ts#L39) (type), [`AlarmCommand`](../../../packages/hub/src/placement.ts#L40) (type), [`StoredDependent`](../../../packages/hub/src/placement.ts#L45) (type), [`StoredPlacement`](../../../packages/hub/src/placement.ts#L53) (type), [`timerKind`](../../../packages/hub/src/placement.ts#L62), [`ledger`](../../../packages/hub/src/placement.ts#L63), [`migrations`](../../../packages/hub/src/placement.ts#L64), [`decodeRow`](../../../packages/hub/src/placement.ts#L101) (function), [`getRow`](../../../packages/hub/src/placement.ts#L113) (function), [`getDependent`](../../../packages/hub/src/placement.ts#L117) (function), [`getProof`](../../../packages/hub/src/placement.ts#L129) (function), [`snapshot`](../../../packages/hub/src/placement.ts#L136) (function), [`LostPlacement`](../../../packages/hub/src/placement.ts#L182) (`extends Error`), [`recordReleasedDependent`](../../../packages/hub/src/placement.ts#L183) (function), [`retireAfterStorageCommit`](../../../packages/hub/src/placement.ts#L190) (function), [`persistRow`](../../../packages/hub/src/placement.ts#L206) (function), [`alarmRef`](../../../packages/hub/src/placement.ts#L252) (function), [`alarmCommand`](../../../packages/hub/src/placement.ts#L255) (function), [`timersFor`](../../../packages/hub/src/placement.ts#L273) (function), [`PlacementSource`](../../../packages/hub/src/placement.ts#L317) (interface), [`AuditPlacement`](../../../packages/hub/src/placement.ts#L346) (type), [`AccountPlacement.#audit`](../../../packages/hub/src/placement.ts#L354), [`AccountPlacement.#sql`](../../../packages/hub/src/placement.ts#L355), [`AccountPlacement.#alarm`](../../../packages/hub/src/placement.ts#L356), [`AccountPlacement.#clock`](../../../packages/hub/src/placement.ts#L357), [`AccountPlacement.#sink`](../../../packages/hub/src/placement.ts#L358), [`AccountPlacement.#sending`](../../../packages/hub/src/placement.ts#L359), [`AccountPlacement.#pendingCommitReplies`](../../../packages/hub/src/placement.ts#L360), [`AccountPlacement.constructor`](../../../packages/hub/src/placement.ts#L361), [`AccountPlacement.initialize`](../../../packages/hub/src/placement.ts#L387), [`AccountPlacement.migrateSchema`](../../../packages/hub/src/placement.ts#L391), [`AccountPlacement.bootBound`](../../../packages/hub/src/placement.ts#L397), [`AccountPlacement.recover`](../../../packages/hub/src/placement.ts#L404), [`AccountPlacement.recordVerifiedExport`](../../../packages/hub/src/placement.ts#L408), [`AccountPlacement.handle`](../../../packages/hub/src/placement.ts#L440), [`AccountPlacement.commitAndReply`](../../../packages/hub/src/placement.ts#L450), [`AccountPlacement.#handle`](../../../packages/hub/src/placement.ts#L471), [`AccountPlacement.current`](../../../packages/hub/src/placement.ts#L614), [`AccountPlacement.seedFirstAttach`](../../../packages/hub/src/placement.ts#L618), [`AccountPlacement.apply`](../../../packages/hub/src/placement.ts#L667), [`AccountPlacement.#apply`](../../../packages/hub/src/placement.ts#L677), [`AccountPlacement.#effects`](../../../packages/hub/src/placement.ts#L887), [`AccountPlacement.flush`](../../../packages/hub/src/placement.ts#L932), [`migrations.apply`](../../../packages/hub/src/placement.ts#L67), [`migrations.apply`](../../../packages/hub/src/placement.ts#L81), [`migrations.apply`](../../../packages/hub/src/placement.ts#L87), [`migrations.apply`](../../../packages/hub/src/placement.ts#L94), [`AccountPlacement.constructor.run`](../../../packages/hub/src/placement.ts#L375), [`AccountPlacement.#apply.transaction`](../../../packages/hub/src/placement.ts#L779).

**Proof and durability boundaries.** [`this.#alarm.withTransaction · AccountPlacement.seedFirstAttach`](../../../packages/hub/src/placement.ts#L625), [`this.#alarm.withTransaction · AccountPlacement.#apply`](../../../packages/hub/src/placement.ts#L707), [`recordGenerationClaim · AccountPlacement.#apply`](../../../packages/hub/src/placement.ts#L838).

**Schema changes.** [`ALTER TABLE placement`](../../../packages/hub/src/placement.ts#L68), [`CREATE TABLE placement_exports`](../../../packages/hub/src/placement.ts#L70), [`CREATE TABLE placement_effects`](../../../packages/hub/src/placement.ts#L73), [`ALTER TABLE placement_effects`](../../../packages/hub/src/placement.ts#L82), [`ALTER TABLE dependents`](../../../packages/hub/src/placement.ts#L88).

**Switch cases.** [`thread.placement`](../../../packages/hub/src/placement.ts#L481), [`migration.begin`](../../../packages/hub/src/placement.ts#L547), [`migration.verified`](../../../packages/hub/src/placement.ts#L548), [`migration.commit`](../../../packages/hub/src/placement.ts#L549), [`migration.cancel`](../../../packages/hub/src/placement.ts#L550), [`migration.activated`](../../../packages/hub/src/placement.ts#L551), [`thread.reclaim`](../../../packages/hub/src/placement.ts#L552), [`thread.adopt`](../../../packages/hub/src/placement.ts#L553), [`sandbox.resume`](../../../packages/hub/src/placement.ts#L554).

**Contract literals.** [`kind=dependent`](../../../packages/hub/src/placement.ts#L152), [`kind=resource`](../../../packages/hub/src/placement.ts#L174), [`kind=dependent_epoch`](../../../packages/hub/src/placement.ts#L204), [`kind=device`](../../../packages/hub/src/placement.ts#L303), [`kind=host`](../../../packages/hub/src/placement.ts#L305), [`kind=dependent`](../../../packages/hub/src/placement.ts#L309), [`kind=external`](../../../packages/hub/src/placement.ts#L374), [`kind=timer`](../../../packages/hub/src/placement.ts#L379), [`code=not_authorised`](../../../packages/hub/src/placement.ts#L503), [`kind=activate`](../../../packages/hub/src/placement.ts#L647), [`code=stale_owner`](../../../packages/hub/src/placement.ts#L720), [`code=fenced`](../../../packages/hub/src/placement.ts#L747), [`code=not_authorised`](../../../packages/hub/src/placement.ts#L768), [`kind=rejected`](../../../packages/hub/src/placement.ts#L879), [`code=conflict`](../../../packages/hub/src/placement.ts#L880).

**Errors.** [`Invalid placement deadline`](../../../packages/hub/src/placement.ts#L257), [`Invalid placement deadline fields`](../../../packages/hub/src/placement.ts#L264), [`Missing placement host identity`](../../../packages/hub/src/placement.ts#L304), [`Missing dependent placement authority`](../../../packages/hub/src/placement.ts#L307), [`Export signer does not hold the verified copy`](../../../packages/hub/src/placement.ts#L421), [`Unexpected placement transition`](../../../packages/hub/src/placement.ts#L856), [`Placement deadline without a resource`](../../../packages/hub/src/placement.ts#L910).

#### [packages/hub/src/presence.ts](../../../packages/hub/src/presence.ts)

Reads and records connection presence and optionally observes DATA frame ceiling by socket.

**Exports.** [`recordPrincipalDisconnect`](../../../packages/hub/src/presence.ts#L14) (function), [`readConnectionPresence`](../../../packages/hub/src/presence.ts#L34) (function), [`parseFrameCeiling`](../../../packages/hub/src/presence.ts#L61) (function), [`FrameFlood`](../../../packages/hub/src/presence.ts#L69) (interface), [`FrameCeiling`](../../../packages/hub/src/presence.ts#L76) (class), [`recordFrameFlood`](../../../packages/hub/src/presence.ts#L107) (function).

**Direct dependencies.** [`@hudson/protocol/hub`](../../../packages/hub/src/presence.ts#L1), [`@hudson/protocol/canonical`](../../../packages/hub/src/presence.ts#L2), [`@hudson/protocol/ids`](../../../packages/hub/src/presence.ts#L3), [`@hudson/shared/sql`](../../../packages/hub/src/presence.ts#L4).

**Declarations and members.** [`PrincipalDisconnect`](../../../packages/hub/src/presence.ts#L6) (interface), [`frameWindowMs`](../../../packages/hub/src/presence.ts#L57), [`windowSeconds`](../../../packages/hub/src/presence.ts#L58), [`maxFrameRate`](../../../packages/hub/src/presence.ts#L59), [`FrameCeiling.#framesPerSecond`](../../../packages/hub/src/presence.ts#L77), [`FrameCeiling.#windows`](../../../packages/hub/src/presence.ts#L78), [`FrameCeiling.constructor`](../../../packages/hub/src/presence.ts#L80), [`FrameCeiling.observe`](../../../packages/hub/src/presence.ts#L86).

**Errors.** [`FRAME_CEILING must be a positive integer rate`](../../../packages/hub/src/presence.ts#L65), [`Missing frame ceiling`](../../../packages/hub/src/presence.ts#L82).

### `packages/hub/src/push`

#### [packages/hub/src/push/fold-preference.ts](../../../packages/hub/src/push/fold-preference.ts)

Reads/writes the account-level fold override and converts the HTTP preference response.

**Exports.** [`readAccountFold`](../../../packages/hub/src/push/fold-preference.ts#L8) (function), [`writeAccountFold`](../../../packages/hub/src/push/fold-preference.ts#L13) (function), [`foldPreferenceResponse`](../../../packages/hub/src/push/fold-preference.ts#L21) (function).

**Direct dependencies.** [`zod`](../../../packages/hub/src/push/fold-preference.ts#L1), [`@hudson/shared/sql`](../../../packages/hub/src/push/fold-preference.ts#L2).

**Declarations and members.** [`limit`](../../../packages/hub/src/push/fold-preference.ts#L4), [`preference`](../../../packages/hub/src/push/fold-preference.ts#L5), [`key`](../../../packages/hub/src/push/fold-preference.ts#L6).

**Contract literals.** [`error=invalid`](../../../packages/hub/src/push/fold-preference.ts#L26).

#### [packages/hub/src/push/index.ts](../../../packages/hub/src/push/index.ts)

Owns account push subscriptions, authority, focus/quiet/fold policy, jobs, outcomes and retry.

**Exports.** [`PushControl`](../../../packages/hub/src/push/index.ts#L62) (type), [`PushPeer`](../../../packages/hub/src/push/index.ts#L76) (type), [`PushAuthority`](../../../packages/hub/src/push/index.ts#L82) (type), [`AccountPushOptions`](../../../packages/hub/src/push/index.ts#L89) (interface), [`pushRetrySchedule`](../../../packages/hub/src/push/index.ts#L124), [`PushRejected`](../../../packages/hub/src/push/index.ts#L133) (`extends Error`), [`AccountPush`](../../../packages/hub/src/push/index.ts#L152) (class).

**Re-exports.** [`type PushDevice`](../../../packages/hub/src/push/index.ts#L50) from `./presence.ts`, [`eventAttention, scheduleSystemAttention`](../../../packages/hub/src/push/index.ts#L51) from `./system.ts`, [`createWebPushSender, Vapid`](../../../packages/hub/src/push/index.ts#L56) from `./webpush.ts`.

**Direct dependencies.** [`./fold-preference.ts`](../../../packages/hub/src/push/index.ts#L1), [`../channel-location.ts`](../../../packages/hub/src/push/index.ts#L2), [`@hudson/protocol/canonical`](../../../packages/hub/src/push/index.ts#L3), [`@hudson/protocol/hub`](../../../packages/hub/src/push/index.ts#L4), [`@hudson/protocol/ids`](../../../packages/hub/src/push/index.ts#L11), [`@hudson/shared/clock`](../../../packages/hub/src/push/index.ts#L12), [`@hudson/shared/retry`](../../../packages/hub/src/push/index.ts#L13), [`@hudson/shared/sql`](../../../packages/hub/src/push/index.ts#L14), [`../alarm.ts`](../../../packages/hub/src/push/index.ts#L15), [`./presence.ts`](../../../packages/hub/src/push/index.ts#L16), [`./store.ts`](../../../packages/hub/src/push/index.ts#L17), [`./system.ts`](../../../packages/hub/src/push/index.ts#L39), [`./webpush.ts`](../../../packages/hub/src/push/index.ts#L40).

**Declarations and members.** [`PushFrame`](../../../packages/hub/src/push/index.ts#L61) (type), [`NotificationResult`](../../../packages/hub/src/push/index.ts#L66) (type), [`dayMs`](../../../packages/hub/src/push/index.ts#L120), [`foldWindowMs`](../../../packages/hub/src/push/index.ts#L121), [`urgentGraceMs`](../../../packages/hub/src/push/index.ts#L123), [`PushRejected.name`](../../../packages/hub/src/push/index.ts#L134), [`PushRejected.code`](../../../packages/hub/src/push/index.ts#L135), [`PushRejected.constructor`](../../../packages/hub/src/push/index.ts#L137), [`Offered`](../../../packages/hub/src/push/index.ts#L143) (type), [`PushAttempt`](../../../packages/hub/src/push/index.ts#L144) (type), [`completeFanout`](../../../packages/hub/src/push/index.ts#L146) (function), [`AccountPush.#availableNotifications`](../../../packages/hub/src/push/index.ts#L153), [`AccountPush.#inline`](../../../packages/hub/src/push/index.ts#L154), [`AccountPush.#groups`](../../../packages/hub/src/push/index.ts#L155), [`AccountPush.#options`](../../../packages/hub/src/push/index.ts#L157), [`AccountPush.#flights`](../../../packages/hub/src/push/index.ts#L158), [`AccountPush.#sending`](../../../packages/hub/src/push/index.ts#L159), [`AccountPush.#offered`](../../../packages/hub/src/push/index.ts#L160), [`AccountPush.constructor`](../../../packages/hub/src/push/index.ts#L162), [`AccountPush.initialize`](../../../packages/hub/src/push/index.ts#L200), [`AccountPush.recover`](../../../packages/hub/src/push/index.ts#L221), [`AccountPush.#transaction`](../../../packages/hub/src/push/index.ts#L231), [`AccountPush.#authority`](../../../packages/hub/src/push/index.ts#L240), [`AccountPush.controls`](../../../packages/hub/src/push/index.ts#L247), [`AccountPush.#subscribe`](../../../packages/hub/src/push/index.ts#L283), [`AccountPush.publish`](../../../packages/hub/src/push/index.ts#L322), [`AccountPush.keeperAttention`](../../../packages/hub/src/push/index.ts#L337), [`AccountPush.#publish`](../../../packages/hub/src/push/index.ts#L343), [`AccountPush.#batchPreferences`](../../../packages/hub/src/push/index.ts#L549), [`AccountPush.#batchSubscriptions`](../../../packages/hub/src/push/index.ts#L563), [`AccountPush.#subscriptions`](../../../packages/hub/src/push/index.ts#L581), [`AccountPush.#recentCollapse`](../../../packages/hub/src/push/index.ts#L588), [`AccountPush.#recentCount`](../../../packages/hub/src/push/index.ts#L599), [`AccountPush.#queue`](../../../packages/hub/src/push/index.ts#L609), [`AccountPush.#resolve`](../../../packages/hub/src/push/index.ts#L641), [`AccountPush.#removeJob`](../../../packages/hub/src/push/index.ts#L701), [`AccountPush.#perform`](../../../packages/hub/src/push/index.ts#L714), [`AccountPush.#sendSerially`](../../../packages/hub/src/push/index.ts#L727), [`AccountPush.#performGroup`](../../../packages/hub/src/push/index.ts#L746), [`AccountPush.#sendGroup`](../../../packages/hub/src/push/index.ts#L758), [`AccountPush.#settleGroup`](../../../packages/hub/src/push/index.ts#L831), [`AccountPush.#pendingResolution`](../../../packages/hub/src/push/index.ts#L900), [`AccountPush.#select`](../../../packages/hub/src/push/index.ts#L913), [`AccountPush.#send`](../../../packages/hub/src/push/index.ts#L982), [`AccountPush.#deliver`](../../../packages/hub/src/push/index.ts#L1010), [`AccountPush.#finish`](../../../packages/hub/src/push/index.ts#L1015), [`AccountPush.#sweep`](../../../packages/hub/src/push/index.ts#L1114), [`AccountPush.constructor.next`](../../../packages/hub/src/push/index.ts#L165), [`AccountPush.constructor.run`](../../../packages/hub/src/push/index.ts#L170), [`AccountPush.constructor.run`](../../../packages/hub/src/push/index.ts#L178), [`AccountPush.constructor.run`](../../../packages/hub/src/push/index.ts#L185), [`AccountPush.initialize.apply`](../../../packages/hub/src/push/index.ts#L209).

**Proof and durability boundaries.** [`this.#options.alarm.withTransaction · AccountPush.#transaction`](../../../packages/hub/src/push/index.ts#L236).

**Schema changes.** [`CREATE TABLE account_notice_push_receipts`](../../../packages/hub/src/push/index.ts#L211), [`CREATE INDEX account_notice_push_at`](../../../packages/hub/src/push/index.ts#L213).

**Contract literals.** [`kind=exponential`](../../../packages/hub/src/push/index.ts#L125), [`kind=external`](../../../packages/hub/src/push/index.ts#L177), [`status=no_subscription`](../../../packages/hub/src/push/index.ts#L696), [`status=sent`](../../../packages/hub/src/push/index.ts#L870), [`code=push_subscription_disabled`](../../../packages/hub/src/push/index.ts#L1109).

#### [packages/hub/src/push/native.ts](../../../packages/hub/src/push/native.ts)

Builds APNs and FCM authentication and notification delivery, with provider-specific size/error handling.

**Exports.** [`NativePushEnvironment`](../../../packages/hub/src/push/native.ts#L5) (interface), [`createNativePushSender`](../../../packages/hub/src/push/native.ts#L212) (function).

**Direct dependencies.** [`@hudson/protocol/crypto`](../../../packages/hub/src/push/native.ts#L1), [`@hudson/shared/clock`](../../../packages/hub/src/push/native.ts#L2), [`./webpush.ts`](../../../packages/hub/src/push/native.ts#L3).

**Declarations and members.** [`NativeTarget`](../../../packages/hub/src/push/native.ts#L16) (type), [`Transport`](../../../packages/hub/src/push/native.ts#L17) (type), [`Token`](../../../packages/hub/src/push/native.ts#L18) (type), [`encode`](../../../packages/hub/src/push/native.ts#L20), [`jwtSegment`](../../../packages/hub/src/push/native.ts#L21), [`tokenUrl`](../../../packages/hub/src/push/native.ts#L22), [`apnsAlertBytes`](../../../packages/hub/src/push/native.ts#L23), [`fcmScope`](../../../packages/hub/src/push/native.ts#L24), [`ecdsa`](../../../packages/hub/src/push/native.ts#L25), [`apnsKey`](../../../packages/hub/src/push/native.ts#L26), [`rsa`](../../../packages/hub/src/push/native.ts#L27), [`privateKey`](../../../packages/hub/src/push/native.ts#L29) (function), [`signJwt`](../../../packages/hub/src/push/native.ts#L39) (function), [`cacheToken`](../../../packages/hub/src/push/native.ts#L50) (function), [`apnsSender`](../../../packages/hub/src/push/native.ts#L65) (function), [`fcmSender`](../../../packages/hub/src/push/native.ts#L119) (function).

**Contract literals.** [`name=ECDSA`](../../../packages/hub/src/push/native.ts#L25), [`name=ECDSA`](../../../packages/hub/src/push/native.ts#L26), [`name=RSASSA-PKCS1-v1_5`](../../../packages/hub/src/push/native.ts#L27), [`method=POST`](../../../packages/hub/src/push/native.ts#L90), [`method=POST`](../../../packages/hub/src/push/native.ts#L133).

**Errors.** [`Expected a PKCS#8 push provider key`](../../../packages/hub/src/push/native.ts#L34), [`FCM provider authorization failed`](../../../packages/hub/src/push/native.ts#L144), [`Invalid FCM provider token`](../../../packages/hub/src/push/native.ts#L158).

#### [packages/hub/src/push/presence.ts](../../../packages/hub/src/push/presence.ts)

Computes focus, activity, banners, device attention and quiet-hours deferral.

**Exports.** [`PushClientPresence`](../../../packages/hub/src/push/presence.ts#L6) (interface), [`PushDevice`](../../../packages/hub/src/push/presence.ts#L14) (interface), [`activeAnywhere`](../../../packages/hub/src/push/presence.ts#L32) (function), [`deviceAttention`](../../../packages/hub/src/push/presence.ts#L38) (function), [`quietUntil`](../../../packages/hub/src/push/presence.ts#L59) (function).

**Direct dependencies.** [`@hudson/events/wake`](../../../packages/hub/src/push/presence.ts#L1), [`@hudson/protocol/ids`](../../../packages/hub/src/push/presence.ts#L2), [`./store.ts`](../../../packages/hub/src/push/presence.ts#L3), [`./webpush.ts`](../../../packages/hub/src/push/presence.ts#L4).

**Declarations and members.** [`freshMs`](../../../packages/hub/src/push/presence.ts#L20), [`awaySeconds`](../../../packages/hub/src/push/presence.ts#L21), [`recent`](../../../packages/hub/src/push/presence.ts#L23) (function).

#### [packages/hub/src/push/store.ts](../../../packages/hub/src/push/store.ts)

Creates push tables and receipt projections and stores subscription health, resolution and outcomes.

**Exports.** [`Bytes`](../../../packages/hub/src/push/store.ts#L7) (type), [`Subscription`](../../../packages/hub/src/push/store.ts#L8) (type), [`Preferences`](../../../packages/hub/src/push/store.ts#L9) (type), [`Outcome`](../../../packages/hub/src/push/store.ts#L10) (type), [`deliveryTimer`](../../../packages/hub/src/push/store.ts#L11), [`JobMode`](../../../packages/hub/src/push/store.ts#L12) (type), [`StoredSubscription`](../../../packages/hub/src/push/store.ts#L14) (interface), [`Notice`](../../../packages/hub/src/push/store.ts#L27) (interface), [`Delivery`](../../../packages/hub/src/push/store.ts#L39) (interface), [`PushJob`](../../../packages/hub/src/push/store.ts#L48) (interface), [`bytes`](../../../packages/hub/src/push/store.ts#L57) (function), [`initializePushTables`](../../../packages/hub/src/push/store.ts#L61) (function), [`installInlineDeliveries`](../../../packages/hub/src/push/store.ts#L115) (function), [`collapseWindowMs`](../../../packages/hub/src/push/store.ts#L136), [`removeSubscription`](../../../packages/hub/src/push/store.ts#L138) (function), [`subscriptionSucceeded`](../../../packages/hub/src/push/store.ts#L156) (function), [`Receipt`](../../../packages/hub/src/push/store.ts#L173) (type), [`DeviceReceipts`](../../../packages/hub/src/push/store.ts#L174) (type), [`receiptColumns`](../../../packages/hub/src/push/store.ts#L175) (function), [`markResolved`](../../../packages/hub/src/push/store.ts#L216) (function), [`writeOutcome`](../../../packages/hub/src/push/store.ts#L226) (function).

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../packages/hub/src/push/store.ts#L1), [`@hudson/protocol/hub`](../../../packages/hub/src/push/store.ts#L2), [`@hudson/protocol/ids`](../../../packages/hub/src/push/store.ts#L3), [`@hudson/shared/sql`](../../../packages/hub/src/push/store.ts#L4), [`./webpush.ts`](../../../packages/hub/src/push/store.ts#L5).

**Declarations and members.** [`changeReceipt`](../../../packages/hub/src/push/store.ts#L185) (function).

**Schema changes.** [`CREATE TABLE IF NOT EXISTS push_subs`](../../../packages/hub/src/push/store.ts#L62), [`ALTER TABLE push_subs`](../../../packages/hub/src/push/store.ts#L69), [`CREATE TABLE IF NOT EXISTS prefs`](../../../packages/hub/src/push/store.ts#L71), [`CREATE TABLE IF NOT EXISTS notifications`](../../../packages/hub/src/push/store.ts#L73), [`ALTER TABLE notifications`](../../../packages/hub/src/push/store.ts#L80), [`CREATE TABLE IF NOT EXISTS push_device_outcomes`](../../../packages/hub/src/push/store.ts#L85), [`CREATE TABLE IF NOT EXISTS push_jobs`](../../../packages/hub/src/push/store.ts#L97), [`CREATE TABLE IF NOT EXISTS push_group_members`](../../../packages/hub/src/push/store.ts#L106), [`CREATE TABLE IF NOT EXISTS push_collapse`](../../../packages/hub/src/push/store.ts#L109), [`ALTER TABLE notifications`](../../../packages/hub/src/push/store.ts#L117).

#### [packages/hub/src/push/system.ts](../../../packages/hub/src/push/system.ts)

Constructs and schedules account service attention for events, keeper and admissions.

**Exports.** [`systemAttentionTimer`](../../../packages/hub/src/push/system.ts#L12), [`EventAttentionSource`](../../../packages/hub/src/push/system.ts#L14) (interface), [`SystemAttention`](../../../packages/hub/src/push/system.ts#L20) (type), [`eventAttention`](../../../packages/hub/src/push/system.ts#L35) (function), [`admissionAttention`](../../../packages/hub/src/push/system.ts#L56) (function), [`keeperAttention`](../../../packages/hub/src/push/system.ts#L75) (function), [`scheduleSystemAttention`](../../../packages/hub/src/push/system.ts#L93) (function), [`decodeSystemAttention`](../../../packages/hub/src/push/system.ts#L127) (function).

**Direct dependencies.** [`@hudson/protocol/canonical`](../../../packages/hub/src/push/system.ts#L1), [`@hudson/protocol/hub`](../../../packages/hub/src/push/system.ts#L2), [`@hudson/protocol/ids`](../../../packages/hub/src/push/system.ts#L3), [`../alarm.ts`](../../../packages/hub/src/push/system.ts#L9), [`./webpush.ts`](../../../packages/hub/src/push/system.ts#L10).

**Contract literals.** [`kind=project_attention`](../../../packages/hub/src/push/system.ts#L45), [`kind=membership_attention`](../../../packages/hub/src/push/system.ts#L66), [`kind=sandbox_attention`](../../../packages/hub/src/push/system.ts#L84), [`event=project_attention`](../../../packages/hub/src/push/system.ts#L112), [`kind=PUSH`](../../../packages/hub/src/push/system.ts#L142).

**Errors.** [`Invalid system push attention`](../../../packages/hub/src/push/system.ts#L116), [`Invalid stored system attention`](../../../packages/hub/src/push/system.ts#L141).

#### [packages/hub/src/push/webpush.ts](../../../packages/hub/src/push/webpush.ts)

Implements VAPID, browser transport encryption, exact generic copy, and declarative Web Push envelope.

**Exports.** [`pushBase64`](../../../packages/hub/src/push/webpush.ts#L13) (function), [`pushUnbase64`](../../../packages/hub/src/push/webpush.ts#L20) (function), [`importPushReceiver`](../../../packages/hub/src/push/webpush.ts#L52) (function), [`WebPushEncryption`](../../../packages/hub/src/push/webpush.ts#L61) (interface), [`encryptWebPush`](../../../packages/hub/src/push/webpush.ts#L67) (function), [`generateVapidInstallKey`](../../../packages/hub/src/push/webpush.ts#L126) (function), [`Vapid`](../../../packages/hub/src/push/webpush.ts#L144) (class), [`endpointUrl`](../../../packages/hub/src/push/webpush.ts#L223) (function), [`PushHeader`](../../../packages/hub/src/push/webpush.ts#L230) (type), [`WebPushTarget`](../../../packages/hub/src/push/webpush.ts#L232) (interface), [`PushContent`](../../../packages/hub/src/push/webpush.ts#L238) (interface), [`pushPresentation`](../../../packages/hub/src/push/webpush.ts#L262) (function), [`declarativePush`](../../../packages/hub/src/push/webpush.ts#L282) (function), [`WebPushSenderOptions`](../../../packages/hub/src/push/webpush.ts#L317) (interface), [`createWebPushSender`](../../../packages/hub/src/push/webpush.ts#L324) (function).

**Direct dependencies.** [`@hudson/protocol/crypto`](../../../packages/hub/src/push/webpush.ts#L1), [`@hudson/protocol/hub`](../../../packages/hub/src/push/webpush.ts#L2).

**Declarations and members.** [`Bytes`](../../../packages/hub/src/push/webpush.ts#L4) (type), [`encoder`](../../../packages/hub/src/push/webpush.ts#L5), [`encode`](../../../packages/hub/src/push/webpush.ts#L6), [`p256`](../../../packages/hub/src/push/webpush.ts#L7), [`es256`](../../../packages/hub/src/push/webpush.ts#L8), [`minimumPlaintextBytes`](../../../packages/hub/src/push/webpush.ts#L9), [`maxPlaintextBytes`](../../../packages/hub/src/push/webpush.ts#L10), [`cacheMs`](../../../packages/hub/src/push/webpush.ts#L11), [`concat`](../../../packages/hub/src/push/webpush.ts#L29) (function), [`rawPublic`](../../../packages/hub/src/push/webpush.ts#L39) (function), [`hkdf`](../../../packages/hub/src/push/webpush.ts#L45) (function), [`Vapid.#key`](../../../packages/hub/src/push/webpush.ts#L145), [`Vapid.#subject`](../../../packages/hub/src/push/webpush.ts#L146), [`Vapid.#clock`](../../../packages/hub/src/push/webpush.ts#L147), [`Vapid.#cache`](../../../packages/hub/src/push/webpush.ts#L148), [`Vapid.publicKey`](../../../packages/hub/src/push/webpush.ts#L149), [`Vapid.constructor`](../../../packages/hub/src/push/webpush.ts#L151), [`Vapid.import`](../../../packages/hub/src/push/webpush.ts#L163), [`Vapid.#sign`](../../../packages/hub/src/push/webpush.ts#L184), [`Vapid.authorization`](../../../packages/hub/src/push/webpush.ts#L197), [`generic`](../../../packages/hub/src/push/webpush.ts#L248).

**Paths.** [`/settings/account`](../../../packages/hub/src/push/webpush.ts#L293).

**Proof and durability boundaries.** [`encryptWebPush · createWebPushSender`](../../../packages/hub/src/push/webpush.ts#L333).

**Contract literals.** [`name=ECDH`](../../../packages/hub/src/push/webpush.ts#L7), [`name=ECDSA`](../../../packages/hub/src/push/webpush.ts#L8), [`name=HKDF`](../../../packages/hub/src/push/webpush.ts#L48), [`name=ECDH`](../../../packages/hub/src/push/webpush.ts#L90), [`name=AES-GCM`](../../../packages/hub/src/push/webpush.ts#L110), [`name=ECDSA`](../../../packages/hub/src/push/webpush.ts#L189), [`title=Hudson`](../../../packages/hub/src/push/webpush.ts#L265), [`method=POST`](../../../packages/hub/src/push/webpush.ts#L343).

**Errors.** [`Invalid base64url`](../../../packages/hub/src/push/webpush.ts#L21), [`Non-canonical base64url`](../../../packages/hub/src/push/webpush.ts#L25), [`Expected the uncompressed public key`](../../../packages/hub/src/push/webpush.ts#L41), [`Invalid Web Push public key`](../../../packages/hub/src/push/webpush.ts#L55), [`Invalid Web Push record`](../../../packages/hub/src/push/webpush.ts#L83), [`Expected a Web Push sender key pair`](../../../packages/hub/src/push/webpush.ts#L88), [`Expected an ES256 key pair`](../../../packages/hub/src/push/webpush.ts#L129), [`Expected a private P-256 VAPID JWK`](../../../packages/hub/src/push/webpush.ts#L140), [`Expected a VAPID contact URI`](../../../packages/hub/src/push/webpush.ts#L172), [`Expected a private VAPID JWK`](../../../packages/hub/src/push/webpush.ts#L174), [`Expected an HTTPS push-service endpoint`](../../../packages/hub/src/push/webpush.ts#L226).

### `packages/hub/src`

#### [packages/hub/src/recovery.ts](../../../packages/hub/src/recovery.ts)

Authenticates recovery proof and scopes membership or recovery-key reads and appends.

**Exports.** [`handleAccountRecoveryRequest`](../../../packages/hub/src/recovery.ts#L33) (function).

**Direct dependencies.** [`@hudson/protocol/trust`](../../../packages/hub/src/recovery.ts#L1), [`@hudson/shared/clock`](../../../packages/hub/src/recovery.ts#L7), [`./auth.ts`](../../../packages/hub/src/recovery.ts#L8), [`./key-wraps.ts`](../../../packages/hub/src/recovery.ts#L9), [`./membership.ts`](../../../packages/hub/src/recovery.ts#L13).

**Declarations and members.** [`AccountRecoveryContext`](../../../packages/hub/src/recovery.ts#L18) (interface), [`fail`](../../../packages/hub/src/recovery.ts#L26) (function).

**Route expressions.** [`/^\/v1\/accounts\/([^/]+)\/keys\/([1-9][0-9]*)\/([^/]+)$/u`](../../../packages/hub/src/recovery.ts#L44).

**Contract literals.** [`kind=recovery`](../../../packages/hub/src/recovery.ts#L76).

**Response and close literals.** [`invalid_recipient 400`](../../../packages/hub/src/recovery.ts#L49), [`invalid_dpop_proof 401`](../../../packages/hub/src/recovery.ts#L62), [`401`](../../../packages/hub/src/recovery.ts#L69), [`invalid 400`](../../../packages/hub/src/recovery.ts#L88), [`forbidden 403`](../../../packages/hub/src/recovery.ts#L93).

#### [packages/hub/src/request-body.ts](../../../packages/hub/src/request-body.ts)

Reads bounded account HTTP request bodies and safely interprets UTF-8 JSON.

**Exports.** [`boundedBody`](../../../packages/hub/src/request-body.ts#L1) (function), [`jsonBody`](../../../packages/hub/src/request-body.ts#L23) (function).

#### [packages/hub/src/request-usage.ts](../../../packages/hub/src/request-usage.ts)

Aggregates durable account request counters for the owner usage view.

**Exports.** [`AccountRequestUsage`](../../../packages/hub/src/request-usage.ts#L13) (class).

**Direct dependencies.** [`@hudson/protocol/hub`](../../../packages/hub/src/request-usage.ts#L1).

**Declarations and members.** [`dayMs`](../../../packages/hub/src/request-usage.ts#L7), [`minuteMs`](../../../packages/hub/src/request-usage.ts#L8), [`zero`](../../../packages/hub/src/request-usage.ts#L9), [`counted`](../../../packages/hub/src/request-usage.ts#L10), [`AccountRequestUsage.#sql`](../../../packages/hub/src/request-usage.ts#L14), [`AccountRequestUsage.#state`](../../../packages/hub/src/request-usage.ts#L15), [`AccountRequestUsage.#nextFlush`](../../../packages/hub/src/request-usage.ts#L16), [`AccountRequestUsage.constructor`](../../../packages/hub/src/request-usage.ts#L17), [`AccountRequestUsage.observe`](../../../packages/hub/src/request-usage.ts#L20), [`AccountRequestUsage.read`](../../../packages/hub/src/request-usage.ts#L58).

**Errors.** [`Hub usage is unavailable before the first request`](../../../packages/hub/src/request-usage.ts#L60).

#### [packages/hub/src/sealed-registry.ts](../../../packages/hub/src/sealed-registry.ts)

Stores and admits opaque session and provider deposit records with distinct expiry and actor checks.

**Exports.** [`initializeSealedRegistry`](../../../packages/hub/src/sealed-registry.ts#L242) (function), [`handleSealedRegistryRequest`](../../../packages/hub/src/sealed-registry.ts#L247) (function), [`readSealedProviderDeposit`](../../../packages/hub/src/sealed-registry.ts#L269) (function), [`hasSealedProviderDeposit`](../../../packages/hub/src/sealed-registry.ts#L289) (function).

**Direct dependencies.** [`@hudson/protocol/ids`](../../../packages/hub/src/sealed-registry.ts#L1), [`@hudson/shared/clock`](../../../packages/hub/src/sealed-registry.ts#L8), [`@hudson/shared/sql`](../../../packages/hub/src/sealed-registry.ts#L9), [`./auth.ts`](../../../packages/hub/src/sealed-registry.ts#L10).

**Declarations and members.** [`migrations`](../../../packages/hub/src/sealed-registry.ts#L12), [`readClaim`](../../../packages/hub/src/sealed-registry.ts#L28) (function), [`sealedName`](../../../packages/hub/src/sealed-registry.ts#L47), [`providerName`](../../../packages/hub/src/sealed-registry.ts#L48), [`providerPrefix`](../../../packages/hub/src/sealed-registry.ts#L49), [`providerOwner`](../../../packages/hub/src/sealed-registry.ts#L50), [`headers`](../../../packages/hub/src/sealed-registry.ts#L51), [`RegistryContext`](../../../packages/hub/src/sealed-registry.ts#L53) (interface), [`SessionAuthority`](../../../packages/hub/src/sealed-registry.ts#L60) (interface), [`status`](../../../packages/hub/src/sealed-registry.ts#L66) (function), [`administrator`](../../../packages/hub/src/sealed-registry.ts#L70) (function), [`selfKept`](../../../packages/hub/src/sealed-registry.ts#L74) (function), [`headMatches`](../../../packages/hub/src/sealed-registry.ts#L84) (function), [`active`](../../../packages/hub/src/sealed-registry.ts#L92) (function), [`findAuthority`](../../../packages/hub/src/sealed-registry.ts#L117) (function), [`sessionRequest`](../../../packages/hub/src/sealed-registry.ts#L136) (function), [`sealedRequest`](../../../packages/hub/src/sealed-registry.ts#L189) (function), [`migrations.apply`](../../../packages/hub/src/sealed-registry.ts#L15).

**Route expressions.** [`/^\/v1\/(sessions\|sealed)\/([^/]+)$/u`](../../../packages/hub/src/sealed-registry.ts#L252).

**Schema changes.** [`CREATE TABLE IF NOT EXISTS cred_sessions`](../../../packages/hub/src/sealed-registry.ts#L16), [`CREATE TABLE IF NOT EXISTS sealed`](../../../packages/hub/src/sealed-registry.ts#L20).

#### [packages/hub/src/socket-peer.ts](../../../packages/hub/src/socket-peer.ts)

Defines the in-process identity, authority, focus and directory state of a ready hub socket.

**Exports.** [`HubSocketPeer`](../../../packages/hub/src/socket-peer.ts#L5) (interface).

**Direct dependencies.** [`@hudson/protocol/ids`](../../../packages/hub/src/socket-peer.ts#L1), [`@hudson/protocol/hub`](../../../packages/hub/src/socket-peer.ts#L2), [`@hudson/protocol/trust`](../../../packages/hub/src/socket-peer.ts#L3), [`./directory-authority.ts`](../../../packages/hub/src/socket-peer.ts#L4).

#### [packages/hub/src/sockets.ts](../../../packages/hub/src/sockets.ts)

Owns upgrade attachment, authenticated socket phases, hibernation, multiplex forwarding and presence.

**Exports.** [`HubSocketOptions`](../../../packages/hub/src/sockets.ts#L75) (interface), [`HubSockets`](../../../packages/hub/src/sockets.ts#L161) (class).

**Re-exports.** [`type HubSocketPeer`](../../../packages/hub/src/sockets.ts#L46) from `./socket-peer.ts`.

**Direct dependencies.** [`./keeper/restore.ts`](../../../packages/hub/src/sockets.ts#L1), [`@hudson/protocol/trust`](../../../packages/hub/src/sockets.ts#L2), [`./socket-peer.ts`](../../../packages/hub/src/sockets.ts#L3), [`./operation-log.ts`](../../../packages/hub/src/sockets.ts#L4), [`@hudson/protocol/hub`](../../../packages/hub/src/sockets.ts#L5), [`@hudson/protocol/ids`](../../../packages/hub/src/sockets.ts#L19), [`@hudson/protocol/ssp`](../../../packages/hub/src/sockets.ts#L20), [`@hudson/protocol/version`](../../../packages/hub/src/sockets.ts#L26), [`@hudson/shared/clock`](../../../packages/hub/src/sockets.ts#L27), [`@hudson/shared/ids`](../../../packages/hub/src/sockets.ts#L28), [`./directory-authority.ts`](../../../packages/hub/src/sockets.ts#L29), [`./auth.ts`](../../../packages/hub/src/sockets.ts#L30), [`./directory-subscriptions.ts`](../../../packages/hub/src/sockets.ts#L31), [`./presence.ts`](../../../packages/hub/src/sockets.ts#L36), [`./free-quota.ts`](../../../packages/hub/src/sockets.ts#L38).

**Declarations and members.** [`Frame`](../../../packages/hub/src/sockets.ts#L40) (type), [`ReadyHeader`](../../../packages/hub/src/sockets.ts#L41) (type), [`ResumeCommand`](../../../packages/hub/src/sockets.ts#L42) (type), [`Plan`](../../../packages/hub/src/sockets.ts#L43) (type), [`Route`](../../../packages/hub/src/sockets.ts#L44) (type), [`SocketFields`](../../../packages/hub/src/sockets.ts#L48) (interface), [`Attachment`](../../../packages/hub/src/sockets.ts#L51) (type), [`ReadySocket`](../../../packages/hub/src/sockets.ts#L64) (type), [`RouteIndex`](../../../packages/hub/src/sockets.ts#L65) (type), [`SocketState`](../../../packages/hub/src/sockets.ts#L66) (type), [`socketRuntime`](../../../packages/hub/src/sockets.ts#L126), [`attachmentLimit`](../../../packages/hub/src/sockets.ts#L135), [`pendingLifetime`](../../../packages/hub/src/sockets.ts#L136), [`base64url`](../../../packages/hub/src/sockets.ts#L137), [`encoder`](../../../packages/hub/src/sockets.ts#L138), [`decoder`](../../../packages/hub/src/sockets.ts#L139), [`internalTicket`](../../../packages/hub/src/sockets.ts#L141) (function), [`denied`](../../../packages/hub/src/sockets.ts#L150) (function), [`send`](../../../packages/hub/src/sockets.ts#L157) (function), [`HubSockets.#ctx`](../../../packages/hub/src/sockets.ts#L162), [`HubSockets.#options`](../../../packages/hub/src/sockets.ts#L163), [`HubSockets.#ids`](../../../packages/hub/src/sockets.ts#L164), [`HubSockets.#ceiling`](../../../packages/hub/src/sockets.ts#L165), [`HubSockets.#attachments`](../../../packages/hub/src/sockets.ts#L166), [`HubSockets.#retired`](../../../packages/hub/src/sockets.ts#L167), [`HubSockets.#routes`](../../../packages/hub/src/sockets.ts#L168), [`HubSockets.#nextPendingExpiry`](../../../packages/hub/src/sockets.ts#L169), [`HubSockets.constructor`](../../../packages/hub/src/sockets.ts#L171), [`HubSockets.#autoResponse`](../../../packages/hub/src/sockets.ts#L179), [`HubSockets.enableAutoResponse`](../../../packages/hub/src/sockets.ts#L180), [`HubSockets.accept`](../../../packages/hub/src/sockets.ts#L188), [`HubSockets.#exclusive`](../../../packages/hub/src/sockets.ts#L278), [`HubSockets.message`](../../../packages/hub/src/sockets.ts#L291), [`HubSockets.#readyMessage`](../../../packages/hub/src/sockets.ts#L378), [`HubSockets.#subscribe`](../../../packages/hub/src/sockets.ts#L422), [`HubSockets.close`](../../../packages/hub/src/sockets.ts#L459), [`HubSockets.revoke`](../../../packages/hub/src/sockets.ts#L495), [`HubSockets.fenceHost`](../../../packages/hub/src/sockets.ts#L504), [`HubSockets.closeStale`](../../../packages/hub/src/sockets.ts#L521), [`HubSockets.headDelivered`](../../../packages/hub/src/sockets.ts#L526), [`HubSockets.readySockets`](../../../packages/hub/src/sockets.ts#L534), [`HubSockets.watchingDirectorySockets`](../../../packages/hub/src/sockets.ts#L548), [`HubSockets.directoryWatchers`](../../../packages/hub/src/sockets.ts#L552), [`HubSockets.#notifyWatchers`](../../../packages/hub/src/sockets.ts#L556), [`HubSockets.#read`](../../../packages/hub/src/sockets.ts#L562), [`HubSockets.#save`](../../../packages/hub/src/sockets.ts#L597), [`HubSockets.sweepPending`](../../../packages/hub/src/sockets.ts#L609), [`HubSockets.#terminate`](../../../packages/hub/src/sockets.ts#L623), [`HubSockets.#authenticate`](../../../packages/hub/src/sockets.ts#L627), [`HubSockets.#claimBoot`](../../../packages/hub/src/sockets.ts#L690), [`HubSockets.#claimResume`](../../../packages/hub/src/sockets.ts#L744), [`HubSockets.#fence`](../../../packages/hub/src/sockets.ts#L783), [`HubSockets.#publishReady`](../../../packages/hub/src/sockets.ts#L794), [`HubSockets.#sameMember`](../../../packages/hub/src/sockets.ts#L836), [`HubSockets.#expireHosts`](../../../packages/hub/src/sockets.ts#L852), [`HubSockets.#presence`](../../../packages/hub/src/sockets.ts#L867), [`HubSockets.#receiveControl`](../../../packages/hub/src/sockets.ts#L890), [`HubSockets.#routeIndex`](../../../packages/hub/src/sockets.ts#L928), [`HubSockets.#open`](../../../packages/hub/src/sockets.ts#L955), [`HubSockets.#releaseRoute`](../../../packages/hub/src/sockets.ts#L1016).

**Proof and durability boundaries.** [`this.#ctx.setWebSocketAutoResponse · HubSockets.enableAutoResponse`](../../../packages/hub/src/sockets.ts#L182), [`this.#ctx.acceptWebSocket · HubSockets.accept`](../../../packages/hub/src/sockets.ts#L242), [`this.#ctx.blockConcurrencyWhile · HubSockets.#exclusive`](../../../packages/hub/src/sockets.ts#L279), [`socket.deserializeAttachment · HubSockets.#read`](../../../packages/hub/src/sockets.ts#L565), [`socket.serializeAttachment · HubSockets.#save`](../../../packages/hub/src/sockets.ts#L601), [`verifyHubChallenge · HubSockets.#authenticate`](../../../packages/hub/src/sockets.ts#L637), [`verifySandboxBootClaim · HubSockets.#claimBoot`](../../../packages/hub/src/sockets.ts#L707).

**Headers.** [`x-hudson-socket-ticket`](../../../packages/hub/src/sockets.ts#L191), [`Sec-WebSocket-Protocol`](../../../packages/hub/src/sockets.ts#L194), [`x-hudson-boot-claim`](../../../packages/hub/src/sockets.ts#L233).

**Switch cases.** [`OPEN`](../../../packages/hub/src/sockets.ts#L403), [`CLOSE`](../../../packages/hub/src/sockets.ts#L405), [`DIR_SUB`](../../../packages/hub/src/sockets.ts#L408), [`DIR_PAGE`](../../../packages/hub/src/sockets.ts#L410), [`DIR_PUT`](../../../packages/hub/src/sockets.ts#L411), [`DIR_LIVE`](../../../packages/hub/src/sockets.ts#L412), [`MAIL_PUT`](../../../packages/hub/src/sockets.ts#L413), [`MAIL_ACK`](../../../packages/hub/src/sockets.ts#L414), [`PUSH`](../../../packages/hub/src/sockets.ts#L415).

**Contract literals.** [`state=pending`](../../../packages/hub/src/sockets.ts#L221), [`kind=HELLO`](../../../packages/hub/src/sockets.ts#L253), [`status=too_large`](../../../packages/hub/src/sockets.ts#L394), [`state=boot`](../../../packages/hub/src/sockets.ts#L672), [`state=resume`](../../../packages/hub/src/sockets.ts#L681), [`state=ready`](../../../packages/hub/src/sockets.ts#L687), [`state=ready`](../../../packages/hub/src/sockets.ts#L731), [`state=ready`](../../../packages/hub/src/sockets.ts#L775), [`kind=owned`](../../../packages/hub/src/sockets.ts#L787), [`code=fenced`](../../../packages/hub/src/sockets.ts#L788), [`kind=owned`](../../../packages/hub/src/sockets.ts#L812), [`kind=READY`](../../../packages/hub/src/sockets.ts#L814), [`kind=owned`](../../../packages/hub/src/sockets.ts#L875), [`kind=REFUSED`](../../../packages/hub/src/sockets.ts#L958), [`kind=OPEN_FOR_PEER`](../../../packages/hub/src/sockets.ts#L1008), [`kind=OPENED`](../../../packages/hub/src/sockets.ts#L1013), [`kind=CLOSE`](../../../packages/hub/src/sockets.ts#L1043).

#### [packages/hub/src/thread-retirement.ts](../../../packages/hub/src/thread-retirement.ts)

Retires placed thread state under the authenticated host and current epoch.

**Exports.** [`retireThreadPlacement`](../../../packages/hub/src/thread-retirement.ts#L15) (function).

**Direct dependencies.** [`./host-authority.ts`](../../../packages/hub/src/thread-retirement.ts#L1), [`@hudson/protocol/hub`](../../../packages/hub/src/thread-retirement.ts#L2), [`@hudson/protocol/ids`](../../../packages/hub/src/thread-retirement.ts#L3), [`@hudson/shared/clock`](../../../packages/hub/src/thread-retirement.ts#L4), [`@hudson/shared/sql`](../../../packages/hub/src/thread-retirement.ts#L5), [`./auth.ts`](../../../packages/hub/src/thread-retirement.ts#L6).

**Declarations and members.** [`RetirementRefused`](../../../packages/hub/src/thread-retirement.ts#L8) (`extends Error`), [`RetirementRefused.code`](../../../packages/hub/src/thread-retirement.ts#L9), [`RetirementRefused.constructor`](../../../packages/hub/src/thread-retirement.ts#L10), [`retireThreadPlacement.transaction`](../../../packages/hub/src/thread-retirement.ts#L58).

**Headers.** [`x-hudson-scope`](../../../packages/hub/src/thread-retirement.ts#L27).

**Contract literals.** [`error=not_authorised`](../../../packages/hub/src/thread-retirement.ts#L22), [`error=invalid`](../../../packages/hub/src/thread-retirement.ts#L31), [`kind=stored`](../../../packages/hub/src/thread-retirement.ts#L64).

#### [packages/hub/src/worker-measurements.ts](../../../packages/hub/src/worker-measurements.ts)

Exposes Worker measurement dependencies for component accounting.

**Exports.** [`workerMeasurements`](../../../packages/hub/src/worker-measurements.ts#L3) (function).

**Direct dependencies.** [`@hudson/shared/clock`](../../../packages/hub/src/worker-measurements.ts#L1).

**Declarations and members.** [`workerMeasurements.record`](../../../packages/hub/src/worker-measurements.ts#L9), [`workerMeasurements.flush`](../../../packages/hub/src/worker-measurements.ts#L14).

### `packages/hub`

#### [packages/hub/tsconfig.json](../../../packages/hub/tsconfig.json)

Defines the hub TypeScript project and Worker type context.

**Declarations and members.** [`extends`](../../../packages/hub/tsconfig.json#L2), [`include`](../../../packages/hub/tsconfig.json#L3).

#### [packages/hub/worker-configuration.d.ts](../../../packages/hub/worker-configuration.d.ts)

Pins generated hub Worker environment and runtime declarations.
Generated Workers runtime types. The anchors identify installation-specific declarations.

**Declarations and members.** [`Env`](../../../packages/hub/worker-configuration.d.ts#L13123) (interface), [`GlobalProps`](../../../packages/hub/worker-configuration.d.ts#L13143) (interface).
