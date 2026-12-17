import type { BindingRecord, ChannelAdapterService } from "../algebra.ts";
import { makeDiscordAdapter } from "./discord.ts";
import { makeGitHubAdapter } from "./github.ts";
import type { HttpCarrierAdapterOptions } from "./http.ts";
import { makeIMessageAdapter } from "./imessage.ts";
import { makeSlackAdapter } from "./slack.ts";
import { makeTelegramAdapter } from "./telegram.ts";
import { makeWhatsAppAdapter } from "./whatsapp.ts";

export function makeChannelAdapter(
	binding: BindingRecord,
	options?: HttpCarrierAdapterOptions,
): ChannelAdapterService {
	switch (binding.platform) {
		case "telegram":
			return makeTelegramAdapter(binding, options);
		case "slack":
			return makeSlackAdapter(binding, options);
		case "discord":
			return makeDiscordAdapter(binding, options);
		case "whatsapp":
			return makeWhatsAppAdapter(binding, options);
		case "imessage":
			return makeIMessageAdapter(binding, options);
		case "github":
			return makeGitHubAdapter(binding, options);
	}
}
