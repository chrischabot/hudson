export {
	compareSnowflakes,
	makeDiscordAdapter,
	parseSnowflake,
	verifyDiscordEd25519,
} from "./adapters/discord.ts";
export { makeChannelAdapter } from "./adapters/factory.ts";
export { githubDisclosureFooter, makeGitHubAdapter } from "./adapters/github.ts";
export {
	CARRIER_REQUEST_TIMEOUT_MS,
	type CarrierFetch,
	type LocalMacMessagesTransport,
} from "./adapters/http.ts";
export {
	assertTransportMatchesRuntime,
	attachDerivedOwnerAllowList,
	bindDerivedOwnerAllowList,
	validateCardButtonsForPlatform,
} from "./adapters/shared.ts";
export { isSlackNativeStreamEligible, makeSlackAdapter } from "./adapters/slack.ts";
export {
	answerTelegramCallbackQuery,
	makeTelegramAdapter,
	pollTelegramUpdates,
	resolveTelegramMediaUrl,
} from "./adapters/telegram.ts";
export { makeWhatsAppAdapter, resolveWhatsAppMediaUrl } from "./adapters/whatsapp.ts";
