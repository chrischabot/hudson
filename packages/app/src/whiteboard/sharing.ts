import { privateBoardText as looksPrivate } from "@hudson/platform/whiteboard";
import type { ProjectAndChiefViewData, ThreadViewData } from "../workspace-views/types.ts";
import type { BoardModel } from "./scene.ts";

export function projectBrief(project: ProjectAndChiefViewData, threadId: string) {
	const binding = project.roomBinding;
	if (
		!binding ||
		binding.thread !== threadId ||
		!binding.scope.startsWith("proj_") ||
		project.projectId !== binding.scope
	)
		return "";
	const overview = [project.projectName, project.goal, project.plan?.title, project.plan?.summary]
		.filter((s): s is string => Boolean(s && !looksPrivate(s)))
		.join("\n")
		.slice(0, 1400);
	const reports = project.reports
		.slice(-3)
		.reverse()
		.map((r) => [r.title, r.verificationStatus, r.acceptanceStatus, r.summary].join(" · "))
		.filter((t) => !looksPrivate(t))
		.map((t) => t.slice(0, 1300));
	return [overview, ...reports].filter(Boolean).join("\n\n");
}

export function sharedContext(m: BoardModel, thread: ThreadViewData | undefined) {
	const messages: string[] = [];
	if (m.shareRoom && thread) {
		let remaining = 11000;
		for (let i = thread.rows.length - 1; i >= 0 && messages.length < 12 && remaining > 0; i--) {
			const row = thread.rows[i];
			if (!row || row.dimmed) continue;
			const body =
				row.kind === "user" && row.status === "placed"
					? row.text
					: row.kind === "response" && !row.streaming && row.final
						? row.blocks.flatMap((b) => (b.kind === "text" ? [b.markdown] : [])).join("\n")
						: "";
			if (!body.trim() || looksPrivate(body)) continue;
			const clipped = body.length > remaining ? `…${body.slice(-remaining)}` : body;
			messages.unshift((row.kind === "user" ? "User: " : "Hudson: ") + clipped);
			remaining -= clipped.length;
		}
	}
	const files = m.sharedFiles.map((f) => `File ${f.name}\n${f.text}`);
	return [...(m.shareBrief ? [`Project brief\n${m.brief}`] : []), ...messages, ...files].join(
		"\n\n",
	);
}

export async function addFiles(m: BoardModel, files: File[]) {
	const next = [...m.sharedFiles];
	const fail = (message: string) => {
		m.error = message;
	};
	for (const file of files) {
		if (next.length >= 8) return fail("Choose up to eight files per call.");
		if (
			file.size > 20000 ||
			file.name.length > 180 ||
			file.name.startsWith(".") ||
			/^(?:id_(?:rsa|dsa|ecdsa|ed25519)|auth\.json|credentials|secrets?\.|.*\.(?:p12|pem|pfx|key|env)$)/iu.test(
				file.name,
			)
		)
			return fail(
				"Choose a small text or code file without credentials. Hidden files and keys stay private.",
			);
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
		} catch {
			return fail("Choose readable UTF-8 text or source code.");
		}
		if (!text.trim() || text.includes("\0") || looksPrivate(text))
			return fail(
				"This file is empty, binary or appears to contain credentials. Choose another file.",
			);
		next.push({ name: file.name, text });
		if (next.reduce((n, f) => n + f.text.length + f.name.length, 0) > 20000)
			return fail("Choose shorter files. You can share up to 20,000 characters.");
	}
	if (m.voice !== "off") return;
	m.sharedFiles = next;
	m.error = "";
}
