import bookingAndTravel from "@hudson/agent/skills/booking-and-travel/SKILL.md" with {
	type: "text",
};
import browserCommands from "@hudson/agent/skills/browser-commands/SKILL.md" with { type: "text" };
import deliverableVerification from "@hudson/agent/skills/deliverable-verification/SKILL.md" with {
	type: "text",
};
import forgetAndPrivacy from "@hudson/agent/skills/forget-and-privacy/SKILL.md" with {
	type: "text",
};
import hudsonGuide from "@hudson/agent/skills/hudson-guide/SKILL.md" with { type: "text" };
import hudsonSpaces from "@hudson/agent/skills/hudson-spaces/SKILL.md" with { type: "text" };
import personalCardsAndBriefings from "@hudson/agent/skills/personal-cards-and-briefings/SKILL.md" with {
	type: "text",
};
import personalGoalsAndTracking from "@hudson/agent/skills/personal-goals-and-tracking/SKILL.md" with {
	type: "text",
};
import selfAwareness from "@hudson/agent/skills/self-awareness/SKILL.md" with { type: "text" };
import shoppingAndCompare from "@hudson/agent/skills/shopping-and-compare/SKILL.md" with {
	type: "text",
};
import skillCreator from "@hudson/agent/skills/skill-creator/SKILL.md" with { type: "text" };
import teamComposition from "@hudson/agent/skills/team-composition/SKILL.md" with { type: "text" };
import wideResearch from "@hudson/agent/skills/wide-research/SKILL.md" with { type: "text" };
import type { BundledSkillName } from "./types.ts";

export const bundledSkillText = {
	"booking-and-travel": bookingAndTravel,
	"browser-commands": browserCommands,
	"deliverable-verification": deliverableVerification,
	"forget-and-privacy": forgetAndPrivacy,
	"hudson-guide": hudsonGuide,
	"hudson-spaces": hudsonSpaces,
	"personal-cards-and-briefings": personalCardsAndBriefings,
	"personal-goals-and-tracking": personalGoalsAndTracking,
	"self-awareness": selfAwareness,
	"shopping-and-compare": shoppingAndCompare,
	"skill-creator": skillCreator,
	"team-composition": teamComposition,
	"wide-research": wideResearch,
} satisfies Record<BundledSkillName, string>;
