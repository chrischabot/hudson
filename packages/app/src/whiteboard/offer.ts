export interface Offer {
	readonly peer: RTCPeerConnection;
	readonly audio: RTCRtpTransceiver;
	readonly video: RTCRtpTransceiver | undefined;
	readonly channel: RTCDataChannel;
	readonly sdp: string;
}

const freshFor = 120_000;

export const canSendVideo = () =>
	typeof RTCRtpSender !== "undefined" &&
	!!RTCRtpSender.getCapabilities("video")?.codecs.some(
		(c) => c.mimeType.toLowerCase() === "video/h264",
	);

export async function negotiate(visuals: boolean): Promise<Offer> {
	const peer = new RTCPeerConnection({ iceServers: [] });
	try {
		const audio = peer.addTransceiver("audio", { direction: "sendrecv" });
		const video = visuals ? peer.addTransceiver("video", { direction: "sendonly" }) : undefined;
		const channel = peer.createDataChannel("oai-events");
		await peer.setLocalDescription(await peer.createOffer());
		if (peer.iceGatheringState !== "complete")
			await new Promise<void>((resolve) => {
				const timer = window.setTimeout(resolve, 1300);
				peer.onicegatheringstatechange = () => {
					if (peer.iceGatheringState !== "complete") return;
					window.clearTimeout(timer);
					resolve();
				};
			});
		peer.onicegatheringstatechange = null;
		const sdp = peer.localDescription?.sdp;
		if (!sdp) throw new Error("missing offer");
		return { peer, audio, video, channel, sdp };
	} catch (e) {
		peer.close();
		throw e;
	}
}

interface Pending {
	readonly visuals: boolean;
	readonly since: number;
	readonly offer: Promise<Offer | undefined>;
}

export class OfferCache {
	private pending: Pending | undefined;

	prepare(visuals: boolean) {
		if (typeof RTCPeerConnection === "undefined") return;
		const current = this.pending;
		if (current?.visuals === visuals && performance.now() - current.since < freshFor) return;
		this.discard();
		this.pending = {
			visuals,
			since: performance.now(),
			offer: negotiate(visuals).catch(() => undefined),
		};
	}

	async take(visuals: boolean) {
		const current = this.pending;
		this.pending = undefined;
		if (!current) return undefined;
		const offer = await current.offer;
		if (current.visuals === visuals && performance.now() - current.since < freshFor) return offer;
		offer?.peer.close();
		return undefined;
	}

	discard() {
		const current = this.pending;
		this.pending = undefined;
		void current?.offer.then((offer) => offer?.peer.close());
	}
}
