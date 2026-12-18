import { type CodexPipe, type Incoming, isolatedCodex, privateDirectory } from "./codex-pipe.ts";
import { BoardFault } from "./document.ts";

const idle = 10 * 60_000;

interface Route {
	readonly incoming: Incoming;
	readonly fail: (error: BoardFault) => void;
}

export class CodexStandby {
	private readonly dir = privateDirectory();
	private readonly ready: Promise<CodexPipe>;
	private readonly timer: ReturnType<typeof setTimeout>;
	private pipe: CodexPipe | undefined;
	private route: Route | undefined;
	private taken = false;
	private dropped = false;

	constructor(private readonly gone: (standby: CodexStandby) => void) {
		this.timer = setTimeout(() => this.drop(), idle);
		this.timer.unref?.();
		this.ready = isolatedCodex(
			this.dir.path,
			(pipe) => {
				this.pipe = pipe;
				if (this.dropped) pipe.close();
			},
			this.incoming,
			this.fail,
			this.check,
		).then(async (pipe) => {
			await pipe.reasoningModel();
			this.check();
			return pipe;
		});
		this.ready.catch(() => this.drop());
	}

	private check = () => {
		if (this.dropped) throw new BoardFault("Voice preparation stopped.");
	};

	private incoming: Incoming = (method, params, id) => {
		if (this.route) return this.route.incoming(method, params, id);
		if (id !== undefined) this.pipe?.respond(id);
		else if (
			method === "model/rerouted" ||
			(method === "account/updated" && params.authMode !== "chatgpt")
		)
			this.drop();
	};

	private fail = (error: BoardFault) => {
		if (this.route) this.route.fail(error);
		else this.drop();
	};

	async take(route: Route) {
		if (this.taken || this.dropped) return undefined;
		this.taken = true;
		clearTimeout(this.timer);
		const pipe = await this.ready.catch(() => undefined);
		if (!pipe || this.dropped) {
			this.drop();
			return undefined;
		}
		this.route = route;
		this.gone(this);
		return { pipe, dir: this.dir };
	}

	drop() {
		if (this.dropped || this.route) return;
		this.dropped = true;
		clearTimeout(this.timer);
		this.pipe?.close();
		try {
			this.dir.release();
		} catch {}
		this.gone(this);
	}
}
