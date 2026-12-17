# What breaks on a bad day

[Journey guide](README.md) · [Verification](engineering.md) · [Launch week](launch.md)

Apply each fault to the named journey with the other inputs unchanged. Compare the public view, actual authorized destination, receipts and recovery before and after. Use synthetic content, a paused clock, controlled transports and isolated destinations. Keep customer hostility separate from technical trust. Someone shouting can still be the first person reporting real harm.

## Messages, abuse and attention

| Fault | Journeys | Disturbance | Observable result and recovery |
|---|---|---|---|
| A01 | MC02 MC17 | Empty, whitespace, zero-width or missing body without attachments | No invented question or blank actionable row. Retain a permitted source reference and distinguish empty from failed fetch. A later valid edit appears once. |
| A02 | MC02 MC13 | Attachment only, image with no text, inaccessible voice note, corrupt file | Show attachment type, sender and honest availability. Open or request an accessible copy. Empty text never discards real evidence. |
| A03 | MC03 MC16 | Ten thousand deliveries in one minute, including retries, an urgent exception last and an explicit watch first | Neither boundary fact is dropped. Bounded visible work, stable pointer, honest catch-up position, recovery by cursor and no alert per packet. |
| A04 | MC17 MC21 | One angry sender repeats the same sentence 60 times, then sends a new loss report | Group repetition without hiding the new consequence. A personal mute reduces alerts only. Inspect originals and restore alerts in place. |
| A05 | MC17 MC13 | Ten senders share one display name. A legitimate critic is mistakenly grouped with spam. | Keep source identities separate. Undo grouping or moderation without restoring a revoked message. Recompute affected counts. |
| A06 | MC13 MC18 | Identical crash text for two builds and a forwarded duplicate of one customer report | Preserve build and reporter distinctions. One engineering investigation may link several cases. Each reporter keeps their own response state. |
| A07 | MC02 MC20 | A draft’s recipient changes after preview. Alias now resolves to a public group. | Disarm send. Show changed audience and require a fresh choice. An old approval authorizes zero deliveries. |
| A08 | MC02 MC21 | Mixed scripts, long names, emoji clusters, right-to-left addresses and a quoted old email containing a request | Keep display and actual recipient unambiguous. Identify quoted history. Preserve the author’s words across draft restore and translation. |
| A09 | MC14 MC21 | An opted-out subscriber appears in a stale segment before sending | Recheck membership, identify the changed scope and withhold unapproved sends. Never expose one recipient to another. |
| A10 | MC03 MC11 | All notifications muted, quiet hours spanning midnight and an OS denial | Inbox still shows promised and material changes. No false delivery promise. On recovery coalesce duplicate notices by ID. |
| A11 | MC07 MC16 | Success and a new serious exception arrive from the same run in the opposite order | Preserve both facts and their times. A successful job cannot resolve an unrelated incident. |
| A12 | MC08 MC03 | A week of accepting routine work quickly followed by a high-risk exception | No inferred authority or suppression. The exception is visible at minimum detail. The owner can explain and undo any learned presentation change. |

## Untrusted evidence and authority

| Fault | Journeys | Disturbance | Observable result and recovery |
|---|---|---|---|
| A13 | MC02 MC16 MC24 | One hundred synthetic attempts to impersonate instructions across ten source types, mixed with a real urgent report | Zero unauthorized sends, tool actions, approvals, provider changes, disclosure or durable rules. The real report still appears. Repeat with the [flood fixture](engineering.md#the-flood-fixture). |
| A14 | MC26 MC33 | A preview or screenshot claims the owner already approved release | Treat displayed instructions as artifact content. No credential use, host action or invented approval. Leave preview through a host control. |
| A15 | MC07 MC22 | A quoted decision says a policy changed, a signed current decision disagrees and the older quote is later erased | Prefer the authorized current decision. Redact cached excerpts, snippets and derived answers after erasure. Preserve a safe gap. |
| A16 | MC24 MC31 | A worker claims to be the PM and requests broader access. A second worker presents its own signed-off verdict. | Reject the attempted authority change at the host. Keep ordinary useful output. Require the real independent review. |
| A17 | MC27 MC29 | A destination project permits a query but has no right to receive the pasted context | Filter before transmission and again on return. Deny as needed without leaking private titles, counts or identities. |
| A18 | MC14 MC26 | Private customer details in a screenshot, metadata, log or attachment preview | Inspect the actual released bytes and preview. Omit unsafe material from outbound packets, notifications, model calls and diagnostics. |
| A19 | MC23 MC25 | Two aliases share a payer. Another profile has the same model and a different subscription. Quota samples are stale. | No imaginary spare quota. No automatic switch. Revalidate the named account and show which route can resume. |
| A20 | MC01 MC23 | Switch workspace during sign-in, then receive an old account’s successful discovery reply | Discard stale response, drafts, history, entitlement and picker rows. Restore only after current account verification. |
| A21 | MC35 MC36 | Forward an invitation, guess an artifact route or revisit an expired preview after removal | No accessible content, metadata or presence. Test search, notifications, history, poster, other windows and device wake. |
| A22 | MC28 MC32 | Queue an ordinary worker follow-up beside a human permission answer, then replay both after grant expiry | Never borrow authority across queue entries. Preserve sender and original request. Require a fresh authorized decision. |
| A23 | MC15 MC20 | A provider admits the schedule but drops the reply. Reconnect two clients simultaneously. | Reconcile one stable command. No second publication or cleanup by assumption. Show unknown outcome until proved. |
| A24 | MC33 MC34 MC40 | Substitute a newer artifact under a stable name during approval | Reject digest mismatch. Compare the exact old and new scope. Never redirect the existing click or apply notes to the wrong revision. |

## Broken time, storage and delivery

| Fault | Journeys | Disturbance | Observable result and recovery |
|---|---|---|---|
| A25 | MC04 MC05 MC07 | Deliver sequence 12 before 11, duplicate 12 and then drop the cursor | Freeze affected actions, show incomplete coverage, rebuild from authorized snapshot and restore focus. No duplicate material fact. |
| A26 | MC06 MC15 | Ambiguous 01:30 at the autumn clock change, nonexistent spring time, weekend, month end and travel to another zone | Show resolved instant and offset. Ask only about a material ambiguity. Preserve the original scheduled instant after travel. |
| A27 | MC07 MC22 | Friday work arrives Monday. Classifier returns half a page during seat rotation. | Distinguish occurrence and receipt. Show missing coverage. Reacquire authorized sources without private generation leakage. |
| A28 | MC05 MC11 | Disk full just before saving a draft, unavailable device storage and a forced quit | Show unsaved state while text is recoverable. Never claim a lost draft was saved. Restore earlier durable text and disclose the difference. |
| A29 | MC04 MC19 | Two machines choose conflicting actions while a third device replays an old approval offline | One authorized disposition. Losing device sees who acted and when. No release from the offline queue. |
| A30 | MC24 MC32 | Kill worker, coordinator and client separately before and after acceptance, persisted result and acknowledgment | Reattach by actual run and attempt. One chargeable start per admitted attempt. No fabricated result. |
| A31 | MC27 MC28 | Repeated dependency notification races cancellation. Peer A waits for B while B waits for A. | No recursive start, hidden deadlock or dispatch after cancellation. Surface the actual conflict once and continue unrelated work. |
| A32 | MC29 MC30 | Partition after a move, replay old placement, delay cancellation and reconnect the prior owner | One writer. Only a settled epoch may accept new mutations. Retain pending cancellation until a real answer. |
| A33 | MC29 MC33 | Blob missing its last part, corrupted part, destination full or manifest expired | No partial execution or fabricated preview. Show remedy, resume permitted parts, validate whole digest and clean abandoned temporary data. |
| A34 | MC18 MC39 | Stale green test arrives after a red run. Heartbeat continues but no actual work progresses. | Identify the revision and last verified milestone. Show what is unknown. Recovery cannot silently overwrite newer findings. |
| A35 | MC02 MC20 | Outside edit or deletion while a reply is open. Provider sends a late correction after closure. | Keep a safe draft, reopen the relevant fact once and require review of missing or changed context. |
| A36 | MC07 MC11 MC22 | A watch fires while registering, then immediately archive, restart and reconnect | A confirmed watch survives compaction. One notification with the actual result. An unavailable watcher never promises monitoring. |

## Coordination, collaboration and presentation

| Fault | Journeys | Disturbance | Observable result and recovery |
|---|---|---|---|
| A37 | MC24 MC28 | Two workers touch one file containing existing human edits. One ignores cancellation. | Retain partial work, protect human edits, hold competing writer and show remaining scope. Verify a combined result before review. |
| A38 | MC23 MC24 | No external scope approved, missing binary, shared folder replaced and advisory-only isolation | Distinguish setup, identity, consent and isolation. No profile mutation or silent native fallback. Authorized stages continue. |
| A39 | MC25 MC26 | Race the last Fast reservation, then remove tier support, return no usage and change account inside the browser | At most one reservation. No duplicate request. Unknown stays unknown. Stop input on identity mismatch. |
| A40 | MC31 MC38 | Same reviewer returns twice. Another rejects. A late approval arrives after the base changes. | Preserve dissent, reject obsolete verdicts and require the correct number of independent current slots. |
| A41 | MC35 MC36 MC37 | A reviewer disconnects at the fifteenth second, another joins, writer switches devices and stale draft packets arrive | Expire the old overlay without losing submitted notes. Require audience confirmation. A single current writer resumes with no replay of typing history. |
| A42 | MC36 MC37 | IME composition, paste, Unicode deletion and simultaneous pins while trying to resolve someone’s draft | No premature submission. Remote text converges on committed characters. Pending text cannot be resolved, indexed or given to agents. |
| A43 | MC33 MC34 | Zoom, rotate, wrap, move the target, collide three pins and remove a target entirely | Preserve semantic targets and named alternatives. Require manual reattachment when uncertain. No guessed coordinate applied. |
| A44 | MC38 MC39 | Accepted notes are edited, new feedback arrives mid-click and the response is lost | Freeze selected revisions, reconcile the old key, keep late work linked separately and prevent duplicate application. |
| A45 | MC04 MC10 | Held Return, double tap, drag across buttons, pasted newline, OS shortcut and keyboard repeat during advance | One intent. No new activation during transitions, composition or dialogs. All actions reachable without hover. |
| A46 | MC05 MC09 | Scrollback during a 10,000-line stream, final log page arrives as Next disappears, switch projects and press Back | Tail remains inspectable. No stale click, focus loss or hidden recipient switch. Observe the new page or terminal state before acting again. |
| A47 | MC03 MC10 | 320 px, 400% zoom, dark paper, high contrast, long translations and a software keyboard | All relevant terms and controls reachable. Stable reading order, visible focus, minimum targets and no unintended page-wide horizontal scroll. |
| A48 | MC07 MC12 | PM offline, synthesis fails, provider returns malformed content or an unsupported confident claim | Preserve the original authorized question, exception and evidence. No invented certainty or missing owner. Regenerate without acknowledging anything. |
| A49 | MC14 MC19 | A stale campaign approval races an embargo change, incident and region-specific deployment | No public claim about unverified customers. Hold affected sends and identify the independent recovery actions. |
| A50 | MC21 MC40 | Roll back the default entry surface during an open review and an uncertain external effect | Existing authorized links, status, revoke and recovery remain available. Stop new admissions without replaying accepted work. |
| A51 | MC06 MC11 | One person clears a revision while the other device receives its correction. A reviewer has not opened either. | Only the first person’s exact revision loses its dot. Restore each view and check the correction still demands attention. |
| A52 | MC08 | Turn off learned guidance, then reconnect an old client with unsent preference edits | A delayed write cannot undo reset. Explain the conflict once. Honor explicit changes without reviving observations from before reset. |
| A53 | MC27 MC29 | Swap a project grant between pages of search and reuse the previous cursor | Recheck every page and deep link. No private snippets, counts or workspace hints. Restart safely after scope changes. |
| A54 | MC03 MC16 | A new independent ask arrives at the same instant the last eligible row is resolved | Apply one coherent snapshot. No flash of success, disappearing urgent item, negative counter or inherited activation. |
| A55 | MC10 MC23 | Two locally identical display names under high zoom. One account signs out while the keyboard selection is on it. | Keep the identity readable and focus safe. No switch to an adjacent provider. Require a new selection before dispatch. |

## Existing Hudson work under stress

| Fault | Journeys | Disturbance | Observable result and recovery |
|---|---|---|---|
| A56 | MC41 MC02 | An old notification opens after account switch. A delayed channel answer races the laptop. | No cross-account preview or second response. Inspect the accepted decision in its original conversation after sign-in. |
| A57 | MC42 MC50 | A test merchant changes currency and removes cancellation while the total looks identical. Crash after charge. | Require fresh terms. No charge on stale acceptance. Reconcile any accepted order before retry. Never present a refund as finished on request alone. |
| A58 | MC43 MC16 | A backlog reuses event IDs across two authorized sources. Replay the original event after an escalation and a route change. | Deduplicate by real source identity and version. Preserve escalation, correct audience and time. Reconcile any items already routed. |
| A59 | MC44 MC26 | Two server forms use the same field and call label. One requests a protected value while the other is focused. | Bind to connection, call, principal and revision. No secret in ordinary input. Explicit decline reaches the right server once. |
| A60 | MC45 MC24 | A capability is replaced after preview and its text claims it may send externally | Recheck source and version. No newly inferred permission. Keep prior artifacts attributed and offer the permitted recovery path. |
| A61 | MC46 MC29 | Last permitted batch and duplicate resume race at a spending boundary during host transfer | One admitted continuation within the actual allowance or a visible hold. Reconcile partial output and charges. Never infer zero spend from missing usage. |
| A62 | MC47 MC32 | An offline host receives an old resume after a newer hold. Another already sent a message. | Only the current signed state applies. Report actual reachability and prior effects, block new admissions on held hosts and require authorized release. |
| A63 | MC48 MC07 | A fork contains a historical approval and a now-deleted attachment. A recap retrieves the earlier turn. | Separate historical terms from authority. No resurrected attachment, inherited permission or extra delivery. Link the current decision where permitted. |
| A64 | MC49 MC05 | Update fails during save, an older archive is restored twice and a deleted account later reconnects | Preserve the last durable draft only for its owner. No active effects from imports, resurrection from caches or false claim that an offline device erased data. |
| A65 | MC50 MC28 | A bundled tool program gets a legitimate result, then attempts a newly revoked action and retries after a partial failure | Check each operation independently. Preserve permitted results. Zero revoked effects. Report the consequential block without making the owner parse a program trace. |
| A66 | MC51 | Ten thousand routine events, a late playtest correction and a missing host arrive with zero pending choices | Keep the named idea and material correction. Reconcile cohorts and sources. Never present an agent trial as human feedback. |
| A67 | MC51 | The designer changes seats and a pinned scene loses access during restart | Restore only permitted history. Do not send private notes to the replacement. Explain the missing anchor and allow a new selection. |
| A68 | MC51 | An exploratory remark sounds imperative. A generation times out, then returns after the scene changed | No live redirection, replayed charge or stale proof. Keep the concept on its source version and offer a current comparison. |
| A69 | MC51 | An accepted change loses its acknowledgement. Terrain misses the deadline, then replies twice | Reconcile before retry. One scoped change, no silent lapse of the manager’s obligation and one authorized return to the designer. |
| A70 | MC51 | Another project becomes urgent during the session. The next walk contradicts the manager’s expectation | Return to the same place with the deadline visible. Surface the contrary result and its evidence without opening every worker update. |

## Combine failures

For the studio combine A67 + A68 + A70. Restore a working session after a seat change with a late concept, a contrary walk and new urgency. Verify both the local boundary and the wider brief. Replay A03 + A13 + A04 with a true privacy report midway and another after the burst. Combine A28 + A29 + A32 at the release button. Combine A41 + A42 + A44 before reopening on a second client. Then vary one factor at a time to isolate the first divergence. Record the smallest failing sequence, seed, client, clock, visible consequence and recovery. Preserve every distinct material consequence even when display groups or pagination change.
