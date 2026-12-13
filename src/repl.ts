import { createInterface } from "node:readline";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { AgentController } from "./controller.js";
import { parseReplCommand } from "./repl-commands.js";
import { resolveSlashCommand, type SlashCapabilities } from "./slash.js";

const REPL_HELP = `Commands:
  /help                 Show this help
  /model [provider/id]  Show or switch the model
  /thinking [level]     Show or set the thinking level
  /clear                Start a new session in this workspace
  /compact [focus]      Compact the conversation now (optional summary focus)
  /cost                 Show token usage and cost for this session
  /tools                List active tools
  /skills               List installed skills and how to invoke them
  /session              Show session information
  /exit                 Exit (also: /quit, Ctrl+D)

!command                Run a shell command and add its output to the context
!!command               Run it without adding the output to the context

Any other /name that matches an installed skill (/skill:name), a prompt template, or an
extension command is forwarded to the agent.

Ctrl+C aborts the active run; press it while idle to exit.`;

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Names the agent can act on: Pi expands `/skill:<name>` and prompt templates, and dispatches extension commands. */
function slashCapabilities(session: AgentSession): SlashCapabilities {
	return {
		skills: session.resourceLoader.getSkills().skills.map((skill) => skill.name),
		templates: session.promptTemplates.map((template) => template.name),
		commands: session.extensionRunner.getRegisteredCommands().map((command) => command.name),
	};
}

export async function runRepl(controller: AgentController): Promise<void> {
	const rl = createInterface({ input: process.stdin, output: process.stderr });
	let running = false;
	let closed = false;
	const write = (text: string): void => {
		process.stderr.write(`${text}\n`);
	};
	// Input can end (EOF) while a command awaits I/O; prompting a closed readline throws.
	const prompt = (): void => {
		const readlineClosed = (rl as unknown as { closed?: boolean }).closed === true;
		if (closed || readlineClosed) return;
		rl.prompt();
	};

	const onSigint = (): void => {
		const session = controller.session;
		if (running || session.isStreaming) {
			process.stderr.write("\nAborting the active run…\n");
			void session.abort().catch((error: unknown) => {
				process.stderr.write(`Abort failed: ${errorText(error)}\n`);
			});
		} else {
			closed = true;
			rl.close();
		}
	};
	rl.on("SIGINT", onSigint);
	prompt();

	try {
		for await (const line of rl) {
			const command = parseReplCommand(line);
			if (command === null) {
				prompt();
				continue;
			}

			switch (command.kind) {
				case "exit":
					closed = true;
					rl.close();
					break;
				case "help":
					write(REPL_HELP);
					break;
				case "model":
					try {
						if (command.reference === undefined) {
							write(`${controller.describeModel()} · thinking: ${controller.session.thinkingLevel}`);
							const models = await controller.listModels();
							write(models.length > 0 ? `Available: ${models.join(", ")}` : "No authenticated chat models found.");
						} else {
							write(`Model set to ${await controller.setModel(command.reference)}`);
						}
					} catch (error) {
						write(`Error: ${errorText(error)}`);
					}
					break;
				case "thinking":
					try {
						if (command.level === undefined) {
							const available = controller.availableThinkingLevels();
							write(
								`thinking: ${controller.session.thinkingLevel}` +
									` · available: ${available.length > 0 ? available.join(", ") : "(none)"}`,
							);
						} else {
							const applied = controller.setThinking(command.level);
							write(
								applied === command.level
									? `Thinking level set to ${applied}`
									: `Thinking level set to ${applied} (${command.level} is not supported by this model)`,
							);
						}
					} catch (error) {
						write(`Error: ${errorText(error)}`);
					}
					break;
				case "clear":
					try {
						await controller.reset();
						const session = controller.session;
						write(`New session: ${session.sessionId} · ${session.sessionFile ?? "in-memory"}`);
					} catch (error) {
						write(`Error: ${errorText(error)}`);
					}
					break;
				case "compact":
					try {
						write(await controller.compact(command.instructions));
					} catch (error) {
						write(`Error: ${errorText(error)}`);
					}
					break;
				case "cost":
					try {
						write(controller.usageReport());
					} catch (error) {
						write(`Error: ${errorText(error)}`);
					}
					break;
				case "tools":
					write(controller.session.getActiveToolNames().join(", ") || "(none)");
					break;
				case "skills": {
					const skills = controller.session.resourceLoader.getSkills().skills;
					write(
						skills.length === 0
							? "No skills installed. Add them under <agent dir>/skills or a trusted project's .pi/skills."
							: skills
									.map((skill) => `/skill:${skill.name}${skill.description ? ` — ${skill.description}` : ""}`)
									.join("\n"),
					);
					break;
				}
				case "bash": {
					running = true;
					// A chunk without a trailing newline would run into the exit summary.
					let lastChunkEndsLine = true;
					try {
						const result = await controller.executeBash(command.command, {
							excludeFromContext: command.excludeFromContext,
							onChunk: (chunk) => {
								lastChunkEndsLine = chunk.endsWith("\n");
								process.stdout.write(chunk);
							},
						});
						if (!lastChunkEndsLine) process.stdout.write("\n");
						const outcome = result.cancelled ? "cancelled" : `exit ${result.exitCode ?? "?"}`;
						const notes = [result.truncated ? "output truncated" : ""];
						if (result.fullOutputPath) notes.push(`full output: ${result.fullOutputPath}`);
						write(`[${outcome}${notes.filter(Boolean).map((note) => ` · ${note}`).join("")}]`);
					} catch (error) {
						write(`Error: ${errorText(error)}`);
					} finally {
						running = false;
					}
					break;
				}
				case "session": {
					const session = controller.session;
					write(`${session.sessionId} · ${session.sessionFile ?? "in-memory"}`);
					break;
				}
				case "unknown": {
					// Pi expands skill commands and prompt templates and dispatches extension commands
					// inside prompt(); only registered names get there, so typos stay local.
					const resolution = resolveSlashCommand(line.trim(), slashCapabilities(controller.session));
					if (resolution.kind === "unknown") {
						write(`Unknown command: ${command.name}. Type /help for commands, /skills for installed skills.`);
						break;
					}
					running = true;
					const offErrors = controller.session.extensionRunner.onError((error) => {
						// Extension commands can fail without a visible UI surface, for example when they
						// need a TUI prompt; report instead of failing silently.
						write(`Extension error (${error.event}): ${error.error}`);
					});
					try {
						await controller.run(line.trim());
					} catch (error) {
						write(`Error: ${errorText(error)}`);
					} finally {
						offErrors();
						running = false;
					}
					break;
				}
				case "error":
					write(command.message);
					break;
				case "prompt":
					// Keep readline active so Ctrl+C still emits SIGINT during a model run.
					running = true;
					try {
						await controller.run(command.text);
					} catch (error) {
						write(`Error: ${errorText(error)}`);
					} finally {
						running = false;
					}
					break;
			}

			prompt();
		}
	} finally {
		rl.off("SIGINT", onSigint);
		rl.close();
	}
}
