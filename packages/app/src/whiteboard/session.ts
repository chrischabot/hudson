import type {
	BoardOperation,
	BoardState,
	WhiteboardEvent,
	WhiteboardRequest,
} from "@hudson/platform/whiteboard";
import type { ThreadViewData } from "../workspace-views/types.ts";
import { frame, interact } from "./interaction.ts";
import { BoardVoice, type Exchange } from "./media.ts";
import { canSendVideo, OfferCache } from "./offer.ts";
import { type BoardModel, selected } from "./scene.ts";
import { addFiles, sharedContext } from "./sharing.ts";

interface Options {
	readonly node: HTMLDialogElement;
	readonly thread: () => ThreadViewData | undefined;
	readonly request: Exchange;
	readonly refresh: () => void;
	readonly close: () => void;
	readonly signal: AbortSignal;
}

export class BoardSession {
	readonly id = crypto.randomUUID();
	readonly model: BoardModel;
	private voice: BoardVoice | undefined;
	private readonly offers = new OfferCache();
	private scheduled = 0;
	constructor(
		private readonly options: Options,
		title: string,
		canShareRoom: boolean,
		private brief: string,
	) {
		this.model = {
			title,
			board: { document: { revision: 0, figures: [] }, selection: null, undo: false, redo: false },
			camera: { x: 0, y: 0, zoom: 1 },
			tool: "point",
			color: "blue",
			loaded: false,
			pending: false,
			error: "",
			edit: null,
			ghost: null,
			from: null,
			confirming: false,
			voice: "off",
			pace: "natural",
			visuals: true,
			live: "off",
			voices: null,
			choice: "",
			loadingVoices: false,
			thinking: false,
			muted: false,
			canShareRoom,
			shareRoom: false,
			brief,
			shareBrief: false,
			project: null,
			shareProject: false,
			folder: null,
			picking: false,
			inquiries: [],
			sharedFiles: [],
			captions: [],
			partial: {},
			panel: null,
		};
	}
	private refresh = () => {
		if (this.options.signal.aborted || this.scheduled) return;
		this.scheduled = requestAnimationFrame(() => {
			this.scheduled = 0;
			this.options.refresh();
		});
	};
	updateBrief(brief: string) {
		this.brief = brief;
		if (this.model.shareBrief || this.model.brief === brief) return;
		this.model.brief = brief;
		this.refresh();
	}
	private set(state: BoardState) {
		const m = this.model;
		if (state.document.revision < m.board.document.revision) return false;
		m.board = state;
		if (m.tool === "point") m.color = selected(m)?.color ?? m.color;
		if (!state.document.figures.some((f) => f.id === m.from)) m.from = null;
		return true;
	}
	private async submit(q: WhiteboardRequest) {
		const m = this.model;
		if (m.pending || this.options.signal.aborted) return false;
		m.pending = true;
		this.refresh();
		try {
			const reply = await this.options.request(q);
			if (this.options.signal.aborted) return false;
			if (reply.state) this.set(reply.state);
			if (!reply.ok) {
				m.error = reply.message;
				return false;
			}
			if (!reply.state) throw new Error("No whiteboard returned");
			return true;
		} catch {
			m.error = "Couldn’t reach the local whiteboard. Reopen this conversation in Hudson desktop.";
			return false;
		} finally {
			m.pending = false;
			this.refresh();
		}
	}
	private warm() {
		const m = this.model;
		if (this.voice || !m.loaded || this.options.signal.aborted) return;
		this.offers.prepare(m.visuals && canSendVideo());
		void this.options.request({ session: this.id, op: "warm" }).catch(() => undefined);
	}
	async open(room: { owner: string; threadId: string } | null) {
		const { node, signal } = this.options;
		const m = this.model;
		const hover = (e: Event) => {
			if (e.target instanceof Element && e.target.closest('[data-wb="call"]')) this.warm();
		};
		node.addEventListener("pointerover", hover, { signal });
		node.addEventListener("focusin", hover, { signal });
		interact({
			model: m,
			node,
			signal,
			refresh: this.refresh,
			apply: (changes: readonly BoardOperation[], revision: number) =>
				this.submit({ session: this.id, op: "edit", edit: { revision, changes } }),
			select: (id) => {
				if (id !== m.board.selection) void this.submit({ op: "select", id, session: this.id });
			},
			history: (op) =>
				void this.submit({ op, revision: m.board.document.revision, session: this.id }),
			handle: this.handle,
			ask: this.ask,
		});
		node.addEventListener(
			"change",
			(e) => {
				const picker = e.target;
				if (
					picker instanceof HTMLSelectElement &&
					picker.hasAttribute("data-wb-voice") &&
					!this.voice
				) {
					m.choice = picker.value;
					this.refresh();
					return;
				}
				if (
					!(picker instanceof HTMLInputElement) ||
					!picker.files ||
					picker.type !== "file" ||
					m.voice !== "off"
				)
					return;
				const files = Array.from(picker.files);
				picker.value = "";
				void addFiles(m, files).then(this.refresh);
			},
			{ signal },
		);
		if (
			await this.submit(
				room
					? { session: this.id, op: "open", owner: room.owner, threadId: room.threadId }
					: { session: this.id, op: "personal" },
			)
		) {
			m.loaded = true;
			this.warm();
			if (room) void this.sources("sources");
			frame(node, m);
			this.refresh();
			node.querySelector<HTMLElement>("[data-wb-stage]")?.focus();
		}
	}
	private async sources(op: "sources" | "chooseFolder" | "forgetFolder") {
		const m = this.model;
		if (this.voice || (op !== "sources" && m.picking)) return;
		if (op !== "sources") {
			m.picking = true;
			this.refresh();
		}
		try {
			const reply = await this.options.request({ session: this.id, op });
			if (this.options.signal.aborted || this.voice) return;
			if (!reply.ok) {
				if (op !== "sources") m.error = reply.message;
			} else if (op === "sources") m.project = reply.project ?? null;
			else if (op === "forgetFolder" || reply.folder) {
				m.folder = reply.folder ?? null;
				m.error = "";
			}
		} catch {
			if (op !== "sources") m.error = "Couldn’t select the project folder. Try again.";
		} finally {
			if (op !== "sources") m.picking = false;
			this.refresh();
		}
	}

	receive = (event: WhiteboardEvent) => {
		if (this.options.signal.aborted || event.session !== this.id || event.call !== this.voice?.id)
			return;
		const m = this.model;
		switch (event.kind) {
			case "draw": {
				const added = event.state.document.figures.length > m.board.document.figures.length;
				if (this.set(event.state) && (event.frame || added) && !m.ghost && !m.edit)
					frame(this.options.node, m, event.frame ? m.board.selection : null);
				break;
			}
			case "speech": {
				if (event.done) {
					delete m.partial[event.role];
					if (event.text.trim()) {
						m.captions.push({ role: event.role, text: event.text.trim() });
						if (m.captions.length > 120) m.captions.shift();
					}
				} else m.partial[event.role] = event.text;
				break;
			}
			case "investigation":
				if (m.inquiries[0]?.status === "working") m.inquiries[0] = event.investigation;
				else m.inquiries.unshift(event.investigation);
				if (m.inquiries.length > 8) m.inquiries.pop();
				break;
			case "task":
				m.thinking = event.running;
				break;
			case "ended":
				this.end(event.message);
				return;
		}
		this.refresh();
	};
	private end(message = "") {
		const m = this.model;
		const voice = this.voice;
		this.voice = undefined;
		const stopped = voice?.close();
		if (message) m.error = message;
		m.voice = "off";
		m.live = "off";
		if (m.panel === "visuals") m.panel = null;
		if (m.inquiries[0]?.status === "working")
			m.inquiries[0] = {
				...m.inquiries[0],
				status: "stopped",
				message: "Investigation stopped when the call ended.",
			};
		m.folder = null;
		m.shareProject = false;
		m.project = null;
		if (!this.options.signal.aborted && m.canShareRoom) void this.sources("sources");
		m.muted = false;
		m.thinking = false;
		m.partial = {};
		void stopped?.then(() => this.warm());
		this.refresh();
	}
	private async voices(save = false) {
		const m = this.model;
		if (this.voice || m.loadingVoices || (save && !m.voices)) return;
		m.loadingVoices = true;
		m.error = "";
		this.refresh();
		try {
			const result = await this.options.request(
				save && m.voices
					? { op: "saveVoice", session: this.id, voice: m.choice, current: m.voices.selected }
					: { op: "voices", session: this.id },
			);
			if (this.options.signal.aborted) return;
			if (!result.ok) {
				m.error = result.message;
				m.voices = null;
			} else if (result.accountVoices) {
				m.voices = result.accountVoices;
				m.choice = m.voices.selected;
			} else throw new Error();
		} catch {
			m.error = "Couldn’t load account voices. Reopen voice settings.";
			m.voices = null;
		} finally {
			m.loadingVoices = false;
			this.refresh();
		}
	}
	private call() {
		const m = this.model;
		const thread = this.options.thread();
		if (!m.loaded || m.picking || m.loadingVoices || this.voice || (m.canShareRoom && !thread))
			return;
		m.voice = "connecting";
		if (m.panel === "voice") m.panel = null;
		m.error = "";
		const voice: BoardVoice = new BoardVoice({
			session: this.id,
			request: this.options.request,
			pace: m.pace,
			visuals: m.visuals,
			sharing: (state, error) => {
				if (this.voice !== voice) return;
				m.live = state;
				if (error) m.error = error;
				if (state === "board" || state === "screen") m.panel = null;
				this.refresh();
			},
			status: (status) => {
				if (this.voice !== voice) return;
				m.voice = status;
				this.refresh();
			},
			end: (message) => {
				if (this.voice === voice) this.end(message);
			},
		});
		this.voice = voice;
		void voice.start(
			sharedContext(m, thread),
			{
				...(m.shareProject && m.project ? { project: m.project.ticket } : {}),
				...(m.folder ? { folder: m.folder.ticket } : {}),
			},
			(visuals) => this.offers.take(visuals),
		);
	}
	private ask = async (text: string) => {
		const voice = this.voice;
		if (!voice) return false;
		try {
			const reply = await this.options.request({
				session: this.id,
				call: voice.id,
				op: "ask",
				text,
			});
			if (this.voice !== voice) return false;
			if (reply.ok) return true;
			this.model.error = reply.message;
		} catch {
			this.model.error = "Your question didn’t reach the call. Try again.";
		}
		this.refresh();
		return false;
	};
	private async copy() {
		const m = this.model;
		try {
			await navigator.clipboard.writeText(
				m.captions.map((c) => `${c.role === "user" ? "You" : "Hudson"}: ${c.text}`).join("\n\n"),
			);
		} catch {
			m.error = "Clipboard unavailable. Select the conversation text to copy it.";
			this.refresh();
		}
	}
	private handle = (action: string) => {
		const { node } = this.options;
		const m = this.model;
		switch (action) {
			case "close":
				this.options.close();
				return;
			case "end":
				this.end();
				return;
			case "call":
				this.call();
				break;
			case "mute":
				m.muted = !m.muted;
				this.voice?.mute(m.muted);
				break;
			case "dismiss-error":
				m.error = "";
				break;
			case "dismiss":
				m.panel = null;
				break;
			case "voice":
				if (!this.voice) {
					m.panel = m.panel === "voice" ? null : "voice";
					if (m.panel === "voice") void this.voices();
				}
				break;
			case "save-voice":
				void this.voices(true);
				break;
			case "reload-voices":
				void this.voices();
				break;
			case "patient":
			case "natural":
			case "quick":
				if (!this.voice) m.pace = action;
				break;
			case "allow-visuals":
				if (!this.voice) {
					m.visuals = !m.visuals;
					this.warm();
				}
				break;
			case "visuals":
				m.panel = m.panel === "visuals" ? null : "visuals";
				break;
			case "share-board":
			case "share-screen":
				m.error = "";
				void this.voice?.view?.start(action === "share-board" ? "board" : "screen", node, m);
				break;
			case "stop-sharing":
				this.voice?.view?.stop();
				break;
			case "sources":
				m.panel = m.panel === "sources" ? null : "sources";
				break;
			case "project":
				if (!this.voice && m.project) m.shareProject = !m.shareProject;
				break;
			case "folder":
				void this.sources("chooseFolder");
				return;
			case "forget-folder":
				void this.sources("forgetFolder");
				return;
			case "stop-inquiry":
				this.voice?.interrupt();
				return;
			case "evidence":
				m.panel = m.panel === "evidence" ? null : "evidence";
				break;
			case "history":
				m.panel = m.panel === "conversation" ? null : "conversation";
				break;
			case "brief":
				if (!this.voice && m.brief) {
					m.shareBrief = !m.shareBrief;
					if (!m.shareBrief) m.brief = this.brief;
				}
				break;
			case "share":
				if (!this.voice) m.shareRoom = !m.shareRoom;
				break;
			case "files":
				if (!this.voice) node.querySelector<HTMLInputElement>("[data-wb-files]")?.click();
				return;
			case "copy":
				void this.copy();
				return;
			default:
				if (action.startsWith("remove-") && !this.voice)
					m.sharedFiles = m.sharedFiles.filter((_, i) => i !== Number(action.slice(7)));
		}
		this.refresh();
	};
	dispose() {
		cancelAnimationFrame(this.scheduled);
		this.end();
		this.offers.discard();
		this.model.sharedFiles = [];
		this.model.captions = [];
		this.model.inquiries = [];
		void this.options.request({ session: this.id, op: "close" }).catch(() => undefined);
	}
}
