import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import { ARTIFACT_PART_BYTES, ARTIFACT_PARTS } from "@hudson/protocol/executive";
import type { SqliteSyncTx } from "@hudson/store/sqlite";

interface Published {
	readonly name: string;
	readonly bytes: string;
	readonly part?: { readonly digest: string; readonly index: number; readonly count: number };
}
interface Owner {
	readonly mission: string;
	readonly generation: number;
	readonly run: string;
}

// invariant(mission-control-13): a large file crosses in numbered parts and becomes an artifact only when every part is here and the whole matches the digest announced with the first one.
export function receiveArtifact(
	tx: SqliteSyncTx,
	{ generation, mission, run }: Owner,
	{ bytes, name, part }: Published,
	invalid: (message: string) => never,
) {
	const chunk = Buffer.from(bytes, "base64");
	if (chunk.length > ARTIFACT_PART_BYTES || chunk.toString("base64") !== bytes)
		invalid("This part of the file is too large or has invalid encoding.");
	let whole: Buffer = chunk;
	if (part) {
		if (part.index >= part.count || part.count > ARTIFACT_PARTS) invalid("Artifact exceeds 1 MiB.");
		tx.run(
			"DELETE FROM mission_artifact_parts WHERE mission=? AND generation<>?",
			mission,
			generation,
		);
		tx.run(
			"INSERT OR REPLACE INTO mission_artifact_parts VALUES(?,?,?,?,?,?)",
			mission,
			generation,
			run,
			part.digest,
			part.index,
			bytes,
		);
		const parts = tx.all<{ bytes: string }>(
			"SELECT bytes FROM mission_artifact_parts WHERE mission=? AND generation=? AND run=? AND digest=? ORDER BY idx",
			mission,
			generation,
			run,
			part.digest,
		);
		if (parts.length < part.count) return { digest: part.digest, name, received: parts.length };
		whole = Buffer.concat(parts.map((row) => Buffer.from(row.bytes, "base64")));
	}
	const digest = hexEncode(sha256(whole));
	if (part && digest !== part.digest) invalid("The file changed while it was being sent.");
	const published = tx.all<{ digest: string }>(
		"SELECT digest FROM mission_artifacts WHERE mission=? AND generation=? AND run=?",
		mission,
		generation,
		run,
	);
	if (published.length >= 4 && !published.some((artifact) => artifact.digest === digest))
		invalid("An assignment may publish four artifacts.");
	tx.run(
		"INSERT OR IGNORE INTO mission_artifacts VALUES(?,?,?,?,?,?)",
		mission,
		generation,
		run,
		digest,
		name,
		whole.toString("base64"),
	);
	if (part)
		tx.run(
			"DELETE FROM mission_artifact_parts WHERE mission=? AND run=? AND digest=?",
			mission,
			run,
			digest,
		);
	return { digest, name, size: whole.length };
}

export function artifactPart(
	artifact: { readonly name: string; readonly bytes: string },
	index: number,
) {
	const whole = Buffer.from(artifact.bytes, "base64");
	const parts = Math.max(1, Math.ceil(whole.length / ARTIFACT_PART_BYTES));
	return {
		name: artifact.name,
		size: whole.length,
		parts,
		bytes: whole
			.subarray(index * ARTIFACT_PART_BYTES, (index + 1) * ARTIFACT_PART_BYTES)
			.toString("base64"),
	};
}
