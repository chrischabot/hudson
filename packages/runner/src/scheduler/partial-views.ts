import {
	checkUiSpecPrefix,
	EMPTY_UI_SPEC_PREFIX,
	extendUiSpecPrefix,
	type PartialUiView,
	UiSpecStreamParser,
} from "@hudson/shared/ui-spec-stream";

interface OpenView {
	readonly parser: UiSpecStreamParser;
	view: PartialUiView;
	refused: boolean;
}

export function makePartialViews() {
	const open = new Map<string, OpenView>();
	return {
		start: (callId: string, toolName: string) => {
			if (toolName !== "ui_render") return;
			open.set(callId, {
				parser: new UiSpecStreamParser(),
				view: { callId, ...EMPTY_UI_SPEC_PREFIX },
				refused: false,
			});
		},
		push: (callId: string, delta: string): boolean => {
			const call = open.get(callId);
			if (!call || call.refused) return false;
			let grew = false;
			for (const record of call.parser.push(delta)) {
				const prefix = extendUiSpecPrefix(call.view, record);
				if (checkUiSpecPrefix(prefix)?.ok === false) {
					call.refused = true;
					return grew;
				}
				call.view = { callId, ...prefix };
				grew = true;
			}
			return grew;
		},
		current: (): readonly PartialUiView[] =>
			[...open.values()].flatMap(({ view }) =>
				view.root !== "" && Object.keys(view.elements).length > 0 ? [view] : [],
			),
	};
}
