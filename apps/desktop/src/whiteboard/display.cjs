exports.installDisplayPicker = ({ session, desktopCapturer, Menu }, resolve) => {
	let picking = false;
	session.defaultSession.setDisplayMediaRequestHandler(async (request, complete) => {
		const { frame, securityOrigin } = request;
		if (
			picking ||
			!frame ||
			!request.userGesture ||
			request.audioRequested ||
			!request.videoRequested
		)
			return complete(null);
		picking = true;
		let selected;
		try {
			const owner = resolve(frame, securityOrigin);
			if (!owner?.window.isFocused()) return;
			const current = () => resolve(frame, securityOrigin)?.call === owner.call;
			const sources = await desktopCapturer.getSources({
				types: ["window", "screen"],
				thumbnailSize: { width: 96, height: 60 },
			});
			if (!sources.length || !current() || !owner.window.isFocused()) return;
			const source = await new Promise((done) => {
				const menu = Menu.buildFromTemplate([
					{ label: "Share with OpenAI until you stop sharing", enabled: false },
					{ label: "Cancel", click: () => done(null) },
					{ type: "separator" },
					...sources.map((item) => ({
						label:
							(item.id.startsWith("screen:") ? "Entire display · " : "Window · ") +
							item.name.replace(/[\r\n]/gu, " ").replaceAll("&", "&&"),
						...(item.thumbnail.isEmpty() ? {} : { icon: item.thumbnail.resize({ height: 32 }) }),
						click: () => done(item),
					})),
				]);
				menu.popup({ window: owner.window, callback: () => setImmediate(() => done(null)) });
			});
			if (source && current()) selected = source;
		} catch {
		} finally {
			picking = false;
			complete(selected ? { video: selected } : null);
		}
	});
};
