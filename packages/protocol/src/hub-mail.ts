export const hubMailMethods = [
	"thread.submit",
	"interaction.answer",
	"thread.interrupt",
	"thread.withdraw",
	"thread.visit",
	"thread.archive",
	"inference.profile.tombstone",
	"host.config.apply",
	"control.halt",
	"message.deliver",
	"policy.settings.put",
	"sandbox.provider.replica",
] as const;
