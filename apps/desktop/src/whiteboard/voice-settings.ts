import { BoardVoices, type WhiteboardRequest } from "@hudson/platform/whiteboard";
import * as Schema from "effect/Schema";
import type { DesktopNativeContext } from "../native.ts";
import { type CodexPipe, isolatedCodex, privateDirectory } from "./codex-pipe.ts";
import { BoardFault } from "./document.ts";

const decode = Schema.decodeUnknownSync(BoardVoices);

export async function voiceSettings(
	ctx: DesktopNativeContext,
	key: string,
	request: Extract<WhiteboardRequest, { op: "voices" | "saveVoice" }>,
	active: () => boolean,
) {
	const dir = privateDirectory();
	let child: CodexPipe | undefined;
	let failure: BoardFault | undefined;
	const check = () => {
		if (failure) throw failure;
		if (!active()) throw new BoardFault("Reopen voice settings before changing your voice.");
	};
	try {
		const pipe = await isolatedCodex(
			dir.path,
			(p) => {
				child = p;
			},
			(_method, _params, id) => {
				if (id !== undefined) child?.respond(id);
			},
			(e) => {
				failure = e;
			},
			check,
		);
		const read = async () => {
			const result = decode(await pipe.rpc("account/voiceSettings/read", {}));
			check();
			if (!result.voices.some((v) => v.voice === result.selected))
				throw new BoardFault("Codex didn’t return a current account voice.");
			return result;
		};
		const settings = await read();
		if (request.op === "voices" || request.voice === settings.selected) return settings;
		const choice = settings.voices.find((v) => v.voice === request.voice);
		if (!choice || request.current !== settings.selected)
			throw new BoardFault("The available voices changed. Reload voice settings.");
		const consent = await ctx.electron.dialog.showMessageBox?.(ctx.parentWindow(key), {
			type: "question",
			message: `Use ${choice.name} for your account?`,
			detail:
				"This changes the voice for future calls across your ChatGPT account, including Codex.",
			buttons: ["Cancel", "Change account voice"],
			defaultId: 0,
			cancelId: 0,
		});
		check();
		if (consent?.response !== 1) return settings;
		await pipe.authorize();
		if ((await read()).selected !== settings.selected)
			throw new BoardFault("Your voice changed elsewhere. Reload voice settings.");
		await pipe.rpc("account/voiceSettings/write", { voice: choice.voice });
		const updated = await read();
		if (updated.selected !== choice.voice)
			throw new BoardFault("Codex didn’t confirm the voice change. Reload voice settings.");
		return updated;
	} catch (e) {
		if (e instanceof BoardFault) throw e;
		throw new BoardFault("Account voices are unavailable. Check your Codex version and sign-in.");
	} finally {
		child?.close();
		dir.release();
	}
}
