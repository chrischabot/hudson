# Connecting a domain service

The Home host reads `executive-connectors.json` from its Hudson home directory. Create it as a private file with mode `0600`. Each route binds one Project or Account Home and one domain to a configured service. The daemon reads the file for every operation. Install the corresponding routes on the destination host before moving a Home.

```json
[
  {
    "scope": "proj_01J9MANT000000000000000020",
    "domain": "backup_proof",
    "baseURL": "http://127.0.0.1:8050/backup",
    "audience": ["owner", "manager", "specialist"]
  }
]
```

Use HTTPS for a remote service or HTTP on loopback. A route may specify an absolute Unix `socket` path. Keep provider credentials in the domain service. Audience defaults to the owner. Enroll a specialist explicitly for assigned reads, and a manager or chief for bounded backstage inspection. The assignment must also grant the specialist the domain through `read_domains`.

| POST endpoint under the base URL | Request and response |
| --- | --- |
| `read` | Receives the bound scope, domain, query, optional cursor and page limit. Returns up to 16 records with `id`, `revision`, `title`, `evidence` and domain attributes. A `next` cursor identifies another page. |
| `prepare` | Receives the scope, domain, operation, target, recipients and body. Returns those proposal fields plus the merchant, revision, integer amount in minor units, currency, disclosed fields, terms and expiry in milliseconds. Keep the quote stable until a quoted term changes or the quote expires. |
| `commit` | Receives the scope, prepared quote, effect key and binding digest. Check the quoted revision in `If-Match`, verify current terms and atomically store the effect and its receipt under `Idempotency-Key`. Return `effectKey`, `bindingDigest` and the receipt identifier. |
| `reconcile` | Looks up the same scope, domain, effect key and binding digest. Return the original receipt or an explicit unknown outcome. Hudson keeps an unconfirmed transmission unknown. |

The wire types and supported operations are defined in [executive-connectors.ts](../../packages/protocol/src/executive-connectors.ts). The broker caps responses at 64 KiB and rejects redirects. A missing route or invalid response surfaces as unavailable. A service can return `human_required` with an actionable reason when the owner needs to complete a step in the provider’s own interface.

## Scheduled reads and reservations

Quote preparation and refresh require enrollment of the acting seat. Connector queries, preparations and reconciliations by an Ops seat with an active Direct run count toward its eight calls and 8 KiB of returned data. To ask the owner about a held connector effect, use `decision_propose` with its `heldEffectKey`, or set `requestApproval` on its execution request. Home binds the decision to the stored terms and beneficiary. When Direct hands the work to Mission, Home withdraws the open Ops approval and issues a card naming the Mission as beneficiary. Approval resumes execution with a fresh quote check. A provider response of `human_required` during preparation or refresh creates one owner notice linked to the target and effect key. Receipt replay and reconciliation require current connector enrollment.

An authenticated owner installs a `signal_profile` and a `domain_watch` for the same source. The watch records its cadence, next occurrence, comparison filters and dispositions at Home. Its enrollment response includes the exact watch digest. A watch can include up to three bounded `contextReads` for evidence accompanying its shortlist. A context revision can republish an unchanged venue. Each complete owner notice fits within 8 KiB. Home carries the remaining records and the provider cursor across scheduled occurrences.

Signal profile enrollment returns a `profileDigest`. Include that digest in signed MCP signals and configure it as `signalProfileDigest` on the associated Hub hook. Re-enroll the source after changing its profile. Home verifies the normalized occurrence, evidence and profile against the enrolled placement host’s signature and drops queued offers bound to an earlier profile. Signed RSVP events may attach a `guest` with a stable `id` and a status of `accepted`, `declined` or `tentative`. The owner can read the latest signed response per guest with `guest_tracker`.

For automatic free lecture reservations, enroll an owner-only lecture watch and submit `lecture_consent` with an authenticated owner submission reference. Bind its objective to the Ops thread and the digest of the scope and consent terms. The terms specify the Home epoch, watch digest, Ops generation, merchant, recipients, disclosed fields, message body, currency, provider terms, reservation count and expiry. Configure both lecture and calendar reads. The calendar service receives the lecture identifier and quote revision and returns conflict indicators for the relevant interval. Paid tickets, conflicts and unconfirmed availability require an inline decision. The destination receives a stable effect key for each lecture. Use `lecture_revoke` with the source and watch digest to end standing permission. After a Home move or backup restore, a fresh authenticated submission binds renewed permission to the new Home epoch. The previous authorization remains in the consent history.

A scheduled Investigator requires an active Dream seat, a source thread list, a first occurrence, a cadence and an available the reasoning model or the visual browser model family on its placement host. Read receipts and editorial proposals use the scoped Home history and memory operations. Inspect pass state and cursor with `investigator_status`.

## Opening an executive room from another device

Run `hudson project open chief` or `hudson project open <project-id>` on the Home host. The owner socket issues a single-use room link. The daemon reopens active rooms on restart. For a same-machine port conflict, use the same command with `--rebind`.

For phone access, route a wildcard HTTPS room zone to the control Worker. Set the Worker variable `ROOM_ZONE_ORIGIN` and daemon environment variable `HUDSON_ROOM_ZONE_ORIGIN` to the same HTTPS origin. Assign the Worker's private fetch binding `ROOM_INGRESS` to a service that forwards the original HTTP method, path, request body and headers to the Home host's loopback ingress through an authenticated private tunnel. Configure the listener with `HUDSON_ROOM_INGRESS_PORT`. The ingress uses the Worker's room-origin header to select an active room. Each room and surface has a stable origin, so a local port change preserves the phone's queued answers.

Set the desktop environment variable `HUDSON_ROOM_ZONE_ORIGIN` to the same zone. For a native iOS build, set the Xcode build settings `HUDSON_ROOM_ZONE_HOST` and `HUDSON_ROOM_ZONE_ORIGIN` to its hostname and HTTPS origin. Open the full issued link to pair the surface.
