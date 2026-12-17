import type * as Html from "@effect/ui/html/Html";
import type { SspResult } from "@hudson/protocol/ssp";
import { Banner, Card } from "@hudson/ui";
import * as Effect from "effect/Effect";
import {
	action,
	asRec,
	choose,
	form,
	type Live,
	type Rec,
	str,
	text,
} from "../host-screen-fields.ts";
import { ACCOUNT_STATES, accountName, HARNESSES } from "./names.ts";

type Account = SspResult<"agents.list">["accounts"][number];

const DEFAULT = "default";
const AT_ONCE = [1, 2, 3, 4, 6, 8, 12, 16] as const;
const EXTERNAL = Object.entries(HARNESSES).filter(([id]) => id !== "native");

// invariant(mission-control-12): Antigravity only shows which account it uses once it starts, so its row never claims to be signed in.
const SETTLED: Readonly<Record<Account["connection"]["harness"], string>> = {
	claude: "Signed in",
	codex: "Signed in",
	antigravity: "Installed",
};

function signInHelp<Msg>(h: Html.H<Msg>, { connection, imported }: Account, key: string) {
	return connection.harness === "claude"
		? [
				h.p.children(
					imported
						? "Sign in to Claude Code with that folder, then check again."
						: ["Run ", h.code.children("claude auth login"), " in Terminal, then check again."],
				),
				action(h, "agents-check", "Check again"),
			]
		: [
				action(
					h,
					"agent-signin",
					"Sign in",
					key,
					connection.state === "sign_in" ? "default" : "outline",
				),
			];
}

function accountRow<Msg>(h: Html.H<Msg>, entry: Account) {
	const { connection } = entry;
	const { harness, label, profileId, state } = connection;
	const own = { harness, profileId };
	const key = JSON.stringify(own);
	const name = accountName(connection);
	const atOnce = entry.atOnce ?? 1;
	return h.details
		.key(`${key}:${state}`)
		.attrs({ "data-slot": "model-role", ...(state === "sign_in" ? { open: "" } : {}) })
		.children(
			h.summary.children(
				h.strong.children(name),
				h.span.children(ACCOUNT_STATES[state] || entry.account || SETTLED[harness]),
			),
			h.div.children(
				...(state === "sign_in" || (state === "ready" && harness === "antigravity")
					? signInHelp(h, entry, key)
					: []),
				h.label.attr("data-slot", "model-choice").children(
					h.span.children("Work at the same time"),
					h.select
						.key(`${key}:${atOnce}`)
						.attrs({
							"aria-label": `How many can work at the same time on ${name}`,
							"data-screen-choice": "agent-at-once",
							"data-screen-value": key,
						})
						.children(
							[...new Set([...AT_ONCE, atOnce])]
								.sort((a, b) => a - b)
								.map((count) =>
									h.option
										.attrs({
											value: String(count),
											...(count === atOnce ? { selected: "" } : {}),
										})
										.children(String(count)),
								),
						),
				),
				h.label.attr("data-slot", "model-choice").children(
					h.span.children("Name"),
					h.input.key(label).class("hudson-input").attrs({
						value: label,
						maxlength: "40",
						"data-slot": "input",
						"data-screen-choice": "agent-rename",
						"data-screen-value": key,
					}),
				),
				profileId === DEFAULT
					? null
					: h.div.children(
							action(h, "agent-remove", "Remove", key, "ghost"),
							h.small.children("Your folder and sign-in stay as they are."),
						),
			),
		);
}

function waiting<Msg>(h: Html.H<Msg>, signIn: Rec) {
	const code = str(signIn.userCode);
	return Banner(h, {
		tone: "info",
		title: `Finish signing in to ${HARNESSES[str(signIn.harness)] ?? "your agent"}`,
		...(code ? { description: `Enter ${code} on the page that opens.` } : {}),
		action: h.div.children(
			h.a
				.attrs({ href: str(signIn.url), target: "_blank", rel: "noopener noreferrer" })
				.children("Open the page"),
			code
				? null
				: form(
						h,
						"agent-code",
						"Finish",
						[text(h, "Code from the page", "code", "", { required: "", autocomplete: "off" })],
						str(signIn.attemptId),
					),
			action(h, "agent-signin-cancel", "Cancel", str(signIn.attemptId)),
		),
	});
}

export function codingAgentsCard<Msg>(h: Html.H<Msg>, data: Live["data"]) {
	const { accounts = [] } = (data.agents ?? {}) as Partial<SspResult<"agents.list">>;
	const shown = accounts.filter(
		({ connection }) => connection.state !== "missing" || connection.profileId !== DEFAULT,
	);
	const signIn = asRec(data.agentSignIn);
	return Card(h, {
		title: "Coding agents",
		children: h.div
			.attr("data-slot", "model-agents")
			.children(
				signIn.attemptId ? waiting(h, signIn) : null,
				shown.length > 0
					? h.div
							.attrs({ "data-slot": "model-roles", role: "group", "aria-label": "Your accounts" })
							.children(shown.map((entry) => accountRow(h, entry)))
					: data.agents === undefined
						? null
						: h.p.children("Install Codex, Claude Code or Antigravity and it shows up here."),
				h.details
					.attr("data-slot", "agent-add")
					.children(
						h.summary.children("Add another account"),
						form(h, "agent-add", "Add", [
							choose(h, "Agent", "harness", EXTERNAL, "claude"),
							text(h, "Name", "label", "", { required: "", placeholder: "Work" }),
							text(h, "Folder", "directory", "", { placeholder: "Leave empty for a new one" }),
						]),
					),
			),
	});
}

export function agentSettings(host: {
	readonly read: (method: string, params: Rec) => Promise<unknown>;
	readonly write: (method: string, params: Rec) => Promise<unknown>;
	readonly done: (text: string) => Promise<void>;
	readonly show: (signIn: Rec | undefined) => void;
	readonly waiting: () => string;
}) {
	const { done, read, write } = host;
	const recheck = async (text: string) => {
		await read("agents.list", { fresh: true });
		return done(text);
	};
	const finish = async (attemptId: string, code?: string) => {
		const result = asRec(
			await write("harness.auth.complete", { attemptId, ...(code ? { code } : {}) }),
		);
		if (result.status === "pending" || host.waiting() !== attemptId) return false;
		if (result.status !== "completed") {
			host.show(undefined);
			throw new Error("That sign-in didn’t finish. Try again.");
		}
		await recheck("Signed in.");
		return true;
	};
	return {
		actions: {
			"agents-check": () => recheck("Checked."),
			"agent-signin": async (value: string) => {
				const account = JSON.parse(value) as { harness: string; profileId: string };
				const started = asRec(
					await write("harness.auth.start", {
						harness: account.harness,
						...(account.profileId === DEFAULT ? {} : { profileId: account.profileId }),
					}),
				);
				const attemptId = str(started.attemptId);
				const url = str(started.authorizeUrl, str(started.verificationUri));
				if (!url) throw new Error("The sign-in page didn’t open. Try again.");
				host.show({
					attemptId,
					url,
					harness: account.harness,
					userCode: str(started.userCode),
				});
				if (started.method !== "device_code") return;
				while (host.waiting() === attemptId && !(await finish(attemptId)))
					await Effect.runPromise(Effect.sleep("1 second"));
			},
			"agent-signin-cancel": async (attemptId: string) => {
				host.show(undefined);
				await write("harness.auth.cancel", { attemptId });
			},
			"agent-at-once": async (value: string) => {
				const { value: count, ...account } = JSON.parse(value) as Record<string, string>;
				await write("agents.save", { ...account, atOnce: Number(count) });
				return done("Saved.");
			},
			"agent-rename": async (value: string) => {
				const { value: label = "", ...account } = JSON.parse(value) as Record<string, string>;
				if (!label.trim()) throw new Error("Give this account a short name.");
				await write("agents.save", { ...account, label: label.trim() });
				return done("Saved.");
			},
			"agent-remove": async (value: string) => {
				await write("agents.remove", JSON.parse(value) as Rec);
				return done("Removed.");
			},
		},
		forms: {
			"agent-code": async (fields: Readonly<Record<string, string>>, attemptId: string) => {
				await finish(attemptId, fields.code?.trim());
			},
			"agent-add": async (fields: Readonly<Record<string, string>>) => {
				await write("agents.save", {
					harness: fields.harness,
					label: fields.label?.trim(),
					...(fields.directory?.trim() ? { directory: fields.directory.trim() } : {}),
				});
				return done("Added.");
			},
		},
	};
}
