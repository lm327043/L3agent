import { createInterface } from "node:readline";
import type { AgentController } from "./controller.js";
import { parseReplCommand } from "./repl-commands.js";

const REPL_HELP = `Commands:
  /help                 Show this help
  /model [provider/id]  Show or switch the model
  /thinking [level]     Show or set the thinking level
  /clear                Start a new session in this workspace
  /cost                 Show token usage and cost for this session
  /tools                List active tools
  /session              Show session information
  /exit                 Exit (also: /quit, Ctrl+D)

Ctrl+C aborts the active run; press it while idle to exit.`;

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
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
				case "session": {
					const session = controller.session;
					write(`${session.sessionId} · ${session.sessionFile ?? "in-memory"}`);
					break;
				}
				case "unknown":
					write(`Unknown command: ${command.name}. Type /help for commands.`);
					break;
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
