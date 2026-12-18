import { sha256Hex } from "@hudson/protocol/canonical";
import { base64UrlDecode } from "@hudson/protocol/crypto";
import type { Artifact, ArtifactKind, ArtifactRef } from "@hudson/protocol/ssp/review";
import type { SqliteReadSyncTx } from "@hudson/store/sqlite";
import { ownerVisible } from "./frontstage.ts";

const TYPES: Readonly<Record<string, readonly [ArtifactKind, string]>> = {
	html: ["page", "text/html"],
	htm: ["page", "text/html"],
	png: ["image", "image/png"],
	jpg: ["image", "image/jpeg"],
	jpeg: ["image", "image/jpeg"],
	gif: ["image", "image/gif"],
	webp: ["image", "image/webp"],
	svg: ["image", "image/svg+xml"],
	txt: ["text", "text/plain"],
	md: ["text", "text/markdown"],
	csv: ["text", "text/csv"],
	json: ["text", "application/json"],
	css: ["text", "text/css"],
	js: ["text", "text/javascript"],
	ts: ["text", "text/plain"],
	tsx: ["text", "text/plain"],
	sql: ["text", "text/plain"],
	yaml: ["text", "text/plain"],
	yml: ["text", "text/plain"],
	toml: ["text", "text/plain"],
	log: ["text", "text/plain"],
};

interface StoredArtifact {
	readonly digest: string;
	readonly name: string;
	readonly bytes: Uint8Array;
	readonly readyAt: number | null;
}

const typeOf = (name: string): readonly [ArtifactKind, string] =>
	TYPES[name.toLowerCase().split(".").at(-1) ?? ""] ?? ["file", "application/octet-stream"];

const spoken = (name: string) => {
	const words = name
		.replace(/\.[^.]+$/u, "")
		.replace(/[-_]+/gu, " ")
		.trim();
	return words ? words[0]?.toUpperCase() + words.slice(1) : name;
};

const pageTitle = (bytes: Uint8Array) =>
	/<title[^>]*>([^<]{1,120})<\/title>/iu
		.exec(new TextDecoder().decode(bytes.subarray(0, 8_192)))?.[1]
		?.replace(/\s+/gu, " ")
		.trim();

export const artifactRef = (
	source: string,
	{ bytes, digest, name }: Pick<StoredArtifact, "bytes" | "digest" | "name">,
): ArtifactRef => {
	const [kind] = typeOf(name);
	return {
		source: source as ArtifactRef["source"],
		digest,
		name,
		title: (kind === "page" && pageTitle(bytes)) || spoken(name),
		kind,
	};
};

export const describeArtifact = (source: string, artifact: StoredArtifact): Artifact => ({
	...artifactRef(source, artifact),
	mediaType: typeOf(artifact.name)[1],
	bytes: artifact.bytes.byteLength,
	readyAt: artifact.readyAt,
});

// invariant(mission-control-17): a picture drawn or generated while two people think something through is never shown as a build, whatever anybody calls it.
export const studyKind = (tx: SqliteReadSyncTx, digest: string) =>
	tx.get<{ kind: "sketch" | "generated" }>("SELECT kind FROM study_files WHERE digest=?", digest)
		?.kind;

function storedArtifact(tx: SqliteReadSyncTx, digest: string): StoredArtifact | undefined {
	const published = tx.get<{ name: string; bytes: string; at: number | null }>(
		`SELECT a.name,a.bytes,(SELECT max(t.settled_ms) FROM executive_member_terminals t WHERE t.child_run_id=a.run) AS at
		FROM mission_artifacts a JOIN missions m ON m.id=a.mission AND m.generation=a.generation
		WHERE a.digest=? AND ${ownerVisible("m.audience")} ORDER BY a.rowid LIMIT 1`,
		digest,
	);
	if (published)
		return {
			digest,
			name: published.name,
			bytes: new Uint8Array(Buffer.from(published.bytes, "base64")),
			readyAt: published.at,
		};
	const study = tx.get<{ name: string; bytes: Uint8Array; at: number }>(
		"SELECT name,bytes,created_ms AS at FROM study_files WHERE digest=?",
		digest,
	);
	if (study) return { digest, name: study.name, bytes: study.bytes, readyAt: study.at };
	if (!tx.get("SELECT 1 FROM sqlite_schema WHERE name='work_artifact_contents'")) return undefined;
	const evidence = tx.get<{ locator: string; bytes: string; at: number }>(
		`SELECT e.locator,c.bytes,e.created_at AS at FROM work_artifact_contents c JOIN work_evidence e ON e.id=c.evidence WHERE e.digest=? AND ${ownerVisible("e.audience_json")} ORDER BY e.created_at LIMIT 1`,
		digest,
	);
	return evidence
		? {
				digest,
				name: evidence.locator.split("/").at(-1) || "file",
				bytes: base64UrlDecode(evidence.bytes),
				readyAt: evidence.at,
			}
		: undefined;
}

const intact = ({ bytes, digest }: StoredArtifact) => sha256Hex(bytes) === digest;

export function readArtifact(tx: SqliteReadSyncTx, digest: string): StoredArtifact | undefined {
	const stored = storedArtifact(tx, digest);
	return stored && intact(stored) ? stored : undefined;
}

// invariant(mission-control-04): a damaged file keeps its place and its name in every list, so its loss shows, and nothing is read from its bytes.
export function findArtifactRef(
	tx: SqliteReadSyncTx,
	source: string,
	digest: string,
): ArtifactRef | undefined {
	const stored = storedArtifact(tx, digest);
	return (
		stored && artifactRef(source, intact(stored) ? stored : { ...stored, bytes: new Uint8Array() })
	);
}
