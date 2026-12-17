export function renderRoomUnavailable(doc: Document, container: HTMLElement, linkUsed: boolean) {
	const code = (text: string) => {
		const element = doc.createElement("code");
		element.textContent = text;
		return element;
	};
	const main = doc.createElement("main");
	main.dataset.slot = "empty";
	main.dataset.roomUnavailable = linkUsed ? "link-used" : "no-session";
	main.style.minHeight = "100dvh";
	main.style.padding = "24px";
	const title = doc.createElement("h1");
	title.dataset.slot = "empty-title";
	title.textContent = linkUsed
		? "This room link has already been used"
		: "Open your room from the terminal";
	const description = doc.createElement("p");
	description.dataset.slot = "empty-description";
	description.style.maxWidth = "32rem";
	description.append(
		linkUsed
			? "Each room link works once, so nobody else can reuse it. Run "
			: "This browser is not signed in to your Hudson room yet. Run ",
		code("hudson project open"),
		" on the computer running Hudson to open the room in a browser there, or add ",
		code("--no-browser"),
		" to print a fresh link for this device.",
	);
	main.append(title, description);
	container.replaceChildren(main);
	doc.title = "Hudson";
}
