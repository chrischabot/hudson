import type * as Html from "@effect/ui/html/Html";
import type { Backstage } from "@hudson/protocol/frontstage";

const DOCUMENT_TITLES: Readonly<Record<string, string>> = {
	goal: "Goals",
	prd: "Plan",
	checklist: "Checklist",
};

export function projectDocumentsSection<Msg>(h: Html.H<Msg>, drawer: Backstage, chief: boolean) {
	const documents = drawer.documents ?? [];
	return h.section.attr("data-slot", "drawer-section").children(
		h.h3.attr("data-slot", "drawer-section-title").children("Plan and goals"),
		documents.length
			? h.div.attr("data-slot", "drawer-card-list").children(
					documents.map((doc) =>
						h.details
							.key(doc.id)
							.attrs({ "data-slot": "drawer-disclosure", "data-document-id": doc.id })
							.children(
								h.summary.children(
									`${DOCUMENT_TITLES[doc.id] ?? doc.id} · updated ${new Date(doc.updatedMs).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`,
								),
								h.div
									.attr("data-slot", "drawer-disclosure-body")
									.children(
										h.p.attr("data-slot", "drawer-document-text").children(doc.text),
										doc.truncated
											? h.p
													.attr("data-slot", "drawer-empty")
													.children("Showing the start of this document.")
											: null,
									),
							),
					),
				)
			: h.p
					.attr("data-slot", "drawer-empty")
					.children(
						chief
							? "Your Chief of staff has not written down a plan or goals yet."
							: "The project manager has not written down a plan or goals yet.",
					),
	);
}
