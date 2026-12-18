# Talk through a diagram in Hudson

Open **Whiteboard** in the header of a local Chief, project or thread conversation in Hudson desktop. Each conversation keeps its own drawing on this Mac. From the welcome screen, **Open personal whiteboard** gives you a separate board even before you connect a host.

You can draw and save offline. Double-click empty space to make a note. Pick the arrow tool and click two notes in order. The arrow follows when you drag either note. Double-click the arrow to label it. You can also draw freehand, erase, pan, zoom and fit the diagram to the window.

## Try a conversation

1. Sign in to the local Codex CLI with ChatGPT. Voice needs a compatible Codex app-server with realtime voice and reasoning model access. Hudson uses the default reasoning model offered by your Codex account. It requests `gpt-live-1.2-codex` for voice. The service decides which model actually handles the call. To select specific supported models, set `HUDSON_WHITEBOARD_MODEL` and `HUDSON_WHITEBOARD_VOICE_MODEL` before opening Hudson.
2. Choose **Context** if you want to include recent messages, a project brief or a few text files. Review the material before sharing.
3. Choose **Start voice**. Hudson checks the Codex sign-in, included usage and reasoning model again before asking for the microphone. Grant microphone access to connect. Try “Draw a browser and a server. Show me where the request starts.”
4. Select the arrow and ask “Why do we need this step? Show me what changes if we add a cache.” Speak over the reply to interrupt. You can also mute your microphone and type a question during the call.
5. Use **Undo** to take back a drawing, including a change by Hudson. **End call** releases the microphone and leaves the drawing open.

Press Enter to save a note or Shift-Enter to insert a line. Use the arrow keys to nudge the selected note or stroke. Delete removes it and any attached arrows. Command-Z undoes the last edit and Shift-Command-Z redoes it. Undo history lasts until you close the board.

## Choose a voice and reply pace

Before starting a call, open **Voice settings**. The voice list comes from your ChatGPT account. Pick a voice, choose **Change account voice** and confirm in the desktop dialog. This changes the voice for future calls across the account, including other Codex clients. Closing the panel without confirming leaves the account alone.

Choose **Patient** if you often stop mid-sentence to think, **Natural** for conversation or **Quick** for short exchanges. These choices guide the model and change how long Hudson quiets its speaker after you talk. The Codex connection does not offer a precise server-side pause duration. Speaking over Hudson also interrupts the current reasoning turn and cancels an active lookup.

## Show Hudson what you see

**Allow live sharing** lets the next call reserve a video channel. You can switch it off in **Voice settings** for audio only. The channel starts empty. Hudson never opens the camera.

During a call, choose **Share** and then one of the following.

- **Share board** sends a drawing of the board viewport, including strokes in progress, selected objects and a red dot for your pointer. Try pointing at an arrow and asking “What would break if I reversed this?” The video excludes side panels, draft text, captions and other windows. The reasoning tools still have their usual access to saved board objects.
- **Share window or screen** opens a desktop picker. Select the smallest window you need. Hide sensitive text and notifications before choosing an entire display. macOS may require Screen Recording access. Hudson does not send system audio.

Speak or type a question while sharing. Live voice can use the view and delegate changes to the drawing tools. Use the drawing tools and Findings to check fine details. Live video can miss small labels or fast movements.

The sharing bar stays visible until you choose **Stop sharing** or end the call. Muting the microphone leaves sharing on. Stop sharing before choosing another source. Earlier frames may remain in the conversation after you stop. If Codex declines video, keep talking or end the call and reconnect with **Allow live sharing** off.

## Investigate a project

Open **Whiteboard** in a local project conversation, then choose **Context** before starting the call.

- **Allow project access** lets Hudson look up the current project's goal, decisions, work, reports and mission results. The project name appears beside the control. The separate **Include project brief** button shares a snapshot instead.
- **Choose project folder** opens a native picker. Select the repository or a narrower folder for questions about implementation. This also works from a personal, Chief or thread whiteboard. The room alone never grants access to a checkout.

You can choose either source or both. Choose **Start voice** and try “Compare what we promised about checkout expiry with what the code enforces. Draw the gap.” To ask in writing, mute the microphone and use **Ask Hudson**.

Hudson starts a private investigation. The voice agent chooses the relevant sources from those you shared. When a question needs both, a project worker and a folder worker look in parallel. Hudson gives each worker up to five matching excerpts to start with. A worker can list paths, search text and read more excerpts if it needs them. It cannot run commands, edit project files, dispatch more work or draw. Hudson uses the same mission dispatch, assignment, wait and settlement operations as project work in a temporary project store. It leaves ongoing assignments and the real project queue alone.

The answer appears beside **Findings** as soon as Hudson checks the worker receipts. When you ask for a simple comparison or sequence on an empty board, the labels can come back with the answer. A single worker can supply them with its cited finding. For two sources, the orchestrator compares the reports and supplies the labels. Hudson draws the diagram in one undoable edit. For more complex diagrams or a board with existing work, the voice agent can use the drawing tools after the lookup.

For a simple diagram, Hudson sends the checked sentence straight to Codex voice as soon as the drawing is ready. The voice may paraphrase or round numbers. Check **Findings** for the exact answer and sources. Project calls need a Codex version that supports client-managed voice replies. If speech fails, the board stays open.

Open **Findings** to see what each worker found. Expand a location to inspect the actual excerpt. For code, the numbers refer to lines in the file at the time of the read. For project records, they refer to the lines in Hudson's text view. These excerpts establish what was read. Check the reasoning against them, especially when a decision, a report and a checkout disagree. A checkout alone cannot establish what is deployed.

Try “What would that mean for someone returning a minute later?” Hudson can use the last finding in this call to point at the diagram or add a connected note without running the workers again. If you change the board or select something, Hudson needs to read the current drawing before editing it. Say “Check again” for a fresh lookup. Speak over Hudson, edit the diagram or choose **Stop investigation** to interrupt. The most recent eight investigations stay in memory until you close the board. Ending the call clears project and folder access.

### Scope and limits

The project lookup requires a local project room on its current host. Hudson checks the room and project binding before reading and before using results. Workers can see selected fields from up to 100 records of each kind within a bounded scan. Older records or large reports may be missing.

Folder access covers supported text and source files up to 512 KiB. Hudson skips hidden files, symbolic and hard links, common generated and credential paths, and files matching common credential patterns. It applies exclusions from readable local Git ignore files conservatively. These filters cannot recognize every secret. Only select material you are comfortable sharing with OpenAI.

The folder index has a 24,000-file limit. Each worker has up to 14 read operations and a search budget. Investigations time out after 90 seconds. A worker must cite an excerpt it actually received. Hudson marks partial results, and a failed investigation cannot draw a new answer. If evidence is missing, narrow the folder or ask about one file, symbol or decision at a time.

## What leaves the Mac

Voice sends your microphone audio to OpenAI. While sharing, OpenAI also receives the selected video feed. Hudson does not record video. The backing reasoning session can read the current diagram, selection, typed questions and any context you choose. It can add, update, remove and point at objects. If you allow investigations, the orchestrator and workers also use your Codex sign-in. Questions, source names, file paths, excerpts and findings can reach OpenAI. The investigation tools have no write access to your project.

The project brief can include the project name and goal, an available plan summary and up to three reports. It may finish loading after the board opens. Preview the brief in **Context**. Choosing **Include project brief** keeps that version until you deselect it.

At call start you can also share up to 12 recent messages and up to eight small UTF-8 files within a combined 20,000-character limit. Drafts, attachments and tool output are excluded from conversation sharing. Hudson blocks several common credential formats. Review the text yourself before sending it. End the call to change what you share.

Hudson saves the drawing under the desktop profile’s whiteboards directory. It keeps captions in memory while the board is open. Copy the transcript from **Conversation** before closing if you want to keep it. Clearing the drawing and closing the board removes its contents from the current local board. It cannot recall data already shared with OpenAI.

## Included usage

Voice uses the local Codex sign-in. To connect quickly, Hudson prepares a call while the whiteboard is open: it starts an isolated Codex process, checks the sign-in, plan, usage and default reasoning model, and builds the audio and video connection offer. Preparing reads account state only. It starts no conversation, sends no audio and doesn’t open the microphone. Hudson repeats the configuration, sign-in and usage checks when you choose **Start voice**, rebuilds an offer older than two minutes, and closes the prepared process after ten idle minutes or when the last whiteboard closes. OpenAI’s Instant Connect tickets need an API key, so Hudson doesn’t use them.

Hudson refuses API-key authentication, unrecognized or metered plans, provider overrides and missing permission for ordinary included usage. It requires an identifiable account and checks reported usage at startup and every 15 seconds and listens for limit updates. It stops at 95% of a reported usage window or on a drop in reported credits. There is no API-key fallback or automatic purchase.

These checks depend on the timestamps and accuracy of provider reports. Only the provider can enforce a hard spending limit. A call can consume included allowance. If a call stops, the diagram is still available for local editing.

## Verification

Run `bun scripts/test.ts e2e/desktop/whiteboard.test.ts e2e/desktop/whiteboard-mission.test.ts e2e/desktop/whiteboard-live.test.ts` for isolated desktop and mission journeys. They use a local WebRTC peer, a virtual microphone and a test Codex process. They do not contact a model or use a personal sign-in. The [desktop security journeys](../e2e/desktop/desktop-security.test.ts) also verify project context and cross-room isolation.
