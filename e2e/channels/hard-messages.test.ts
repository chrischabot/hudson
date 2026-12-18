import { expect, test } from "bun:test";
import { startResponses } from "../executive/fixtures/responses.ts";
import {
	connectTelegram,
	createChief,
	startChannelHost,
	startTelegramDouble,
	until,
} from "./driver.ts";

const OWNER = 7171;

test("MC02 MC13 MC20 A01 A02 A35 blank messages ask nothing, a file that can’t be opened and a silent voice note say so, and a corrected message arrives once as a correction", async () => {
	await using clean = new AsyncDisposableStack();
	const heard: string[] = [];
	const model = startResponses((request) => {
		heard.push(JSON.stringify(request.input));
		return "Noted";
	});
	clean.defer(() => model.endpoint.stop(true));
	const telegram = startTelegramDouble();
	clean.defer(async () => telegram.stop());
	const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`);
	clean.defer(host.stop);
	await createChief(host);
	await connectTelegram(host, telegram, OWNER);
	const hears = (words: string) =>
		until(() => (heard.some((text) => text.includes(words)) ? true : undefined), 15_000);

	const messages = () =>
		((JSON.parse(heard.at(-1) ?? "[]") as { role?: string; content?: { text?: string }[] }[]) ?? [])
			.filter(({ role }) => role === "user")
			.map(({ content }) => (content?.[0]?.text ?? "").split("\n").slice(1, -1).join("\n"));

	telegram.sendText(OWNER, "  \u200b\n ");
	await until(() => (telegram.caughtUp() ? true : undefined));
	await host.pass(3_000);
	expect(heard).toEqual([]);

	const document = {
		file_id: "gone",
		file_name: "form.pdf",
		mime_type: "application/pdf",
		file_size: 2000,
	};
	telegram.sendText(OWNER, "", { caption: "The signed form", document });
	await hears("The signed form");
	expect(heard[0]).toContain("The signed form");
	telegram.sendText(OWNER, "", {
		caption: "",
		voice: { file_id: "quiet", mime_type: "audio/ogg", file_size: 14 },
	});
	await hears("a voice note");
	telegram.sendText(OWNER, "", { caption: "", photo: [{ file_id: "pic", file_size: 70 }] });
	await hears("a picture");

	const said = telegram.sendText(OWNER, "Move it to Thursday");
	await hears("Move it to Thursday");
	telegram.sendText(OWNER, "Move it to Friday, not Thursday", {}, said);
	telegram.sendText(OWNER, "Move it to Friday, not Thursday", {}, said);
	telegram.sendText(OWNER, " ", {}, said);
	await hears("Move it to Friday");
	telegram.sendText(OWNER, "Thanks");
	await hears("Thanks");
	expect(messages()).toEqual([
		"The signed form\n[They sent a file called “form.pdf”. It can’t be opened here. Ask what is in it.]",
		"[They sent a voice note. It can’t be opened here. Ask what is in it.]",
		"[They sent a picture. It can’t be opened here. Ask what is in it.]",
		"Move it to Thursday",
		"[They corrected an earlier message. It now says:]\nMove it to Friday, not Thursday",
		"Thanks",
	]);
	await until(() =>
		[...telegram.messages.values()].filter(({ text }) => text === "Noted").length === 6
			? true
			: undefined,
	);
}, 150_000);
