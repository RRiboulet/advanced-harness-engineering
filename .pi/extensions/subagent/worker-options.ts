// Pure input-sanitization helpers shared by the parent runtime and child
// bootstrap. No I/O, no configuration reads, no mutable state.

export { sanitizeCapabilities, sanitizeRole } from "./worker-authorization.ts";

export function sanitizeTools(tools: readonly string[] | undefined): string[] | undefined {
	if (!Array.isArray(tools)) return undefined;
	const cleaned = tools
		.filter((tool): tool is string => typeof tool === "string")
		.map((tool) => tool.trim())
		.filter((tool) => tool.length > 0);
	return cleaned;
}

export function sanitizeSkills(skills: readonly string[] | undefined): string[] | undefined {
	if (!Array.isArray(skills)) return undefined;
	const cleaned = skills
		.filter((skill): skill is string => typeof skill === "string")
		.map((skill) => skill.trim())
		.filter((skill) => skill.length > 0);
	return cleaned.length > 0 ? [...new Set(cleaned)] : undefined;
}
