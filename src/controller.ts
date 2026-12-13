import type { AgentSession, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { type CliOptions, type ThinkingLevel } from "./options.js";
import type { Presenter, RunSummary } from "./presenter.js";
import { PromptRunner } from "./runner.js";
import { openAgent, type OpenAgentDeps, type PiAgent, resolveModel } from "./session.js";
import { formatCompaction, formatUsageReport, snapshotUsage } from "./usage.js";

/** Pi does not export the bash result from its package root; derive it from the session method. */
type BashResult = Awaited<ReturnType<AgentSession["executeBash"]>>;

export type OpenAgentFn = (
	options: CliOptions,
	env: NodeJS.ProcessEnv,
	deps?: OpenAgentDeps,
) => Promise<PiAgent>;

/**
 * Owns the active agent together with everything bound to its session: the presenter
 * subscription and the prompt runner. Session replacement (`/clear`) goes through here so
 * no caller keeps a stale session reference.
 */
export class AgentController {
	private agent: PiAgent;
	private runner!: PromptRunner;
	private unsubscribe: () => void = () => {};

	constructor(
		private readonly options: CliOptions,
		private readonly env: NodeJS.ProcessEnv,
		private readonly presenter: Presenter,
		agent: PiAgent,
		private readonly open: OpenAgentFn = openAgent,
	) {
		this.agent = agent;
		this.bind();
	}

	private bind(): void {
		this.unsubscribe = this.agent.session.subscribe((event) => this.presenter.handle(event));
		this.runner = new PromptRunner(this.agent.session, this.presenter, this.options.maxSteps);
	}

	get session(): AgentSession {
		return this.agent.session;
	}

	get modelRuntime(): ModelRuntime {
		return this.agent.modelRuntime;
	}

	get modelFallbackMessage(): string | undefined {
		return this.agent.modelFallbackMessage;
	}

	get projectTrusted(): boolean {
		return this.agent.projectTrusted;
	}

	run(prompt: string): Promise<RunSummary> {
		return this.runner.run(prompt);
	}

	/** Switch the model for this session only; global defaults are left untouched. */
	async setModel(reference: string): Promise<string> {
		const model = await resolveModel(this.agent.modelRuntime, reference);
		await this.session.setModel(model);
		// The SDK clamps the thinking level to what the new model supports.
		return `${this.describeModel()} · thinking: ${this.session.thinkingLevel}`;
	}

	async listModels(): Promise<string[]> {
		const models = await this.agent.modelRuntime.getAvailable();
		return models.map((model) => `${model.provider}/${model.id}`);
	}

	describeModel(): string {
		const model = this.session.model;
		return model ? `${model.provider}/${model.id}` : "(none)";
	}

	setThinking(level: ThinkingLevel): string {
		this.session.setThinkingLevel(level);
		return this.session.thinkingLevel;
	}

	availableThinkingLevels(): string[] {
		return this.session.getAvailableThinkingLevels();
	}

	supportsThinking(): boolean {
		return this.session.supportsThinking();
	}

	usageReport(): string {
		return formatUsageReport(snapshotUsage(this.session), this.session.getContextUsage());
	}

	/**
	 * Compact on demand instead of waiting for Pi's automatic threshold. `compact()` aborts the
	 * current operation first, so this is only offered while a run is not in flight.
	 */
	async compact(instructions?: string): Promise<string> {
		if (this.session.isCompacting) throw new Error("A compaction is already in progress.");
		const result = await this.session.compact(instructions);
		return formatCompaction(result.tokensBefore, result.estimatedTokensAfter, this.session.getContextUsage());
	}

	/**
	 * Run a shell command through the session, which records the result in history (unless
	 * `excludeFromContext`) so the model sees it on the next turn.
	 */
	async executeBash(
		command: string,
		options: { excludeFromContext?: boolean; onChunk?: (chunk: string) => void } = {},
	): Promise<BashResult> {
		return this.session.executeBash(command, options.onChunk, {
			...(options.excludeFromContext ? { excludeFromContext: true } : {}),
		});
	}

	/**
	 * Replace the conversation with a fresh session, keeping the current model, thinking level,
	 * and runtime. The new agent is built before the old one is closed, so a failure keeps the
	 * current session usable.
	 */
	async reset(): Promise<void> {
		const model = this.session.model;
		const next = await this.open(
			{
				...this.options,
				continueSession: false,
				...(model ? { model: `${model.provider}/${model.id}` } : {}),
				thinking: this.session.thinkingLevel,
			},
			this.env,
			{ modelRuntime: this.agent.modelRuntime },
		);
		const previous = this.agent;
		const previousUnsubscribe = this.unsubscribe;
		this.agent = next;
		this.bind();
		previousUnsubscribe();
		await previous.close();
	}

	async close(): Promise<void> {
		this.unsubscribe();
		this.unsubscribe = () => {};
		await this.agent.close();
	}
}
