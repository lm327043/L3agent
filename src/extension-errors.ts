/**
 * Pi does not throw when an extension fails to load: `resourceLoader.getExtensions()` collects
 * `{ path, error }` entries instead. L3Agent prints them so `--extensions` never fails silently.
 */
export interface ExtensionLoadFailure {
	path: string;
	error: string;
}

/** One message per failed extension, ready to write to stderr. */
export function formatExtensionErrors(errors: readonly ExtensionLoadFailure[] | undefined): string[] {
	return (errors ?? []).map(({ path, error }) => `Extension failed to load: ${path}\n  ${error}`);
}

/**
 * Packages Pi's extension loader resolves from disk when it loads an extension. The bundle keeps
 * jiti external and points pi aliases at the installed Pi package, so these must be resolvable
 * from the CLI's own location.
 */
export const EXTENSION_RUNTIME_PACKAGES = [
	"jiti",
	"typebox",
	"typebox/compile",
	"typebox/value",
	"@earendil-works/pi-coding-agent",
] as const;

/** Names of the packages that cannot be resolved; empty when extensions can be loaded. */
export function findMissingExtensionDependencies(
	resolve: (specifier: string) => string = (specifier) => import.meta.resolve(specifier),
): string[] {
	const missing: string[] = [];
	for (const specifier of EXTENSION_RUNTIME_PACKAGES) {
		try {
			resolve(specifier);
		} catch {
			missing.push(specifier);
		}
	}
	return missing;
}
