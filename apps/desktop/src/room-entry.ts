import { attachWhiteboard } from "@hudson/app/whiteboard/entry";
import * as Effect from "effect/Effect";
import { readWindowDesktopPreloadBridge } from "./preload.ts";
import { type DesktopRendererHandle, mountDesktopRenderer } from "./renderer.ts";

const root = document.getElementById("root");
if (root && document.documentElement.dataset.surface === "desktop") {
	let handle: DesktopRendererHandle | undefined;
	let disposeBoard: (() => void) | undefined;
	let disposed = false;
	const dispose = () => {
		if (disposed) return;
		disposed = true;
		disposeBoard?.();
		if (handle !== undefined) {
			const target = handle;
			handle = undefined;
			void Effect.runPromise(target.dispose()).catch(() => {});
		}
	};
	window.addEventListener("pagehide", dispose, { once: true });
	void Effect.runPromise(mountDesktopRenderer(root))
		.then((mounted) => {
			if (disposed) {
				void Effect.runPromise(mounted.dispose()).catch(() => {});
				return;
			}
			handle = mounted;
			disposeBoard = attachWhiteboard(mounted.mounted, readWindowDesktopPreloadBridge(window));
		})
		.catch(() => {});
}
