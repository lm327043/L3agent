#!/usr/bin/env node
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs, UsageError } from "./options.js";
import { exitCodeForRun, HumanPresenter, JsonPresenter, type RunSummary } from "./presenter.js";
import { runRepl } from "./repl.js";
import { PromptRunner } from "./runner.js";
import { createModelRuntime, openAgent, resolveAgentDir } from "./session.js";

const VERSION = "0.2.0";
const HELP = `L3Agent ${VERSION} — a CLI coding agent built on the Pi SDK

Usage:
  l3agent [options] [prompt...]  Run one prompt and exit
  l3agent [options]              Start an interactive session

Options:
  -C, --cwd <dir>                Workspace for tools and resource discovery
  -m, --model <provider/id>      Select a model (use --list-models to inspect)
  -t, --thinking <level>         off, minimal, low, medium, high, xhigh, max
      --max-steps <n>            Maximum model turns per prompt (default: 20)
      --read-only                Enable only inspection and safe utility tools
      --extensions               Load Pi extensions (they execute in-process)
  -c, --continue                 Continue the latest L3Agent session for this cwd
      --no-session               Keep conversation history in memory only
      --session-dir <dir>        Override the L3Agent session directory
      --json                     Emit JSONL events for a one-shot prompt
      --list-models              List authenticated chat models and exit
  -h, --help                     Show this help
  -V, --version                  Show the version

Environment:
  L3AGENT_AGENT_DIR              Pi config/auth directory (default: Pi's agent dir)
  L3AGENT_SESSION_DIR            Session directory (default: ~/.l3agent/sessions)
  Provider variables             ANTHROPIC_API_KEY, OPENAI_API_KEY, etc.

Examples:
  l3agent "Explain this repository"
  l3agent --read-only --model anthropic/claude-sonnet-4-6 "Review src/"
  l3agent --continue
  l3agent --json --no-session "List the project scripts"`;

async function listModels(json: boolean, env: NodeJS.ProcessEnv): Promise<number> {
	const runtime = await createModelRuntime(resolveAgentDir(env));
	try {
		const models = await runtime.getAvailable();
		if (json) {
			for (const model of models) {
				process.stdout.write(`${JSON.stringify({ type: "model", provider: model.provider, id: model.id })}\n`);
			}
		} else if (models.length === 0) {
			process.stdout.write("No authenticated chat models found.\n");
		} else {
			for (const model of models) process.stdout.write(`${model.provider}/${model.id}\n`);
		}
		return 0;
	} finally {
		await runtime.settleCredentialWrites();
	}
}

export async function main(argv: readonly string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<number> {
	try {
		const options = parseArgs(argv);
		if (options.help) {
			process.stdout.write(`${HELP}\n`);
			return 0;
		}
		if (options.version) {
			process.stdout.write(`${VERSION}\n`);
			return 0;
		}

		const cwd = resolve(options.cwd);
		const cwdStat = await stat(cwd);
		if (!cwdStat.isDirectory()) throw new UsageError(`Workspace is not a directory: ${cwd}`);
		options.cwd = cwd;

		if (options.listModels) return await listModels(options.json, env);

		const agent = await openAgent(options, env);
		const { session } = agent;
		const presenter = options.json ? new JsonPresenter() : new HumanPresenter();
		const unsubscribe = session.subscribe((event) => presenter.handle(event));
		const runner = new PromptRunner(session, presenter, options.maxSteps);

		try {
			if (agent.modelFallbackMessage) process.stderr.write(`${agent.modelFallbackMessage}\n`);
			const model = session.model;
			const sessionDetails = {
				cwd,
				sessionId: session.sessionId,
				sessionFile: session.sessionFile,
				model: model ? `${model.provider}/${model.id}` : "(none)",
				thinking: session.thinkingLevel,
				tools: session.getActiveToolNames(),
			};

			if (options.prompt === undefined) {
				process.stderr.write(
					`L3Agent ${VERSION} · ${sessionDetails.model} · thinking: ${sessionDetails.thinking}\n` +
						`Workspace: ${cwd}\nSession: ${session.sessionFile ?? "in-memory"}\n` +
						`Tools: ${sessionDetails.tools.join(", ") || "none"}\nType /help for commands.\n\n`,
				);
				await runRepl(runner);
				return 0;
			}

			if (options.json) process.stdout.write(`${JSON.stringify({ type: "session_start", ...sessionDetails })}\n`);
			let interrupted = false;
			const onSigint = (): void => {
				if (interrupted) return;
				interrupted = true;
				process.stderr.write("\nAborting the active run…\n");
				void session.abort().catch((error: unknown) => {
					process.stderr.write(`Abort failed: ${error instanceof Error ? error.message : String(error)}\n`);
				});
			};
			process.on("SIGINT", onSigint);
			let summary: RunSummary;
			try {
				summary = await runner.run(options.prompt);
			} finally {
				process.off("SIGINT", onSigint);
			}
			return interrupted ? 130 : exitCodeForRun(summary);
		} finally {
			unsubscribe();
			await agent.close();
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		process.stderr.write(`${error instanceof UsageError ? "Usage error" : "Error"}: ${message}\n`);
		if (error instanceof UsageError) process.stderr.write("Run l3agent --help for usage.\n");
		return error instanceof UsageError ? 2 : 1;
	}
}

process.exitCode = await main();
