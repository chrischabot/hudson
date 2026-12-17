import { mountPersonalWhiteboard } from "@hudson/app/whiteboard/entry";
import { LOCAL_WHITEBOARD_ORIGIN } from "@hudson/platform/whiteboard";
import { readWindowDesktopPreloadBridge } from "./preload.ts";

const bridge = readWindowDesktopPreloadBridge(window);
if (window.location.href === `${LOCAL_WHITEBOARD_ORIGIN}/` && bridge) {
	const dispose = mountPersonalWhiteboard(bridge, () =>
		window.location.replace("hudson-desktop://app/pair"),
	);
	window.addEventListener("pagehide", dispose, { once: true });
}
