import type { WhiteboardRequest, WhiteboardResponse } from "@hudson/platform/whiteboard";

export type Exchange = (request: WhiteboardRequest) => Promise<WhiteboardResponse>;
type Port = {
	readonly session: string;
	readonly request: Exchange;
	readonly status: (value: "listening" | "speaking" | "hearing") => void;
	readonly end: (message: string) => void;
};
const permissionError =
	"Hudson needs microphone access. Allow it in your computer’s privacy settings, then try again.";

function level(source: AnalyserNode, buffer: Float32Array<ArrayBuffer>) {
	source.getFloatTimeDomainData(buffer);
	let sum = 0;
	for (const x of buffer) sum += x * x;
	return Math.sqrt(sum / buffer.length);
}

export class BoardVoice {
	readonly id = crypto.randomUUID();
	private peer?: RTCPeerConnection;
	private audio?: HTMLAudioElement;
	private mic?: MediaStream;
	private ctx?: AudioContext;
	private closed = false;
	private started = false;
	private opened = false;
	private muted = false;
	private volumeTimer: number | undefined;
	private heartbeat: number | undefined;
	private deadline: number | undefined;
	private disconnection: number | undefined;
	private status = "";

	constructor(private readonly port: Port) {}

	private binding() {
		return { session: this.port.session, call: this.id };
	}

	private async send(op: "interrupt" | "heartbeat" | "stop") {
		if (this.closed && op !== "stop") return;
		try {
			const reply = await this.port.request({ op, ...this.binding() });
			if (!reply.ok) this.fail(reply.message);
		} catch {
			this.fail("The desktop voice connection was lost.");
		}
	}

	private fail(message: string) {
		if (this.closed) return;
		this.close();
		this.port.end(message);
	}

	private listen(remote: MediaStream) {
		const ctx = this.ctx;
		const audio = this.audio;
		if (!ctx || !audio || !this.mic) return;
		const input = ctx.createAnalyser();
		const output = ctx.createAnalyser();
		input.fftSize = 1024;
		output.fftSize = 1024;
		ctx.createMediaStreamSource(this.mic).connect(input);
		ctx.createMediaStreamSource(remote).connect(output);
		const samples = new Float32Array(1024);
		let speaking = 0;
		let lastVoice = -Infinity;
		let lastSound = -Infinity;
		let talking = false;
		let floor = 0.003;
		window.clearInterval(this.volumeTimer);
		this.volumeTimer = window.setInterval(() => {
			if (this.closed) return;
			const now = performance.now();
			const rms = this.muted ? 0 : level(input, samples);
			if (level(output, samples) > 0.005) lastSound = now;
			const threshold = Math.min(0.065, Math.max(0.012, floor * 3.6));
			if (rms < threshold && now - lastVoice > 400) floor = 0.96 * floor + 0.04 * rms;
			speaking = rms > threshold ? speaking + 1 : 0;
			if (speaking >= 2) lastVoice = now;
			const active = !this.muted && now - lastVoice < 260;
			if (active !== talking) {
				talking = active;
				audio.volume = active ? 0 : 1;
				if (active) void this.send("interrupt");
			}
			const status = active ? "hearing" : now - lastSound < 240 ? "speaking" : "listening";
			if (status !== this.status && this.opened) {
				this.status = status;
				this.port.status(status);
			}
		}, 25);
	}

	interrupt() {
		void this.send("interrupt");
	}

	async start(context: string, access: { project?: string; folder?: string }) {
		if (
			!navigator.mediaDevices?.getUserMedia ||
			typeof RTCPeerConnection === "undefined" ||
			typeof AudioContext === "undefined"
		) {
			this.fail("This desktop window doesn’t support voice. Reopen your local Hudson room.");
			return;
		}
		let step = "call";
		this.deadline = window.setTimeout(
			() => this.fail("Voice took too long to connect. Check your microphone and Codex sign-in."),
			45000,
		);
		try {
			this.started = true;
			const permission = await this.port.request({
				op: "prepare",
				...this.binding(),
				context,
				...access,
			});
			if (this.closed) return;
			if (!permission.ok) return this.fail(permission.message);
			step = "mic";
			const mic = await navigator.mediaDevices.getUserMedia({
				audio: {
					echoCancellation: true,
					noiseSuppression: true,
					autoGainControl: true,
					channelCount: 1,
				},
				video: false,
			});
			if (this.closed) {
				for (const track of mic.getTracks()) track.stop();
				return;
			}
			this.mic = mic;
			const track = mic.getAudioTracks()[0];
			if (!track) throw new Error("missing audio track");
			track.onended = () =>
				this.fail("Microphone disconnected. Choose another microphone and reconnect.");
			const ctx = new AudioContext();
			this.ctx = ctx;
			await ctx.resume();
			if (this.closed) return;
			step = "call";
			const peer = new RTCPeerConnection({ iceServers: [] });
			this.peer = peer;
			const audio = new Audio();
			this.audio = audio;
			audio.autoplay = true;
			peer.addTrack(track, mic);
			const channel = peer.createDataChannel("oai-events");
			const connected = () => {
				if (
					this.closed ||
					this.opened ||
					peer.connectionState !== "connected" ||
					!audio.srcObject ||
					channel.readyState !== "open"
				)
					return;
				window.clearTimeout(this.deadline);
				this.opened = true;
				this.port.status("listening");
				this.heartbeat = window.setInterval(() => void this.send("heartbeat"), 7500);
			};
			channel.onopen = connected;
			channel.onclose = () => this.fail("Voice disconnected. Your whiteboard is saved.");
			peer.onconnectionstatechange = () => {
				window.clearTimeout(this.disconnection);
				if (peer.connectionState === "failed" || peer.connectionState === "closed")
					this.fail("Voice disconnected. The whiteboard is still here.");
				else if (peer.connectionState === "disconnected")
					this.disconnection = window.setTimeout(
						() => this.fail("The call lost its connection."),
						5000,
					);
				else connected();
			};
			peer.ontrack = (e) => {
				if (this.closed || e.track.kind !== "audio") return;
				const stream = new MediaStream([e.track]);
				audio.srcObject = stream;
				this.listen(stream);
				void audio
					.play()
					.catch(() => this.fail("Audio playback was blocked. Start the call again."));
				e.track.onended = () => this.fail("The voice stream ended.");
				connected();
			};
			const offer = await peer.createOffer();
			if (this.closed) return;
			await peer.setLocalDescription(offer);
			if (peer.iceGatheringState !== "complete") {
				await new Promise<void>((resolve) => {
					const timer = window.setTimeout(resolve, 1300);
					peer.onicegatheringstatechange = () => {
						if (peer.iceGatheringState === "complete") {
							window.clearTimeout(timer);
							resolve();
						}
					};
				});
			}
			if (this.closed) return;
			const sdp = peer.localDescription?.sdp;
			if (!sdp) throw new Error("missing offer");
			const reply = await this.port.request({ op: "start", ...this.binding(), sdp });
			if (this.closed) return;
			if (!reply.ok) return this.fail(reply.message);
			if (!reply.sdp) throw new Error("missing answer");
			await peer.setRemoteDescription({ type: "answer", sdp: reply.sdp });
		} catch (e) {
			if (this.closed) return;
			this.fail(
				step === "mic"
					? e instanceof DOMException && e.name === "NotFoundError"
						? "No microphone found. Connect one and try again."
						: permissionError
					: "Couldn’t establish a private Codex voice connection. Check your network and try again.",
			);
		}
	}

	mute(value: boolean) {
		this.muted = value;
		for (const track of this.mic?.getAudioTracks() ?? []) track.enabled = !value;
	}

	close() {
		if (this.closed) return;
		this.closed = true;
		window.clearTimeout(this.deadline);
		window.clearTimeout(this.disconnection);
		window.clearInterval(this.volumeTimer);
		window.clearInterval(this.heartbeat);
		if (this.audio) {
			this.audio.pause();
			this.audio.srcObject = null;
		}
		for (const track of this.mic?.getTracks() ?? []) track.stop();
		this.peer?.close();
		if (this.ctx) void this.ctx.close().catch(() => undefined);
		if (this.started) void this.send("stop");
	}
}
