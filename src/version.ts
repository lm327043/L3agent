import { readFileSync } from "node:fs";

const UNKNOWN_VERSION = "0.0.0";

/**
 * Reads the version from the package manifest that ships with the build output
 * (`dist/version.js` -> `../package.json`), so the CLI never drifts from npm.
 */
function readVersion(): string {
	try {
		const parsed: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
		if (typeof parsed === "object" && parsed !== null) {
			const { version } = parsed as { version?: unknown };
			if (typeof version === "string" && version.length > 0) return version;
		}
	} catch {
		// Fall through to the placeholder when the manifest is unavailable.
	}
	return UNKNOWN_VERSION;
}

export const VERSION = readVersion();
