import { createInterface } from "node:readline";
import type { PromptRunner } from "./runner.js";

const REPL_HELP = `Commands:
  /help       Show this help
  /model      Show the selected model and thinking level
  /tools      List active tools
  /session    Show session information
  /exit       Exit (also: /quit, Ctrl+D)

Ctrl+C aborts the active run; press it while idle to exit.`;

export async function runRepl(runner: PromptRunner): Promise<void> {
	const { session } = runner;
	const rl = createInterface({ input: process.stdin, output: process.stderr });
	let running = false;
	let closed = false;

	const onSigint = (): void => {
		if (running || session.isStreaming) {
			process.stderr.write("\nAborting the active run…\n");
			void session.abort().catch((error: unknown) => {
				process.stderr.write(`Abort failed: ${error instanceof Error ? error.message : String(error)}\n`);
			});
		} else {
			closed = true;
			rl.close();
		}
	};
	rl.on("SIGINT", onSigint);
	rl.prompt();

	try {
		for await (const line of rl) {
			const input = line.trim();
			if (input === "/exit" || input === "/quit") {
				closed = true;
				rl.close();
				break;
			}
			if (input === "/help") {
				process.stderr.write(`${REPL_HELP}\n`);
			} else if (input === "/model") {
				const model = session.model;
				process.stderr.write(`${model ? `${model.provider}/${model.id}` : "(none)"} · thinking: ${session.thinkingLevel}\n`);
			} else if (input === "/tools") {
				process.stderr.write(`${session.getActiveToolNames().join(", ") || "(none)"}\n`);
			} else if (input === "/session") {
				process.stderr.write(`${session.sessionId} · ${session.sessionFile ?? "in-memory"}\n`);
			} else if (input.length > 0) {
				// Keep readline active so Ctrl+C still emits SIGINT during a model run.
				running = true;
				try {
					await runner.run(line);
				} catch (error) {
					process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
				} finally {
					running = false;
				}
			}
			if (!closed) rl.prompt();
		}
	} finally {
		rl.off("SIGINT", onSigint);
		rl.close();
	}
}
