import type { AgentAccount, AgentFavorite } from "@hudson/protocol/ssp/agents";
import type { PickerFilters } from "./choices.ts";

type PickerTarget =
	| {
			readonly kind: "stage";
			readonly scope: string;
			readonly missionId: string;
			readonly stage: "build" | "review";
			readonly revision: number;
	  }
	| { readonly kind: "thread"; readonly threadId: string };

export interface ThreadAgent {
	readonly threadId: string;
	readonly fixed: boolean;
	readonly key: string;
	readonly harness: string;
	readonly name: string;
	readonly effort: string;
}

export interface PickerData {
	readonly target: PickerTarget;
	readonly title: string;
	readonly note: string;
	readonly carriesOver: boolean;
	readonly status: "loading" | "ready" | "failed";
	readonly accounts: readonly AgentAccount[];
	readonly favorites: readonly AgentFavorite[];
	readonly query: string;
	readonly filters: PickerFilters;
	readonly filtersOpen: boolean;
	readonly current: string | null;
	readonly effort: string;
	readonly asking: string | null;
	readonly busy: boolean;
	readonly message: string;
	readonly place: { readonly left: number; readonly top: number; readonly height: number };
}
