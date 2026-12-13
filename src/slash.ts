/**
 * Slash input the REPL does not handle itself.
 *
 * `session.prompt()` already dispatches extension commands and expands `/skill:<name>` text and
 * prompt templates, but it forwards anything it does not recognize to the model as a normal
 * prompt. Resolving names first keeps a typo from becoming a model turn, and tells the user which
 * of the three registries a name came from.
 */

export interface SlashCapabilities {
	/** Skill names, invoked as `/skill:<name>`. */
	skills: readonly string[];
	/** Prompt template names from the agent directory and the project's `.pi` resources. */
	templates: readonly string[];
	/** Extension command names, without the leading slash. */
	commands: readonly string[];
}

export type SlashTargetKind = "skill" | "template" | "command";

export interface SlashTarget {
	kind: SlashTargetKind;
	/** Name as registered: the skill name, template name, or command name. */
	name: string;
}

export type SlashResolution = { kind: "forward"; target: SlashTarget } | { kind: "unknown"; name: string };

const SKILL_PREFIX = "skill:";

function firstWord(text: string): string {
	return text.split(/\s/, 1)[0] ?? "";
}

/**
 * Resolve a `/…` line to the registered target that should receive it.
 *
 * Skills take the `/skill:<name>` form, so `/skill:missing` is reported by its full `skill:missing`
 * name rather than being mistaken for a template called `skill:missing`.
 */
export function resolveSlashCommand(line: string, capabilities: SlashCapabilities): SlashResolution {
	const text = line.trim();
	if (!text.startsWith("/")) return { kind: "unknown", name: text };

	const name = firstWord(text.slice(1));
	if (name.startsWith(SKILL_PREFIX)) {
		const skill = name.slice(SKILL_PREFIX.length);
		return capabilities.skills.includes(skill)
			? { kind: "forward", target: { kind: "skill", name: skill } }
			: { kind: "unknown", name };
	}
	if (capabilities.templates.includes(name)) return { kind: "forward", target: { kind: "template", name } };
	if (capabilities.commands.includes(name)) return { kind: "forward", target: { kind: "command", name } };
	return { kind: "unknown", name };
}
