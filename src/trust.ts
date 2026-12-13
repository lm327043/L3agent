/**
 * Project trust, decided without an SDK runtime import so it stays unit-testable.
 *
 * Pi gates project-local resources (`.pi/settings.json`, `.pi/mcp.json`, `.pi/extensions`,
 * `.pi/skills`, `.agents/skills`) behind trust. L3Agent never resolved it, so every repository was
 * trusted by default. This mirrors Pi's decision order with its public building blocks: explicit
 * override, then "nothing to gate", then the stored decision, then the global `defaultProjectTrust`
 * setting. "ask" cannot be answered without a UI, so it fails closed. Pi also lets extensions
 * answer `project_trust`; `resolveProjectTrusted` is not exported from the package root, so those
 * handlers are not consulted here.
 */

/** The stored-decision surface; `ProjectTrustStore` satisfies it. */
export interface TrustStore {
	get(cwd: string): boolean | null;
}

export type DefaultTrust = "ask" | "always" | "never";

export interface TrustInputs {
	cwd: string;
	store: TrustStore;
	/** Whether the project ships resources that trust gates. */
	hasProjectResources: boolean;
	/** `--trust` / `--no-trust`; undefined keeps the stored or default decision. */
	override?: boolean | undefined;
	/** The global `defaultProjectTrust` setting. */
	defaultTrust?: DefaultTrust | undefined;
}

export interface TrustDecision {
	trusted: boolean;
	/** True when gated project resources exist and were ignored. */
	skippedProjectResources: boolean;
}

export function decideProjectTrust(inputs: TrustInputs): TrustDecision {
	const { cwd, store, hasProjectResources, override, defaultTrust } = inputs;
	if (override !== undefined) {
		return { trusted: override, skippedProjectResources: hasProjectResources && !override };
	}
	if (!hasProjectResources) {
		// Nothing here is gated, so an explicit "do not trust" still applies; otherwise stay trusted.
		return { trusted: store.get(cwd) ?? true, skippedProjectResources: false };
	}
	const stored = store.get(cwd);
	const trusted = stored !== null ? stored : defaultTrust === "always";
	return { trusted, skippedProjectResources: !trusted };
}

/** One stderr line explaining what was ignored and how to allow it. */
export function trustNotice(cwd: string): string {
	return (
		`Project resources in ${cwd} are not trusted: its .pi settings, extensions, skills and mcp.json are ignored. ` +
		"Re-run with --trust to load them for this run, or trust the project in Pi to remember the decision."
	);
}
