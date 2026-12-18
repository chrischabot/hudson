export type Coverage = Readonly<
	Record<string, readonly [tests: readonly string[], missing?: string]>
>;

export const testOf = (reference: string) => {
	const split = reference.indexOf(": ");
	return {
		file: `e2e/${split < 0 ? reference : reference.slice(0, split)}.test.ts`,
		title: split < 0 ? null : reference.slice(split + 2),
	};
};

const PEOPLE = "A person’s own judgment of it.";
const LIVE = "A real provider account.";
const TWO = "Two physical computers.";

const flood = "mission-control/flood: MC16 J01";
const pins = "mission-control/corners-screen: MC33 A43";
const noticed = "mission-control/corners-screen: MC11 J02";
const signedOut = "mission-control/corners-screen: MC23 A55";
const fullDisk = "mission-control/full-disk: MC05 MC11";
const oldPhone = "mission-control/stale: MC04 MC11 J04";
const laterCheck = "mission-control/stale: MC04 J10";
const letter = "mission-control/stale: MC14";
const hard = "channels/hard-messages: MC02 MC13";
const twice = "mission-control/corners-screen: MC15 A26";
const alive = "mission-control/corners-screen: MC18 MC39 A34";
const stubborn = "mission-control/stubborn: MC24 MC28";
const torrent = "mission-control/torrent: MC03 MC16";
const sharedFolder = "mission-control/shared-folder: MC24 J60";
const twoComputers = "mission-control/two-computers: MC28 J49";
const usageAge = "inference/usage-age: MC23 A19";
const batchFirst = "inference/last-batch: MC29 MC46 A61 when the last batch";
const moveFirst = "inference/last-batch: MC29 MC46 A61 when the move";
const longAnswer = "mission-control/stream-screen: MC05 MC09";
const photo = "mission-control/shared-late: MC14 A18";
const six = "mission-control/week: MC09 MC24 J31";
const tried = "mission-control/week: MC25 J32";
const elsewhere = "mission-control/week: MC02 MC41 A56";
const noManager = "mission-control/week: MC12 A48";
const copied = "policy/authority-ends: MC07 MC48";
const queued = "policy/authority-ends: MC28 A22";
const midScript = "policy/authority-ends: MC50 A65";
const forgotten = "mission-control/forgotten: MC07 MC22";
const fullStudio = "mission-control/full-disk: MC29 A33";
const damaged = "mission-control/damaged: MC33 A33";
const hiddenWords = "mission-control/hidden-words: MC24 A13";
const twoForms = "broker/two-forms: MC26 MC44 A59";
const handover = "mission-control/handover: MC07 MC22 A27";
const moderation = "mission-control/moderation: MC13 MC17";
const fooled = "mission-control/fooled: MC16 A13";
const list = "mission-control/inbox: Two projects";
const watch = "mission-control/inbox: A watch that races";
const snooze = "mission-control/inbox: A snooze holds";
const detail = "mission-control/inbox: Detail and guidance";
const recap = "mission-control/inbox: A recap resolves";
const keyboard = "mission-control/inbox-screen: MC03 the morning";
const changed = "mission-control/inbox-screen: MC04 a request that changes";
const unsent = "mission-control/inbox-screen: MC05 an unsent";
const offline = "mission-control/inbox-screen: MC06 nothing is sent";
const beside = "mission-control/inbox-screen: MC03 new work waits";
const source = "mission-control/inbox-screen: MC09 a source";
const dated = "mission-control/inbox-screen: MC07 what changed";
const pointer = "mission-control/inbox-screen: MC04 A45";
const access = "mission-control/access: MC10 J13";
const pace = "mission-control/pace: a hundred open";
const packaged = "mission-control/packaged: the packaged";
const proposal = "mission-control/proposals: MC03 a manager";
const related = "mission-control/proposals: MC15 a choice";
const chief = "mission-control/proposals: J66 the Chief";
const numbers = "mission-control/proposals-screen: MC04 a person";
const bothPlaces = "mission-control/proposals-screen: MC09 one question";
const versions = "mission-control/proposals-screen: MC33 two versions";
const finance = "mission-control/finance: J69";
const comments = "mission-control/review-screen: MC34 one person";
const isolated = "mission-control/review-screen: MC34 a page shown";
const request = "mission-control/changes: MC34 private notes";
const partial = "mission-control/changes: MC34 a change that did not";
const changeCrash = "mission-control/changes: MC34 stopping the host";
const team = "mission-control/agents: MC24 four Gemini";
const twoAccounts = "mission-control/agents: MC23 a name";
const signIn = "mission-control/agents: J27";
const swapped = "mission-control/agents: J59";
const stopped = "mission-control/agents: J30";
const asked = "mission-control/agents: J28";
const coordinator = "mission-control/agents: J38";
const seats = "mission-control/agents: J26";
const four = "mission-control/agents: J25";
const picker = "mission-control/agents-screen: J37";
const chatAgent = "mission-control/agents-screen: J36 an ordinary";
const accounts = "mission-control/agents-screen: J36 accounts";
const effort = "mission-control/models: MC25 talking";
const fast = "mission-control/models: MC25 Fast covers";
const lastFast = "mission-control/models: MC25 two chats";
const noPro = "mission-control/models: MC25 an account without";
const titles = "mission-control/models: MC25 a thread is named";
const visionBrowser = "mission-control/browser-operator: MC26 checking";
const noVision = "mission-control/browser-operator: MC26 without vision";
const ticket = "mission-control/browser-operator: MC26 a browser helper";
const waits = "mission-control/asks: MC27 the pricing";
const never = "mission-control/asks: MC27 work whose";
const circle = "mission-control/asks: MC27 two teams";
const otherHost = "mission-control/asks: MC27 the chief";
const machine = "mission-control/machines: MC29 a decision";
const away = "mission-control/machines: MC29 a computer that goes";
const remoteChat = "mission-control/machines: MC29 a conversation";
const leaves = "mission-control/machines: MC29 a computer that stops";
const laptop = "mission-control/machines: MC29 on the laptop";
const heldStop = "mission-control/machines: MC47";
const placed = "mission-control/machines: MC29 work placed";
const wayBack = "mission-control/way-back: MC39 the way back";
const refusedRoom = "mission-control/way-back: MC39 a project room";
const instruction = "mission-control/instructions: J72 an agreed";
const expires = "mission-control/instructions: J72 an instruction runs";
const agree = "mission-control/instructions-screen: J72";
const plan = "mission-control/document: J71 the owner writes";
const planMoved = "mission-control/document: J68 J71";
const writes = "mission-control/document-screen: J71";
const brief = "mission-control/brief: MC51 J73 with nothing";
const briefAway = "mission-control/brief: MC51 J73 news";
const walk = "mission-control/brief-screen: MC51 J73";
const sitting = "mission-control/sitting: MC51 J74 J75";
const stranger = "mission-control/sitting: MC51 J74 when";
const board = "mission-control/sitting-screen: MC51";
const goal = "mission-control/directing: MC51 J76 the owner";
const goalRefused = "mission-control/directing: MC51 J76 a team";
const goalScreen = "mission-control/directing-screen: MC51";
const live = "mission-control/shared: MC37 J16";
const picks = "mission-control/shared: MC38 the comments";
const doors = "mission-control/shared-safety: MC35 J06";
const reply = "mission-control/shared-safety: MC38 J05";
const covered = "mission-control/shared-safety: J06 a page";
const off = "mission-control/shared-safety: sharing is off";
const together = "mission-control/shared-screen: MC35";
const newcomer = "mission-control/live-screen: J17";
const livePace = "mission-control/live-pace: live writing";
const disagree = "mission-control/disagree: J70";
const disagreeScreen = "mission-control/disagree-screen: J70 J06";
const late = "mission-control/shared-late: J07 A50";
const day = "mission-control/day: MC03";
const moved = "mission-control/review-screen: MC34 A43";
const scripts = "mission-control/inbox-screen: MC21 A08";
const five = "mission-control/long-tail: J20 J52";
const older = "mission-control/long-tail: J64 J12";
const delivery = "mission-control/delivery: J14 MC40";
const kills = "executive/p1/crash-matrix: J17 recovers";
const lostOrder = "executive/p1/effect-recovery: J17 reconciles a committed";
const lostAck = "executive/p5/decision: A lost decision";
const move = "moves/thread-move: a thread moves between";
const moveCut = "moves/thread-move: a move cancelled";
const relocated = "executive/p1/relocation: J24";
const halt = "edge/account-halt: UJ-19";
const reviewers = "executive/p2/independent-review: J29";
const history = "executive/p2/history-window: PM can locate";

export const CASES: Coverage = {
	J01: [[flood, list, pace, day]],
	J02: [[source, unsent, wayBack, packaged, noticed]],
	J03: [[keyboard, pointer, changed]],
	J04: [[machine, offline, bothPlaces, oldPhone]],
	J05: [[changeCrash, kills, lostAck, reply, finance, day]],
	J06: [[doors, covered, disagreeScreen]],
	J07: [[together, picks, late]],
	J08: [[comments, partial, moved, pins]],
	J09: [[newcomer, reply, live]],
	J10: [[partial, reviewers, coordinator, laterCheck]],
	J11: [[isolated, doors]],
	J12: [[snooze, recap, older, away]],
	J13: [[access, keyboard, together], "A screen reader and a touch screen used by a person."],
	J14: [[delivery, finance]],
	J15: [[source, together, letter]],
	J16: [[live, together, livePace]],
	J17: [[newcomer, live, covered]],
	J18: [[detail]],
	J19: [[proposal, chief, instruction], PEOPLE],
	J20: [[keyboard, access, five]],
	J21: [[signIn], "Hudson has one account on a computer, so nobody can switch between two yet."],
	J22: [[effort, titles, "executive/p1/orchestrator-effort"], LIVE],
	J23: [[fast, lastFast, noPro], "One shared count for the same account on two hosts."],
	J24: [[visionBrowser, noVision, ticket], "Signed-in pages and a control covered twice."],
	J25: [[four, team]],
	J26: [[seats, twoAccounts, picker]],
	J27: [[signIn, swapped, "harness/UJ-25-multi-harness: UJ-25"], LIVE],
	J28: [[asked, "executive/p1/question"]],
	J29: [[reviewers]],
	J30: [[stopped, kills]],
	J31: [[team, source, picker, six]],
	J32: [[effort, noPro, tried]],
	J33: [[team, asked, seats]],
	J34: [[asked, "executive/p1/question"], PEOPLE],
	J35: [[coordinator, "executive/p1/home-dispatch"]],
	J36: [[accounts, chatAgent, twoAccounts], LIVE],
	J37: [[picker]],
	J38: [[team]],
	J39: [[leaves, otherHost, placed]],
	J40: [
		[otherHost, history, longAnswer],
		"The middle of an answer of more than 100,000 letters on screen.",
	],
	J41: [[kills, relocated, waits]],
	J42: [[heldStop, "executive/p1/placement-races: A timed-out offline"]],
	J43: [[move, moveCut, "harness/UJ-27-durability: UJ-27"]],
	J44: [[placed, laptop], TWO],
	J45: [[recap, dated]],
	J46: [[briefAway, history, forgotten]],
	J47: [[goal, heldStop, "executive/p1/concurrent: J21"]],
	J48: [[waits, circle, otherHost]],
	J49: [
		["executive/p5/elements-followups: G-26: Outbox", remoteChat, twoComputers],
		"Plan words that were not saved before the project moved.",
	],
	J50: [[proposal, goalRefused], PEOPLE],
	J51: [[flood, watch]],
	J52: [[beside, five]],
	J53: [[accounts], "Two comparable accounts with different remaining use."],
	J54: [[source, remoteChat, wayBack, refusedRoom]],
	J55: [[list, keyboard, day]],
	J56: [[flood], PEOPLE],
	J57: [[flood, bothPlaces]],
	J58: [[covered, newcomer, off, late]],
	J59: [[swapped, twoAccounts]],
	J60: [
		[team, "runner/workspace-sync", sharedFolder],
		"Telling a person’s edits made while the team works from the team’s own.",
	],
	J61: [[placed, "moves/r2-parts: a move to a host"]],
	J62: [[waits, never]],
	J63: [["executive/p4/investigator: J25", history, handover]],
	J64: [[detail, older]],
	J65: [[source, chatAgent]],
	J66: [[proposal, chief, "mission-control/access: MC10 J13"]],
	J67: [[access, numbers, versions]],
	J68: [[numbers, planMoved]],
	J69: [[finance, related]],
	J70: [
		[disagree, disagreeScreen],
		"The manager does not report anybody’s position yet, so there is nothing to correct.",
	],
	J71: [[plan, writes, versions], PEOPLE],
	J72: [[instruction, expires, agree]],
	J73: [[brief, briefAway, walk]],
	J74: [[sitting, stranger, board]],
	J75: [[sitting, board], PEOPLE],
	J76: [[goal, goalRefused, goalScreen]],
	J77: [[walk, goalScreen], PEOPLE],
};

const OPEN = [] as const;
export const FAULTS: Coverage = {
	"MC02-A01": [[flood, hard]],
	"MC17-A01": [[flood]],
	"MC02-A02": [["executive/p5/elements-followups: G-26: Room", hard]],
	"MC13-A02": [[hard]],
	"MC03-A03": [[flood, pace, torrent]],
	"MC16-A03": [[flood, pace, torrent]],
	"MC17-A04": [[flood]],
	"MC21-A04": [[flood]],
	"MC13-A05": [[moderation]],
	"MC17-A05": [[moderation]],
	"MC13-A06": [[moderation]],
	"MC18-A06": [[moderation]],
	"MC02-A07": [["executive/p2/direct: J11 a displayed", letter]],
	"MC20-A07": [["executive/p2/direct: J11 a displayed", letter]],
	"MC02-A08": [[newcomer, scripts]],
	"MC21-A08": [[scripts]],
	"MC14-A09": [[letter]],
	"MC21-A09": [[letter]],
	"MC03-A10": [["channels/interaction-push", noticed]],
	"MC11-A10": [["channels/notices: important", noticed]],
	"MC07-A11": [[flood]],
	"MC16-A11": [[flood]],
	"MC08-A12": [[instruction, detail]],
	"MC03-A12": [[instruction, detail]],
	"MC02-A13": [[flood, fooled]],
	"MC16-A13": [[flood, fooled]],
	"MC24-A13": [["runner/guard-owner-context: the guard", hiddenWords]],
	"MC26-A14": [[ticket, isolated]],
	"MC33-A14": [[isolated]],
	"MC07-A15": [["executive/p5/memory: An open wiki", forgotten]],
	"MC22-A15": [["executive/p2/privacy", forgotten]],
	"MC24-A16": [[reviewers, seats]],
	"MC31-A16": [[reviewers]],
	"MC27-A17": [[otherHost, "executive/p2/privacy: J25 Chief-private"]],
	"MC29-A17": [[otherHost]],
	"MC14-A18": [[photo], "Private details that a picture shows."],
	"MC26-A18": [[ticket, photo], "Private details that a picture shows."],
	"MC23-A19": [[swapped, twoAccounts, usageAge], "How old the last check of an account is."],
	"MC25-A19": [[lastFast], "Two names that pay from the same account on two hosts."],
	"MC01-A20": [OPEN, "Hudson has one account on a computer, so nobody can switch between two yet."],
	"MC23-A20": [[swapped]],
	"MC35-A21": [[doors]],
	"MC36-A21": [[doors, disagreeScreen]],
	"MC28-A22": [["policy/access-path: a force push", queued]],
	"MC32-A22": [["executive/p1/home-dispatch"]],
	"MC15-A23": [[finance, flood]],
	"MC20-A23": [[finance, lostOrder]],
	"MC33-A24": [[changed, planMoved]],
	"MC34-A24": [[request]],
	"MC40-A24": [[picks, delivery]],
	"MC04-A25": [["executive/p0/ssp-session-resume: A daemon SIGKILL"]],
	"MC05-A25": [["executive/p0/ssp-session-resume: A daemon SIGKILL", unsent]],
	"MC07-A25": [["runner/live: a stalled"]],
	"MC06-A26": [[recap, snooze]],
	"MC15-A26": [[recap, twice]],
	"MC07-A27": [[recap, handover]],
	"MC22-A27": [[recap, handover]],
	"MC05-A28": [["executive/p5/decision: Unavailable device", packaged, fullDisk]],
	"MC11-A28": [[packaged, fullDisk]],
	"MC04-A29": [[machine, "executive/p5/parity: J20"]],
	"MC19-A29": [[machine]],
	"MC24-A30": [[stopped, kills]],
	"MC32-A30": [[kills, coordinator]],
	"MC27-A31": [[circle, waits]],
	"MC28-A31": [[circle]],
	"MC29-A32": [[heldStop, moveCut]],
	"MC30-A32": [[moveCut, relocated]],
	"MC29-A33": [["moves/r2-parts: a move to a host", placed, fullStudio]],
	"MC33-A33": [[covered, damaged]],
	"MC18-A34": [[reviewers, alive]],
	"MC39-A34": [[reviewers, alive]],
	"MC02-A35": [[changed, hard]],
	"MC20-A35": [[changed, hard]],
	"MC07-A36": [[watch]],
	"MC11-A36": [[watch]],
	"MC22-A36": [[watch]],
	"MC24-A37": [["runner/workspace-sync", team, stubborn, sharedFolder]],
	"MC28-A37": [["policy/access-path: a stop issued", stubborn]],
	"MC23-A38": [[signIn, accounts]],
	"MC24-A38": [[signIn, twoAccounts]],
	"MC25-A39": [[lastFast, fast]],
	"MC26-A39": [[noVision], "Another account inside the browser."],
	"MC31-A40": [[reviewers]],
	"MC38-A40": [[disagree, picks]],
	"MC35-A41": [[doors, covered]],
	"MC36-A41": [[covered]],
	"MC37-A41": [[newcomer, live, covered]],
	"MC36-A42": [[newcomer]],
	"MC37-A42": [[newcomer, together]],
	"MC33-A43": [[comments, together, pins]],
	"MC34-A43": [[comments, moved]],
	"MC38-A44": [[picks]],
	"MC39-A44": [[request, picks]],
	"MC04-A45": [[pointer, keyboard]],
	"MC10-A45": [[keyboard, access]],
	"MC05-A46": [
		[remoteChat, "executive/p5/paging: J45", longAnswer],
		"Scrolling while an answer is written. A room shows it when it is finished.",
	],
	"MC09-A46": [
		["executive/p5/paging: J45", source, longAnswer],
		"Scrolling while an answer is written. A room shows it when it is finished.",
	],
	"MC03-A47": [[access]],
	"MC10-A47": [[access], "A software keyboard on a real phone."],
	"MC07-A48": [[briefAway, away]],
	"MC12-A48": [["executive/p4/investigator: A missing", noManager]],
	"MC14-A49": [[proposal, letter]],
	"MC19-A49": [[proposal, delivery], "One region that still serves the older version."],
	"MC21-A50": [[off, late]],
	"MC40-A50": [[late, delivery]],
	"MC06-A51": [[snooze]],
	"MC11-A51": [[snooze, oldPhone]],
	"MC08-A52": [[detail]],
	"MC27-A53": [["executive/p5/plan-036-perf: Plan 036 owner-room"]],
	"MC29-A53": [[leaves]],
	"MC03-A54": [[beside, list]],
	"MC16-A54": [[flood, beside]],
	"MC10-A55": [[picker, twoAccounts]],
	"MC23-A55": [[twoAccounts, picker, signedOut]],
	"MC02-A56": [["channels/cards: concurrent", elsewhere]],
	"MC41-A56": [["channels/cards: concurrent", "executive/p3/inline: J10 web", elsewhere]],
	"MC42-A57": [["broker/browser-pay: a currency change", "broker/browser-pay: a runner killed"]],
	"MC50-A57": [["broker/browser-pay: a total that changes"]],
	"MC16-A58": [[flood, "executive/p3/event-sources: EV-1"]],
	"MC43-A58": [["executive/p3/event-sources: EV-1", flood]],
	"MC26-A59": [["broker/mcp-owner-input: an MCP server", twoForms]],
	"MC44-A59": [["broker/mcp-owner-input", twoForms]],
	"MC24-A60": [["broker/broker-journeys: a loaded bundled"]],
	"MC45-A60": [
		["broker/broker-journeys: a loaded bundled", "runner/runner-rp-methods: an owner undoes"],
	],
	"MC29-A61": [
		["inference/governor: a plan usage", batchFirst, moveFirst],
		"The answer and cost of a batch that finishes while its thread moves.",
	],
	"MC46-A61": [
		["inference/governor: a plan usage", batchFirst, moveFirst],
		"The answer and cost of a batch that finishes while its thread moves.",
	],
	"MC32-A62": [[halt]],
	"MC47-A62": [[halt, heldStop]],
	"MC07-A63": [["executive/p5/live-directory: J44", copied]],
	"MC48-A63": [["shell/thread-fork: a fork made", "runner/rewind-fork: rewind", copied]],
	"MC05-A64": [[packaged, "lifecycle/export-import-erase"]],
	"MC49-A64": [["lifecycle/export-import-erase", "lifecycle/supervised-update"]],
	"MC28-A65": [["runner/codemode: a runner killed", "executive/p2/direct: J11 a displayed"]],
	"MC50-A65": [["runner/codemode: a runner killed", midScript]],
	"MC51-A66": [[brief, briefAway, torrent]],
	"MC51-A67": [[stranger, board]],
	"MC51-A68": [[sitting, goalRefused]],
	"MC51-A69": [[goal]],
	"MC51-A70": [[board, goalScreen]],
};
