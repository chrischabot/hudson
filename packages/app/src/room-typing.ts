const REPORT_EVERY_MS = 10_000;

export const watchRoomTyping = (options: {
	readonly win: Window;
	readonly listen: (type: string, handler: (event: Event) => void) => void;
	readonly report: (typing: boolean) => void;
}) => {
	const { win, listen, report } = options;
	let quietUntil = 0;
	listen("input", (event) => {
		const editor = (event.target as Element | null)?.closest?.("textarea,[contenteditable=true]");
		if (!editor || win.location.pathname === "/new" || win.performance.now() < quietUntil) return;
		quietUntil = win.performance.now() + REPORT_EVERY_MS;
		report(true);
	});
	return {
		sent: () => {
			quietUntil = 0;
			report(false);
		},
	};
};
