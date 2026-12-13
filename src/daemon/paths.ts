import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** State directory for the daemon's endpoint, info file and log. */
export function resolveDaemonDir(env: NodeJS.ProcessEnv = process.env): string {
	return resolve(env.L3AGENT_DAEMON_DIR ?? join(homedir(), ".l3agent", "daemon"));
}

/**
 * Local IPC endpoint: a named pipe on Windows, a Unix domain socket elsewhere. The pipe name is
 * derived from the daemon directory so separate configurations never share an endpoint.
 */
export function daemonEndpoint(daemonDir: string): string {
	if (process.platform === "win32") {
		const hash = createHash("sha256").update(daemonDir).digest("hex").slice(0, 16);
		return `\\\\.\\pipe\\l3agent-${hash}`;
	}
	return join(daemonDir, "daemon.sock");
}

export function daemonInfoPath(daemonDir: string): string {
	return join(daemonDir, "daemon.json");
}

export function daemonLogPath(daemonDir: string): string {
	return join(daemonDir, "daemon.log");
}

export interface DaemonInfo {
	pid: number;
	endpoint: string;
	version: string;
	startedAt: string;
}
