const { contextBridge, ipcRenderer } = require("electron");
const { LOCAL_WHITEBOARD_ORIGIN } = require("@hudson/platform/whiteboard");
const {
	installDesktopPreloadBridge,
	createTransportFromElectronIpcRenderer,
} = require("./preload.ts");
if (window.location.protocol !== "hudson-artifact:") {
	installDesktopPreloadBridge(contextBridge, {
		os:
			process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux",
		serviceAvailable: process.platform !== "win32",
		whiteboardOnly:
			`${window.location.protocol}//${window.location.host}` === LOCAL_WHITEBOARD_ORIGIN,
		transport: createTransportFromElectronIpcRenderer(ipcRenderer),
	});
}
