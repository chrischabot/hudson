import * as Component from "@effect/ui/Component";
import type * as Html from "@effect/ui/html/Html";
import * as Mount from "@effect/ui/Mount";
import type { AttachmentView } from "@hudson/shared/conversation";
import { Badge } from "@hudson/ui";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { loadBody } from "./ui-spec-load.ts";

const RASTER_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

const openImage = (doc: Document, src: string, name: string, opener: HTMLElement) => {
	const dialog = doc.createElement("dialog");
	dialog.setAttribute("data-slot", "attachment-viewer");
	dialog.setAttribute("aria-label", name);
	const image = doc.createElement("img");
	image.src = src;
	image.alt = name;
	const close = doc.createElement("button");
	close.type = "button";
	close.textContent = "Close";
	close.setAttribute("data-slot", "attachment-viewer-close");
	dialog.append(image, close);
	close.addEventListener("click", () => dialog.close());
	dialog.addEventListener("click", (event) => {
		if (event.target === dialog) dialog.close();
	});
	dialog.addEventListener("close", () => {
		dialog.remove();
		if (opener.isConnected) opener.focus();
	});
	doc.body.append(dialog);
	dialog.showModal();
	close.focus();
};

const readDataUrl = (blob: Blob, reader: FileReader) =>
	new Promise<string>((resolve, reject) => {
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(blob);
	});

const AttachmentImageMount = Mount.make(
	"HudsonAttachmentImage",
	{ args: { hash: Schema.String, name: Schema.String } },
	(node: HTMLButtonElement, args) =>
		Effect.gen(function* () {
			const doc = node.ownerDocument;
			let src: string | undefined;
			const onClick = () => {
				if (src !== undefined) openImage(doc, src, args.name, node);
			};
			node.addEventListener("click", onClick);
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => node.removeEventListener("click", onClick)),
			);
			const Reader = doc.defaultView?.FileReader;
			const loaded = yield* Effect.tryPromise(async (signal) => {
				const body = await loadBody("", args.hash, signal);
				if (Reader === undefined || !(body instanceof Blob) || !RASTER_TYPES.has(body.type))
					throw new Error("This attachment is not a viewable image.");
				return readDataUrl(body, new Reader());
			}).pipe(Effect.orElseSucceed(() => undefined));
			if (loaded === undefined) {
				node.dataset.state = "unavailable";
				return Component.noop;
			}
			src = loaded;
			const image = node.querySelector("img");
			if (image !== null) image.src = src;
			node.dataset.state = "ready";
			return Component.noop;
		}),
);

export function renderAttachmentSummary<Msg>(
	h: Html.H<Msg>,
	attachments: readonly AttachmentView[],
) {
	if (attachments.length === 0) return null;
	return h.div.attr("data-slot", "row-attachments").children(
		attachments.map((att) =>
			att.state === "done" && RASTER_TYPES.has(att.mediaType.toLowerCase())
				? h.button
						.key(att.id)
						.attrs({
							type: "button",
							"data-slot": "attachment-thumbnail",
							"aria-label": `Open image ${att.name}`,
							"aria-haspopup": "dialog",
							title: att.name,
						})
						.onMount(AttachmentImageMount({ hash: att.id, name: att.name }))
						.children(h.img.attrs({ alt: "" }), h.span.children(att.name))
				: Badge(h, {
						variant: att.state === "error" ? "destructive" : "outline",
						children: att.name,
					}),
		),
	);
}
