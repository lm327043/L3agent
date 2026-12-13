import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	type AgentSession,
	type CreateAgentSessionOptions,
	createAgentSession,
	createCodemodeExtension,
	createMcpExtension,
	createToolSearchExtension,
	DefaultResourceLoader,
	getAgentDir,
	hasTrustRequiringProjectResources,
	type InlineExtension,
	ModelRuntime,
	ProjectTrustStore,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { findMissingExtensionDependencies, formatExtensionErrors } from "./extension-errors.js";
import { type CliOptions, parseModelReference } from "./options.js";
import { createCoreTools } from "./tools.js";
import { decideProjectTrust, trustNotice, type TrustDecision, type TrustStore } from "./trust.js";

const READ_ONLY_TOOLS = ["read", "grep", "find", "ls", "calculate", "get_time"];
const HOST_PROMPT = `## L3Agent host instructions
You are running inside L3Agent, a CLI coding agent built on the Pi SDK.
Be concise, explain important tool actions, and leave the workspace in a working state.`;

/**
 * Pi's built-in extensions, registered inline so they load whether or not `--extensions` is given
 * (that flag only covers extensions from disk). MCP reads `mcp.json` from the agent directory and,
 * when the project is trusted, `<cwd>/.pi/mcp.json`; tool search loads `deferred` servers' tools on
 * demand; codemode serves `codemode`-exposed servers. All three register inactive until needed, so
 * they cost nothing when no server is configured.
 */
function createBuiltinExtensions(): InlineExtension[] {
	return [
		{ name: "mcp", factory: createMcpExtension(), replaceable: true },
		{ name: "tool-search", factory: createToolSearchExtension(), replaceable: true },
		{ name: "codemode", factory: createCodemodeExtension(), replaceable: true },
	];
}

/**
 * Tear the session down the way Pi's own runtime does before process exit: extensions receive
 * `session_shutdown` while their runner is still valid, so they can release what they hold. An MCP
 * server's stdio child keeps Node alive, so `session.dispose()` alone (which only invalidates the
 * runner) would leave the process hanging after a run.
 */
async function shutdownSession(session: AgentSession): Promise<void> {
	try {
		await session.abort();
		const runner = session.extensionRunner;
		if (runner?.hasHandlers("session_shutdown")) {
			await runner.emit({ type: "session_shutdown", reason: "quit" });
		}
	} finally {
		session.dispose();
	}
}

export interface PiAgent {
	session: AgentSession;
	modelRuntime: ModelRuntime;
	modelFallbackMessage?: string;
	/** Whether this run loaded the project's `.pi` resources. */
	projectTrusted: boolean;
	close(): Promise<void>;
}

/** Optional inputs reused across session replacements such as `/clear`. */
export interface OpenAgentDeps {
	modelRuntime?: ModelRuntime;
	/** Stored trust decisions; defaults to Pi's `trust.json` in the agent directory. */
	trustStore?: TrustStore;
}

type ResolvedModel = NonNullable<CreateAgentSessionOptions["model"]>;

/** Extension load failures already written to stderr; a session replacement must not repeat them. */
const reportedExtensionErrors = new Set<string>();

export function resolveAgentDir(env: NodeJS.ProcessEnv = process.env): string {
	return resolve(env.L3AGENT_AGENT_DIR ?? env.L3PI_AGENT_DIR ?? getAgentDir());
}

export function resolveSessionDir(options: Pick<CliOptions, "sessionDir">, env: NodeJS.ProcessEnv = process.env): string {
	return resolve(
		options.sessionDir ?? env.L3AGENT_SESSION_DIR ?? env.L3PI_SESSION_DIR ?? join(homedir(), ".l3agent", "sessions"),
	);
}

export function createModelRuntime(agentDir: string): Promise<ModelRuntime> {
	return ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
	});
}

/** Resolve `provider/model-id` to an authenticated model, or explain what is missing. */
export async function resolveModel(modelRuntime: ModelRuntime, reference: string): Promise<ResolvedModel> {
	const { provider, id } = parseModelReference(reference);
	const model = modelRuntime.getModel(provider, id);
	if (!model) {
		throw new Error(`Unknown model: ${reference}. Run "l3a --list-models" to inspect available models.`);
	}
	const available = await modelRuntime.getAvailable();
	if (!available.some((candidate) => candidate.provider === model.provider && candidate.id === model.id)) {
		throw new Error(
			`Model ${provider}/${id} has no usable credentials. Authenticate it with Pi or its provider environment variable.`,
		);
	}
	return model;
}

function reportExtensionErrors(resourceLoader: DefaultResourceLoader): void {
	for (const message of formatExtensionErrors(resourceLoader.getExtensions().errors)) {
		if (reportedExtensionErrors.has(message)) continue;
		reportedExtensionErrors.add(message);
		process.stderr.write(`${message}\n`);
	}
}

function createSessionManager(options: CliOptions, cwd: string, env: NodeJS.ProcessEnv): SessionManager {
	if (options.noSession) return SessionManager.inMemory(cwd);
	const sessionDir = resolveSessionDir(options, env);
	return options.continueSession
		? SessionManager.continueRecent(cwd, sessionDir)
		: SessionManager.create(cwd, sessionDir);
}

/** Build a fully configured SDK session while keeping all lifecycle ownership explicit. */
export async function openAgent(
	options: CliOptions,
	env: NodeJS.ProcessEnv = process.env,
	deps: OpenAgentDeps = {},
): Promise<PiAgent> {
	const cwd = resolve(options.cwd);
	const agentDir = resolveAgentDir(env);
	// Pi loads extensions with jiti and resolves pi/typebox entries from disk, which a standalone
	// copy of the bundle cannot do. Fail with an actionable message instead of an opaque stack.
	if (options.extensions) {
		const missing = findMissingExtensionDependencies();
		if (missing.length > 0) {
			throw new Error(
				`--extensions needs packages that are not installed next to this CLI: ${missing.join(", ")}. ` +
					"Install l3agent with npm so its dependencies are available, or run without --extensions.",
			);
		}
	}
	const modelRuntime = deps.modelRuntime ?? (await createModelRuntime(agentDir));

	try {
		let model: CreateAgentSessionOptions["model"];
		if (options.model) {
			model = await resolveModel(modelRuntime, options.model);
		}

		const available = await modelRuntime.getAvailable();
		if (!model && available.length === 0) {
			throw new Error("No authenticated chat models found. Run Pi and use /login, or configure a provider API key first.");
		}

		// Bootstrap untrusted: the loader resolves project trust below and reloads settings for it.
		const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: !options.extensions,
			noThemes: true,
			...(options.noMcp ? {} : { extensionFactories: createBuiltinExtensions() }),
			appendSystemPromptOverride: (base) => [...base, HOST_PROMPT],
		});
		const trustStore = deps.trustStore ?? new ProjectTrustStore(agentDir);
		const hasProjectResources = hasTrustRequiringProjectResources(cwd);
		let trust: TrustDecision = { trusted: false, skippedProjectResources: false };
		await resourceLoader.reload({
			resolveProjectTrust: async () => {
				trust = decideProjectTrust({
					cwd,
					store: trustStore,
					hasProjectResources,
					override: options.trust,
					defaultTrust: settingsManager.getDefaultProjectTrust(),
				});
				return trust.trusted;
			},
		});
		if (options.trust === undefined && trust.skippedProjectResources) {
			process.stderr.write(`${trustNotice(cwd)}\n`);
		}

		const createOptions: CreateAgentSessionOptions = {
			cwd,
			agentDir,
			modelRuntime,
			resourceLoader,
			settingsManager,
			sessionManager: createSessionManager(options, cwd, env),
			customTools: createCoreTools(),
		};
		if (model) createOptions.model = model;
		if (options.thinking) createOptions.thinkingLevel = options.thinking;
		if (options.readOnly) createOptions.tools = READ_ONLY_TOOLS;
		else if (options.tools) createOptions.tools = options.tools;
		if (options.excludeTools) createOptions.excludeTools = options.excludeTools;

		const { session, modelFallbackMessage } = await createAgentSession(createOptions);
		try {
			// A custom CLI is not Pi's TUI. Non-TUI extension mode prevents UI assumptions.
			await session.bindExtensions({ mode: options.json ? "json" : "print" });
		} catch (error) {
			// `session_start` already ran, so a partly bound extension may hold an MCP connection.
			try {
				await shutdownSession(session);
			} catch {
				// Report the bind failure, not a shutdown failure.
			}
			throw error;
		}

		// Pi records extension load failures instead of throwing; report them instead of failing silently.
		reportExtensionErrors(resourceLoader);

		let closed = false;
		return {
			session,
			modelRuntime,
			projectTrusted: trust.trusted,
			...(modelFallbackMessage ? { modelFallbackMessage } : {}),
			close: async () => {
				if (closed) return;
				closed = true;
				try {
					await shutdownSession(session);
				} finally {
					await modelRuntime.settleCredentialWrites();
				}
			},
		};
	} catch (error) {
		await modelRuntime.settleCredentialWrites();
		throw error;
	}
}
