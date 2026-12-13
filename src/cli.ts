#!/usr/bin/env node
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { AgentController } from "./controller.js";
import { tryDaemonOneShot } from "./daemon/client.js";
import { runDaemonCommand } from "./daemon/lifecycle.js";
import { daemonEndpoint, resolveDaemonDir } from "./daemon/paths.js";
import { parseArgs, UsageError } from "./options.js";
import { exitCodeForRun, HumanPresenter, JsonPresenter, type RunSummary } from "./presenter.js";
import { runRepl } from "./repl.js";
import { createModelRuntime, openAgent, resolveAgentDir } from "./session.js";
import { readPipedStdin, resolvePrompt } from "./stdin.js";
import { VERSION } from "./version.js";

const HELP = `L3Agent ${VERSION} — a CLI coding agent built on the Pi SDK

Usage:
  l3a [options] [prompt...]  Run one prompt and exit (via the daemon when one is running)
  l3a [options]              Start an interactive session (always in-process)
  l3a daemon start           Start the background daemon
  l3a daemon stop            Stop the background daemon
  l3a daemon status          Show daemon status (exit 1 when not running)
  l3a daemon run             Run the daemon in the foreground

Options:
  -C, --cwd <dir>                Workspace for tools and resource discovery
  -m, --model <provider/id>      Select a model (use --list-models to inspect)
  -t, --thinking <level>         off, minimal, low, medium, high, xhigh, max
      --max-steps <n>            Maximum model turns per prompt (default: 20)
      --read-only                Enable only inspection and safe utility tools
      --extensions               Load Pi extensions (they execute in-process)
      --no-mcp                   Skip MCP servers, tool search and codemode
      --trust                    Trust this project's .pi resources for this run
      --no-trust                 Never load this project's .pi resources
      --tools <list>             Enable only these tools (comma-separated, repeatable)
      --exclude-tools <list>     Disable these tools (comma-separated, repeatable)
  -c, --continue                 Continue the latest L3Agent session for this cwd
      --no-session               Keep conversation history in memory only
      --session-dir <dir>        Override the L3Agent session directory
      --json                     Emit JSONL events for a one-shot prompt
      --local                    Run in-process even when a daemon is running
      --daemon                   Require the daemon; fail when none is running
      --idle-timeout <minutes>   Daemon idle-session retention, 0 disables (default: 30)
      --no-stdin                 Ignore piped stdin
      --no-usage                 Do not print the per-prompt [usage] line
      --list-models              List authenticated chat models and exit
  -h, --help                     Show this help
  -V, --version                  Show the version

Environment:
  L3AGENT_AGENT_DIR              Pi config/auth directory (default: Pi's agent dir)
  L3AGENT_SESSION_DIR            Session directory (default: ~/.l3agent/sessions)
  Provider variables             ANTHROPIC_API_KEY, OPENAI_API_KEY, etc.

Examples:
  l3a "Explain this repository"
  l3a --read-only --model anthropic/claude-sonnet-4-6 "Review src/"
  l3a --continue
  l3a --json --no-session "List the project scripts"
  l3a daemon start
  l3a "Explain this repository"   # served by the daemon, session stays warm
  l3a --local "Explain this repository"  # bypass the daemon
  git diff | l3a "Review this diff"
  cat error.log | l3a --json

Piped stdin is prepended to the prompt; with no prompt it becomes the prompt and
the run is one-shot. Use --no-stdin to ignore it.`;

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
		if (options.daemonCommand) return await runDaemonCommand(options, env);

		const stdin = options.noStdin ? undefined : await readPipedStdin(process.stdin);
		const target = resolvePrompt({ prompt: options.prompt, stdin, json: options.json });

		// One-shot prompts prefer the resident daemon: its cached sessions skip the per-process
		// startup cost. Interactive REPLs stay local because their slash commands are host-side.
		if (target.mode === "oneshot" && !options.local) {
			const result = await tryDaemonOneShot(daemonEndpoint(resolveDaemonDir(env)), options, target.prompt);
			if (result) return result.exitCode;
			if (options.viaDaemon) {
				throw new Error('No L3Agent daemon is running. Start one with "l3a daemon start", or omit --daemon.');
			}
		}

		const agent = await openAgent(options, env);
		const presenter = options.json
			? new JsonPresenter()
			: new HumanPresenter(process.stdout, process.stderr, { showUsage: !options.noUsage });
		const controller = new AgentController(options, env, presenter, agent);
		const { session } = agent;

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
				projectTrusted: agent.projectTrusted,
			};

			if (target.mode === "interactive") {
				process.stderr.write(
					`L3Agent ${VERSION} · ${sessionDetails.model} · thinking: ${sessionDetails.thinking}\n` +
						`Workspace: ${cwd}\nSession: ${session.sessionFile ?? "in-memory"}\n` +
						`Tools: ${sessionDetails.tools.join(", ") || "none"}\nType /help for commands.\n\n`,
				);
				await runRepl(controller);
				return 0;
			}

			if (options.json) process.stdout.write(`${JSON.stringify({ type: "session_start", ...sessionDetails })}\n`);
			let interrupted = false;
			const onSigint = (): void => {
				if (interrupted) return;
				interrupted = true;
				process.stderr.write("\nAborting the active run…\n");
				void controller.session.abort().catch((error: unknown) => {
					process.stderr.write(`Abort failed: ${error instanceof Error ? error.message : String(error)}\n`);
				});
			};
			process.on("SIGINT", onSigint);
			let summary: RunSummary;
			try {
				summary = await controller.run(target.prompt);
			} finally {
				process.off("SIGINT", onSigint);
			}
			return interrupted ? 130 : exitCodeForRun(summary);
		} finally {
			await controller.close();
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		process.stderr.write(`${error instanceof UsageError ? "Usage error" : "Error"}: ${message}\n`);
		if (error instanceof UsageError) process.stderr.write("Run l3a --help for usage.\n");
		return error instanceof UsageError ? 2 : 1;
	}
}

process.exitCode = await main();
