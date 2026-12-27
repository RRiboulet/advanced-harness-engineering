// Attribution policy for subagent activity summaries.
//
// Worker-specific tool events (edit/write/bash) are evidence about that worker.
// Git working-tree snapshots are shared workspace observations: they cannot
// prove which concurrent run changed a file. Read-only roles therefore never
// receive git-observed edits, and a write-capable worker may only correlate
// git-observed changes when its own event stream recorded a mutating tool.
// Anything else stays unattributed rather than being credited to a reader.

const READ_ONLY_ACTIVITY_ROLES = new Set([
	"explore",
	"research",
	"oracle",
	"reviewer",
	"security-reviewer",
]);

export function isReadOnlyActivityRole(role: string | undefined): boolean {
	return typeof role === "string" && READ_ONLY_ACTIVITY_ROLES.has(role.trim().toLowerCase());
}

export function canAttributeGitObservedChanges(input: {
	role?: string;
	hadMutatingTool: boolean;
}): boolean {
	return !isReadOnlyActivityRole(input.role) && input.hadMutatingTool === true;
}
