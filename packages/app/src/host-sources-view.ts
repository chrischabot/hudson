import type * as Html from "@effect/ui/html/Html";
import { Card } from "@hudson/ui";
import {
	action,
	asRec,
	check,
	choose,
	form,
	list,
	type Rec,
	str,
	table,
	text,
	when,
} from "./host-screen-fields.ts";

const SOURCE_PROVIDERS = [
	"github",
	"linear",
	"sentry",
	"stripe",
	"generic_hmac",
	"stdwebhooks",
	"sns",
	"pubsub",
	"eventbridge",
] as const;
export function sourcesView<Msg>(h: Html.H<Msg>, scope: string, d: Rec) {
	const sources = list(asRec(d.sources).sources);
	const setup = asRec(d.setup);
	const checks = asRec(d.checks);
	return h.div.attrs({ "data-slot": "sources-screen", "data-scope": scope }).children(
		Card(h, {
			title: "Sources",
			description: "Webhooks and feeds that alert this room when something happens.",
			children: table(
				h,
				"Event sources",
				["Provider", "State", "Received today", "Last event", "Last error", ""],
				sources.map((src) => {
					const health = asRec(src.health);
					const id = str(src.sourceId);
					return [
						str(src.provider),
						str(src.state),
						str(health.received24h, "0"),
						when(health.lastEventAt),
						str(health.lastError),
						h.div.children(
							action(h, "source-test", `Test ${str(src.provider)}`, id),
							action(
								h,
								"source-state",
								(str(src.state) === "paused" ? "Resume " : "Pause ") + str(src.provider),
								{ sourceId: id, state: str(src.state) === "paused" ? "active" : "paused" },
							),
							action(h, "source-remove", `Remove ${str(src.provider)}`, id, "ghost"),
						),
					];
				}),
				"No sources yet.",
			),
		}),
		checks.delivery
			? h.p
					.attrs({ role: "status", "data-slot": "source-checks" })
					.children(
						"Delivery " +
							str(checks.delivery) +
							" · stored " +
							str(checks.stored) +
							" · card " +
							str(checks.card) +
							(d.checkDetail ? ` · ${str(d.checkDetail)}` : ""),
					)
			: null,
		setup.hookUrl || asRec(setup).steps
			? Card(h, {
					title: "Finish connecting",
					children: [
						setup.hookUrl
							? h.p.children("Webhook URL: ", h.code.children(str(setup.hookUrl)))
							: null,
						setup.secret
							? h.p.children("Signing secret: ", h.code.children(str(setup.secret)))
							: null,
						h.ol.children(
							(Array.isArray(setup.steps) ? setup.steps : []).map((step) =>
								h.li.children(str(step)),
							),
						),
					],
				}).attr("data-slot", "source-setup")
			: null,
		Card(h, {
			title: "Add a source",
			children: form(h, "source-create", "Add source", [
				choose(
					h,
					"Provider",
					"provider",
					SOURCE_PROVIDERS.map((p) => [p, p.replaceAll("_", " ")] as const),
					"github",
				),
				text(h, "Settings as JSON (optional)", "config", "", {
					placeholder: '{"repo": "acme/web"}',
				}),
				text(h, "Signing secret from the provider (optional)", "secret", "", {
					type: "password",
					autocomplete: "new-password",
				}),
				check(h, "Let this source alert this room with what it sends", "consent", false),
			]),
		}),
	);
}
