import { SetupState } from "@hudson/protocol/frontstage";
import * as Schema from "effect/Schema";

type Call = (
	method: string,
	params?: Record<string, unknown>,
	requestId?: string,
) => Promise<Record<string, unknown>>;

const decodeSeats = Schema.decodeUnknownSync(
	Schema.Struct({
		seats: Schema.Array(
			Schema.Struct({
				thread: Schema.String,
				scope: Schema.String,
				account: Schema.NullOr(Schema.String),
				name: Schema.String,
			}),
		),
	}),
);
const decodeProjectList = Schema.decodeUnknownSync(
	Schema.Struct({
		projects: Schema.Array(
			Schema.Struct({ projectId: Schema.String, name: Schema.String, status: Schema.String }),
		),
	}),
);
const decodeOverview = Schema.decodeUnknownSync(
	Schema.Struct({
		rows: Schema.Array(
			Schema.Struct({ id: Schema.String, accountId: Schema.String, goal: Schema.String }),
		),
	}),
);
const decodeSetupView = Schema.decodeUnknownSync(
	Schema.Struct({
		setup: Schema.NullOr(SetupState),
		directory: Schema.Array(
			Schema.Struct({
				id: Schema.String,
				projectId: Schema.String,
				name: Schema.String,
				state: Schema.String,
			}),
		),
	}),
);
const decodeSetup = Schema.decodeUnknownSync(Schema.Struct({ setup: SetupState }));
const LifecycleRequest = Schema.Struct({
	action: Schema.Literal("lifecycle"),
	id: Schema.String.check(Schema.isStartingWith("proj_")),
	op: Schema.Literals(["pause", "resume", "archive"]),
	requestId: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
});

export function roomProjects(deps: {
	readonly call: Call;
	readonly roomOp: (
		op: string,
		args: Record<string, unknown>,
		requestId?: string,
	) => Promise<Record<string, unknown>>;
	readonly seat: unknown;
	readonly projectId: string | null;
	readonly accountId: string;
	readonly json: (value: unknown, status?: number) => Response;
	readonly open: (scope: string, thread: string, path: string) => Promise<string>;
}) {
	const { call, roomOp, seat, projectId, accountId, json } = deps;
	const seats = async () =>
		decodeSeats(await call("room.directory", { account: accountId })).seats.filter(
			(s) => s.account === accountId,
		);
	const projectSeats = async () =>
		projectId ? [] : (await seats()).filter((s) => s.scope.startsWith("proj_"));
	const statuses = async () =>
		new Map(
			decodeProjectList(await call("project.list")).projects.map((p) => [p.projectId, p] as const),
		);
	const projectGoal = async (scope: string) => {
		const { rows } = decodeOverview(
			await call("project.read", { projectId: scope, view: "overview", limit: 1 }),
		);
		return rows.find((row) => row.id === scope && row.accountId === accountId)?.goal;
	};
	const state = async (id?: string) => {
		const result = (await roomOp("room_setup_state", { roomSeat: seat, id })).result;
		const current = decodeSetupView(result);
		const [known, goal] = await Promise.all([
			statuses(),
			projectId ? projectGoal(projectId).catch(() => undefined) : undefined,
		]);
		if (projectId) {
			const project = known.get(projectId);
			return {
				...current,
				project: {
					id: projectId,
					name: project?.name ?? "",
					status: project?.status ?? "active",
					...(goal ? { goal } : {}),
				},
			};
		}
		const projects = (await projectSeats()).map((s) => ({
			id: s.scope,
			name: s.name,
			state: "active",
			status: known.get(s.scope)?.status ?? "active",
		}));
		const unlisted = current.directory.filter(
			(d) => d.state !== "active" || !projects.some((p) => p.id === d.projectId),
		);
		return { ...current, directory: [...projects, ...unlisted] };
	};
	const lifecycle = async (input: unknown) => {
		const request = Schema.decodeUnknownOption(LifecycleRequest)(input);
		if (request._tag === "None") return json({}, 400);
		const { id, op, requestId } = request.value;
		if (projectId ? id !== projectId : !(await projectSeats()).some((s) => s.scope === id))
			return json({}, 403);
		const outcome = await call(
			"project.op",
			{ projectId: id, op: `project_${op}`, args: {} },
			requestId,
		);
		if (outcome.status !== "applied")
			return json({ error: "Hudson could not change this project. Try again." }, 409);
		return json(await state());
	};
	const setup = async (req: Request) => {
		const input = await req.json();
		if (input.action === "open" && input.id === "chief") {
			const chief = (await seats()).find((s) => s.scope.startsWith("acct_"));
			if (!chief) return json({ error: "This account has no Chief room yet." }, 404);
			return json({ url: await deps.open("chief", chief.thread, "/chief") });
		}
		if (input.action === "open" && typeof input.id === "string" && input.id.startsWith("proj_")) {
			const target = (await projectSeats()).find((s) => s.scope === input.id);
			if (!target) return json({}, 403);
			return json({ url: await deps.open(target.scope, target.thread, `/p/${target.scope}`) });
		}
		if (input.action === "lifecycle") return lifecycle(input);
		if (input.action === "confirm")
			return json(
				(await roomOp("room_setup_confirm", { roomSeat: seat, id: input.id, digest: input.digest }))
					.result,
			);
		if (input.action === "preview") {
			if (typeof input.goal !== "string" || !input.goal.trim())
				return json({ error: "Describe the project first, then preview its setup." }, 400);
			const preview = await roomOp("room_setup_preview", {
				roomSeat: seat,
				goal: input.goal,
				...(input.lectureConsent ? { lectureConsent: input.lectureConsent } : {}),
			});
			return json(decodeSetup(preview.result));
		}
		if (input.action === "state") return json(await state(input.id));
		if (input.action !== "open") return json({}, 400);
		const { setup } = decodeSetup(
			(await roomOp("room_setup_state", { roomSeat: seat, id: input.id })).result,
		);
		const manager =
			setup.state === "active" && setup.card.roles.find((role) => role.role === "manager");
		if (!manager) return json({}, 409);
		const project = setup.card.projectId;
		return json({ url: await deps.open(project, manager.thread, `/p/${project}`) });
	};
	return { setup };
}
