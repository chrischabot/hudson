import type {
	RtcPeerConnectionFactory,
	RtcPeerConnectionPort,
	RtcPeerDataChannel,
} from "./noise-carrier.ts";

type Handler<Port, Key extends keyof Port> = Exclude<Port[Key], undefined>;

function dataChannel(channel: RTCDataChannel): RtcPeerDataChannel {
	let onopen: Handler<RtcPeerDataChannel, "onopen"> = null;
	let onmessage: Handler<RtcPeerDataChannel, "onmessage"> = null;
	let onclose: Handler<RtcPeerDataChannel, "onclose"> = null;
	let onerror: Handler<RtcPeerDataChannel, "onerror"> = null;
	return {
		get readyState() {
			return channel.readyState;
		},
		get binaryType() {
			return channel.binaryType;
		},
		set binaryType(value) {
			if (value === "arraybuffer" || value === "blob") channel.binaryType = value;
		},
		get onopen() {
			return onopen;
		},
		set onopen(handler) {
			onopen = handler;
			channel.onopen = handler ? () => handler() : null;
		},
		get onmessage() {
			return onmessage;
		},
		set onmessage(handler) {
			onmessage = handler;
			channel.onmessage = handler ? (event) => handler({ data: event.data }) : null;
		},
		get onclose() {
			return onclose;
		},
		set onclose(handler) {
			onclose = handler;
			channel.onclose = handler ? () => handler() : null;
		},
		get onerror() {
			return onerror;
		},
		set onerror(handler) {
			onerror = handler;
			channel.onerror = handler ? () => handler() : null;
		},
		send: (data) => channel.send(data),
		close: () => channel.close(),
	};
}

export const browserPeerConnection: RtcPeerConnectionFactory = (config) => {
	const peer = new RTCPeerConnection({
		iceServers: config.iceServers.map((server) => ({
			...server,
			urls: typeof server.urls === "string" ? server.urls : [...server.urls],
		})),
		bundlePolicy: config.bundlePolicy,
	});
	let onicecandidate: Handler<RtcPeerConnectionPort, "onicecandidate"> = null;
	let onconnectionstatechange: Handler<RtcPeerConnectionPort, "onconnectionstatechange"> = null;
	return {
		get localDescription() {
			return peer.localDescription;
		},
		get connectionState() {
			return peer.connectionState;
		},
		get onicecandidate() {
			return onicecandidate;
		},
		set onicecandidate(handler) {
			onicecandidate = handler;
			peer.onicecandidate = handler ? (event) => handler({ candidate: event.candidate }) : null;
		},
		get onconnectionstatechange() {
			return onconnectionstatechange;
		},
		set onconnectionstatechange(handler) {
			onconnectionstatechange = handler;
			peer.onconnectionstatechange = handler ? () => handler() : null;
		},
		createDataChannel: (label, init) =>
			dataChannel(
				peer.createDataChannel(label, init?.ordered !== undefined ? { ordered: init.ordered } : {}),
			),
		createOffer: () => peer.createOffer(),
		setLocalDescription: (description) =>
			peer.setLocalDescription(
				description.type === "offer" && description.sdp !== undefined
					? { type: "offer", sdp: description.sdp }
					: {},
			),
		setRemoteDescription: (description) => peer.setRemoteDescription(description),
		close: () => peer.close(),
	};
};
