import { sspConversationReplayLimits } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import type { HostIdentityRecord } from "../identity.ts";
import { makeChannelPublisher } from "../session.ts";
import type { ProjectPublication } from "../ssp/context.ts";
import type { HostStoreWorkerService } from "../store.ts";
import type { DaemonLateBindings } from "./types.ts";

export const initProjectChannel = ({
	store,
	identity,
	late,
}: {
	readonly store: HostStoreWorkerService;
	readonly identity: HostIdentityRecord;
	readonly late: DaemonLateBindings;
}) =>
	Effect.gen(function* () {
		const channelPublisher = makeChannelPublisher(identity.sspEpoch);
		const publisher: typeof channelPublisher = {
			...channelPublisher,
			publish: (channel, payload, publishOptions) => {
				if (
					channel === "host:threads" ||
					channel.startsWith("thread:") ||
					channel.startsWith("thread.committed:")
				) {
					late.threadsChanged();
				}
				if (channel.startsWith("home:"))
					channelPublisher.publish(
						"host:threads",
						{ kind: "inbox.changed" },
						{ replaceable: true, equivalenceKey: channel },
					);
				const published = channelPublisher.publish(channel, payload, publishOptions);
				if (channel.startsWith("thread:")) {
					channelPublisher.publish(
						`thread.committed:${channel.slice("thread:".length)}`,
						payload,
						publishOptions,
					);
				}
				return published;
			},
		};
		const publicationSelect =
			"SELECT p.seq,p.event_key,json_extract(k.value_json,'$.project') AS project,json_extract(k.value_json,'$.kind') AS kind FROM project_publications p JOIN kv k ON k.key=p.event_key";
		const projectHistory = yield* store.write((tx) => {
			tx.run(
				"INSERT OR IGNORE INTO kv VALUES('project-channel-epoch',?,1,0)",
				JSON.stringify(identity.sspEpoch),
			);
			const epoch = JSON.parse(
				tx.get<{ value_json: string }>(
					"SELECT value_json FROM kv WHERE key='project-channel-epoch'",
				)?.value_json ?? JSON.stringify(identity.sspEpoch),
			) as string;
			const events = tx
				.all<ProjectPublication>(
					`${publicationSelect} ORDER BY seq DESC LIMIT ?`,
					sspConversationReplayLimits.updates,
				)
				.reverse();
			return { epoch, events };
		});
		const projects = publisher.getOrCreateChannel("host:projects", {
			epoch: projectHistory.epoch,
			initialSeq: (projectHistory.events[0]?.seq ?? 1) - 1,
		});
		const publishProject = (event: ProjectPublication) => {
			if (event.seq <= projects.headSeq) return;
			if (event.seq !== projects.headSeq + 1)
				throw new Error("Missing project publication sequence");
			const project = JSON.parse(event.project);
			projects.publish(
				{ kind: event.kind ?? "project.created", eventId: event.event_key, project },
				{ nowMs: project.updatedAtMs ?? project.createdAtMs },
			);
		};
		for (const event of projectHistory.events) publishProject(event);
		return { publisher, publicationSelect, projects, publishProject };
	});
