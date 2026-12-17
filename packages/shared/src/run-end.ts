// invariant(02-agent-runner §2.1): Hudson's own runs and other agents' runs are journaled under different names, and both end the run for everyone who reads the conversation.
export const isRunEnd = (kind: unknown): boolean => kind === "run_end" || kind === "hudson.run_end";
