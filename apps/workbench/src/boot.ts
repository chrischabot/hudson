import type { ThemeMode } from "@hudson/ui";
import * as Effect from "effect/Effect";
import { mountWorkbench, type WorkbenchShellTarget } from "./fixtures.ts";

function parseTheme(search: string): ThemeMode {
	const value = new URLSearchParams(search).get("theme");
	return value === "light" ? "light" : "dark";
}

function parseShell(search: string): WorkbenchShellTarget {
	const value = new URLSearchParams(search).get("shell");
	if (value === "web" || value === "phone") return value;
	return "desktop";
}

async function bootWorkbenchBrowser(): Promise<void> {
	const container = document.getElementById("workbench-root");
	if (container === null) {
		throw new Error("Missing #workbench-root mount container.");
	}
	container.replaceChildren();
	let syncingFromPopstate = false;
	const mounted = await Effect.runPromise(
		mountWorkbench(container, {
			initialPathname: window.location.pathname || "/",
			initialShell: parseShell(window.location.search),
			theme: parseTheme(window.location.search),
			onPathnameChange: (pathname) => {
				if (syncingFromPopstate) return;
				const next = `${pathname}${window.location.search}`;
				if (`${window.location.pathname}${window.location.search}` !== next) {
					window.history.pushState(null, "", next);
				}
			},
		}),
	);
	container.dataset.hydrated = "true";
	window.addEventListener("popstate", () => {
		syncingFromPopstate = true;
		try {
			mounted.navigateHref(window.location.pathname || "/");
		} finally {
			syncingFromPopstate = false;
		}
	});
	window.addEventListener("beforeunload", () => {
		void Effect.runPromise(mounted.dispose());
	});
}

if (typeof document !== "undefined") {
	void bootWorkbenchBrowser();
}
