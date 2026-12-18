import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { until } from "../../executive/driver/host.ts";

export const virtualAudio = [
	"--use-fake-device-for-media-stream",
	"--disable-audio-output",
	"--mute-audio",
];

export async function joinAudio(page: Page, root: string, waitForAudio = true) {
	const offer = await until(async () =>
		existsSync(join(root, "offer"))
			? readFileSync(join(root, "offer"), "utf8") || undefined
			: undefined,
	);
	const loopback = await page.evaluateHandle(async (sdp) => {
		const peer = new RTCPeerConnection({ iceServers: [] });
		peer.onconnectionstatechange = () => {
			if (["failed", "disconnected"].includes(peer.connectionState)) peer.close();
		};
		peer.ondatachannel = (e) => {
			e.channel.onclose = () => peer.close();
			e.channel.onopen = () => e.channel.send(JSON.stringify({ type: "session.started" }));
		};
		await peer.setRemoteDescription({ type: "offer", sdp });
		const track = peer.getReceivers().find((receiver) => receiver.track.kind === "audio")?.track;
		if (!track) throw new Error("No microphone track in the whiteboard offer");
		peer.addTrack(track, new MediaStream([track]));
		await peer.setLocalDescription(await peer.createAnswer());
		if (peer.iceGatheringState !== "complete")
			await new Promise<void>((resolve) => {
				peer.onicegatheringstatechange = () => {
					if (peer.iceGatheringState === "complete") resolve();
				};
			});
		return peer;
	}, offer);
	const answer = await loopback.evaluate((peer) => peer.localDescription?.sdp);
	if (!answer) throw new Error("No answer from the test peer");
	writeFileSync(join(root, "answer"), answer);
	await page.getByRole("button", { name: "Mute", exact: true }).waitFor();
	if (waitForAudio)
		await until(() =>
			loopback.evaluate(async (peer) => {
				const stats = await peer.getStats();
				let received = false;
				let sent = false;
				stats.forEach((stream) => {
					if (stream.kind !== "audio") return;
					if (stream.type === "inbound-rtp" && stream.packetsReceived > 0) received = true;
					if (stream.type === "outbound-rtp" && stream.packetsSent > 0) sent = true;
				});
				return received && sent ? true : undefined;
			}),
		);
	return loopback;
}
