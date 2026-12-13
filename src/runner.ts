import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { type Presenter, type RunSummary, summarizeRun } from "./presenter.js";

/** Counts model turns and identifies the first turn beyond the configured budget. */
export class StepBudget {
	private steps = 0;
	private exceeded = false;

	constructor(readonly maxSteps: number) {}

	reset(): void {
		this.steps = 0;
		this.exceeded = false;
	}

	observe(event: AgentSessionEvent): boolean {
		if (event.type !== "turn_start" || this.exceeded) return false;
		this.steps += 1;
		if (this.steps <= this.maxSteps) return false;
		this.exceeded = true;
		return true;
	}

	get wasExceeded(): boolean {
		return this.exceeded;
	}
}

/** Shared one-shot/REPL prompt execution, including the host-level step budget. */
export class PromptRunner {
	private readonly budget: StepBudget;

	constructor(
		readonly session: AgentSession,
		private readonly presenter: Presenter,
		maxSteps: number,
	) {
		this.budget = new StepBudget(maxSteps);
	}

	async run(prompt: string): Promise<RunSummary> {
		this.budget.reset();
		this.presenter.beginPrompt();
		let abortError: unknown;
		const unsubscribe = this.session.subscribe((event) => {
			if (this.budget.observe(event)) {
				void this.session.abort().catch((error: unknown) => {
					abortError = error;
				});
			}
		});
		try {
			await this.session.prompt(prompt, { source: "interactive" });
		} finally {
			unsubscribe();
		}
		if (abortError) throw abortError;

		let summary = summarizeRun(this.session);
		if (this.budget.wasExceeded) {
			summary = {
				...summary,
				stopReason: "max_steps",
				text: summary.text || "Reached the maximum model-step budget before a final answer.",
				warning: `Reached --max-steps=${this.budget.maxSteps}; the run was stopped before another model turn.`,
			};
			// The abort is the budget mechanism, not a provider failure shown to the user.
			delete summary.errorMessage;
		}
		this.presenter.finish(summary);
		return summary;
	}
}
