import { spawn } from "node:child_process";
import { open, mkdir, readFile, rm, writeFile, chmod } from "node:fs/promises";
import type { CliOptions } from "../options.js";
import { VERSION } from "../version.js";
import { pingDaemon, requestDaemonShutdown } from "./client.js";
import { daemonEndpoint, daemonInfoPath, daemonLogPath, resolveDaemonDir, type DaemonInfo } from "./paths.js";
import { DaemonServer } from "./server.js";

const START_TIMEOUT_MS = 20_000;

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Foreground daemon process; `daemon start` spawns this detached, service managers run it directly. */
async function runDaemon(options: CliOptions, env: NodeJS.ProcessEnv): Promise<number> {
	const dir = resolveDaemonDir(env);
	const endpoint = daemonEndpoint(dir);
	const existing = await pingDaemon(endpoint);
	if (existing) {
		process.stderr.write(`Error: an L3Agent daemon is already running (pid ${existing.pid}).\n`);
		return 1;
	}
	await mkdir(dir, { recursive: true, mode: 0o700 });
	if (process.platform !== "win32") {
		// A leftover socket file from a crashed daemon would make listen() fail with EADDRINUSE.
		await rm(endpoint, { force: true });
	}
	const infoPath = daemonInfoPath(dir);
	let exiting = false;
	const server = new DaemonServer({
		endpoint,
		env,
		idleTimeoutMs: options.idleTimeoutMs,
		onShutdown: () => void finish(0),
	});
	const finish = async (code: number): Promise<void> => {
		if (exiting) return;
		exiting = true;
		await server.shutdown();
		await rm(infoPath, { force: true });
		if (process.platform !== "win32") await rm(endpoint, { force: true });
		process.exit(code);
	};
	try {
		await server.start();
	} catch (error) {
		process.stderr.write(`Error: could not listen on ${endpoint}: ${error instanceof Error ? error.message : String(error)}\n`);
		return 1;
	}
	if (process.platform !== "win32") await chmod(endpoint, 0o600);
	const info: DaemonInfo = { pid: process.pid, endpoint, version: VERSION, startedAt: new Date().toISOString() };
	await writeFile(infoPath, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
	process.stderr.write(`L3Agent ${VERSION} daemon listening on ${endpoint} (pid ${process.pid})\n`);
	process.on("SIGINT", () => void finish(0));
	process.on("SIGTERM", () => void finish(0));
	// Keep the process alive explicitly; the IPC server already holds the event loop, but an
	// unresolved promise documents that this function only returns on failure.
	return new Promise<number>(() => {});
}

async function startDaemon(options: CliOptions, env: NodeJS.ProcessEnv): Promise<number> {
	const dir = resolveDaemonDir(env);
	const endpoint = daemonEndpoint(dir);
	const existing = await pingDaemon(endpoint);
	if (existing) {
		process.stdout.write(`Daemon already running (pid ${existing.pid}, started ${existing.startedAt}).\n`);
		return 0;
	}
	const entry = process.argv[1];
	if (!entry) throw new Error("Cannot locate the CLI entry point to spawn the daemon.");
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const logPath = daemonLogPath(dir);
	const log = await open(logPath, "a");
	try {
		const child = spawn(
			process.execPath,
			[entry, "daemon", "run", "--idle-timeout", String(options.idleTimeoutMs / 60_000)],
			{ detached: true, stdio: ["ignore", log.fd, log.fd], env: process.env, cwd: dir },
		);
		child.unref();
	} finally {
		await log.close();
	}
	const deadline = Date.now() + START_TIMEOUT_MS;
	while (Date.now() < deadline) {
		await sleep(150);
		const pong = await pingDaemon(endpoint);
		if (pong) {
			process.stdout.write(`Daemon started (pid ${pong.pid}).\nEndpoint: ${endpoint}\nLog: ${logPath}\n`);
			return 0;
		}
	}
	process.stderr.write(`Error: the daemon did not become ready within ${START_TIMEOUT_MS / 1000}s. Check ${logPath}\n`);
	return 1;
}

async function stopDaemon(env: NodeJS.ProcessEnv): Promise<number> {
	const dir = resolveDaemonDir(env);
	const endpoint = daemonEndpoint(dir);
	const pong = await pingDaemon(endpoint);
	if (!pong) {
		process.stdout.write("Daemon is not running.\n");
		return 0;
	}
	const acknowledged = await requestDaemonShutdown(endpoint);
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		await sleep(150);
		if (!(await pingDaemon(endpoint))) {
			process.stdout.write(`Daemon stopped (pid ${pong.pid}).\n`);
			return 0;
		}
	}
	// Last resort for a wedged daemon; on Windows this terminates the process.
	try {
		process.kill(pong.pid);
		process.stdout.write(`Daemon killed (pid ${pong.pid}).\n`);
		return 0;
	} catch {
		process.stderr.write(`Error: daemon pid ${pong.pid} did not stop${acknowledged ? "" : " and did not acknowledge shutdown"}.\n`);
		return 1;
	}
}

async function statusDaemon(options: CliOptions, env: NodeJS.ProcessEnv): Promise<number> {
	const endpoint = daemonEndpoint(resolveDaemonDir(env));
	const pong = await pingDaemon(endpoint);
	if (!pong) {
		if (options.json) process.stdout.write(`${JSON.stringify({ running: false })}\n`);
		else process.stdout.write("Daemon is not running.\n");
		return 1;
	}
	if (options.json) {
		process.stdout.write(`${JSON.stringify({ running: true, ...pong })}\n`);
		return 0;
	}
	const uptimeSeconds = Math.max(0, Math.round((Date.now() - Date.parse(pong.startedAt)) / 1000));
	process.stdout.write(
		`Daemon running · pid ${pong.pid} · version ${pong.version} · up ${uptimeSeconds}s · ${pong.sessions} cached session(s)\nEndpoint: ${endpoint}\n`,
	);
	return 0;
}

export async function runDaemonCommand(options: CliOptions, env: NodeJS.ProcessEnv): Promise<number> {
	switch (options.daemonCommand) {
		case "run":
			return runDaemon(options, env);
		case "start":
			return startDaemon(options, env);
		case "stop":
			return stopDaemon(env);
		case "status":
			return statusDaemon(options, env);
		default:
			throw new Error(`Unknown daemon command: ${String(options.daemonCommand)}`);
	}
}

/** Read the daemon info file for diagnostics; undefined when it does not exist or is invalid. */
export async function readDaemonInfo(env: NodeJS.ProcessEnv): Promise<DaemonInfo | undefined> {
	try {
		return JSON.parse(await readFile(daemonInfoPath(resolveDaemonDir(env)), "utf8")) as DaemonInfo;
	} catch {
		return undefined;
	}
}
