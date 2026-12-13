// Bundles src/cli.ts together with the Pi SDK into a single self-contained ESM file.
//
// The published CLI must not require a 170 MB+ node_modules install, so esbuild inlines
// @earendil-works/pi-coding-agent (and its transitive dependencies) into dist/cli.js.
// Type declarations, the library entry (dist/index.js) and the test build still come from tsc;
// this script only replaces the tsc output for the CLI entry point.
//
// Usage: node scripts/build.mjs [--no-minify] [--sourcemap]
import { build } from "esbuild";
import { chmod, copyFile, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const outfile = join(root, "dist", "cli.js");
const argv = process.argv.slice(2);
// Minified by default: the bundle is a release artifact, not something people read.
// The source maps of the tsc output stay available for the library entry.
const minify = !argv.includes("--no-minify");
const sourcemap = argv.includes("--sourcemap");

/**
 * src/version.ts reads ../package.json at runtime, which is not next to a standalone copy of
 * the bundle. Inline the manifest version instead so `l3a --version` works anywhere.
 */
const inlineVersion = {
	name: "inline-version",
	setup(pluginBuild) {
		pluginBuild.onLoad({ filter: /[\\/]src[\\/]version\.ts$/ }, async () => {
			const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
			return { contents: `export const VERSION = ${JSON.stringify(version)};`, loader: "ts" };
		});
	},
};

/**
 * Pi's extension loader builds jiti aliases from its own file location
 * (`<pi>/dist/core/extensions/loader.js`): `<dir>/../../index.js` for the SDK entry and
 * `<dir>/pi-ai-extension-view.js` for the pi-ai compat view. Bundled into dist/cli.js those
 * paths do not exist, so `--extensions` fails with "Cannot find module .../index.js".
 * Resolve the same files through the installed Pi package instead, and disable the monorepo
 * workspace probe so the remaining entries use import.meta.resolve from the bundle.
 */
const fixExtensionAliases = {
	name: "fix-extension-aliases",
	setup(pluginBuild) {
		pluginBuild.onLoad({ filter: /pi-coding-agent[\\/]dist[\\/]core[\\/]extensions[\\/]loader\.js$/ }, async (args) => {
			const replacements = [
				[
					'const packageIndex = path.resolve(__dirname, "../..", "index.js");',
					// require.resolve() cannot be used: pi's package exports have no "require" condition.
					'const packageIndex = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));',
				],
				[
					'const packagesRoot = path.resolve(__dirname, "../../../../");',
					'const packagesRoot = path.resolve(__dirname, "__l3agent_no_workspace__");',
				],
				[
					'const piAiCompatEntry = path.resolve(__dirname, "pi-ai-extension-view.js");',
					'const piAiCompatEntry = path.join(path.dirname(packageIndex), "core", "extensions", "pi-ai-extension-view.js");',
				],
			];
			let contents = await readFile(args.path, "utf8");
			const missing = [];
			for (const [from, to] of replacements) {
				if (!contents.includes(from)) {
					missing.push(from);
					continue;
				}
				contents = contents.replace(from, to);
			}
			if (missing.length > 0) {
				console.warn(
					`warning: could not patch pi extension aliases (pi upgraded?); --extensions may fail:\n  ${missing.join("\n  ")}`,
				);
			}
			return { contents, loader: "js" };
		});
	},
};

/**
 * Pi imports jiti lazily (`import("./jiti-loader.js")`) so extensions cost nothing until they are
 * loaded. esbuild hoists the external `import ... from "jiti"` of that tiny re-export module to the
 * top of the bundle, which would make every standalone `l3a --version` fail with
 * ERR_MODULE_NOT_FOUND. Load jiti through createRequire instead: still lazy, and only when an
 * extension is actually loaded.
 */
const lazyJitiLoader = {
	name: "lazy-jiti-loader",
	setup(pluginBuild) {
		pluginBuild.onLoad({ filter: /pi-coding-agent[\\/]dist[\\/]core[\\/]extensions[\\/]jiti(-static)?-loader\.js$/ }, (args) => {
			if (args.path.includes("jiti-static-loader")) {
				// Only used for Bun/SEA/PI_BUNDLED_NODE embedded-module mode, which this build never enables.
				return {
					contents:
						'export function createJiti() {\n\tthrow new Error("jiti/static is unavailable in the L3Agent bundle (Pi embedded-module mode is not supported).");\n}\n',
					loader: "js",
				};
			}
			return {
				contents: [
					'import { createRequire as __l3CreateRequire } from "node:module";',
					"const __l3Require = __l3CreateRequire(import.meta.url);",
					'export const createJiti = __l3Require("jiti").createJiti;',
					"",
				].join("\n"),
				loader: "js",
			};
		});
	},
};

const result = await build({
	absWorkingDir: root,
	entryPoints: ["src/cli.ts"],
	outfile: "dist/cli.js",
	bundle: true,
	platform: "node",
	format: "esm",
	// Bundled CommonJS dependencies expect require(), __filename and __dirname. esbuild's ESM
	// output has none of them, so provide values that resolve relative to the bundle itself.
	banner: {
		js: [
			'import { createRequire as __l3CreateRequire } from "node:module";',
			'import { fileURLToPath as __l3FileURLToPath } from "node:url";',
			'import { dirname as __l3Dirname } from "node:path";',
			'const require = __l3CreateRequire(import.meta.url);',
			'const __filename = __l3FileURLToPath(import.meta.url);',
			'const __dirname = __l3Dirname(__filename);',
		].join("\n"),
	},
	// Matches "engines": { "node": ">=22.19.0" } in package.json.
	target: "node22.19",
	sourcemap,
	// Keep third-party license banners inside the bundle.
	legalComments: "eof",
	minify,
	metafile: true,
	logLevel: "warning",
	plugins: [inlineVersion, fixExtensionAliases, lazyJitiLoader],
	// jiti stays external: it transforms Pi extensions at runtime and loads its Babel build through
	// a path relative to its own package, which a bundled jiti cannot resolve. Core CLI behaviour is
	// unaffected because jiti is only required when extensions are loaded (see lazyJitiLoader).
	external: ["jiti"],
});

// Keep the file directly executable: the hashbang must be the very first line, ahead of the banner.
const bundled = await readFile(outfile, "utf8");
const withoutHashbang = bundled.startsWith("#!") ? bundled.slice(bundled.indexOf("\n") + 1) : bundled;
await writeFile(outfile, `#!/usr/bin/env node\n${withoutHashbang}`);
// tsc emitted a map for its own (now replaced) dist/cli.js; a stale map is worse than none.
if (!sourcemap) await rm(`${outfile}.map`, { force: true });
if (process.platform !== "win32") await chmod(outfile, 0o755);

const { size } = await stat(outfile);
const inputs = Object.keys(result.metafile.inputs).length;
const format = (bytes) => `${(bytes / 1024).toFixed(1)} kB`;
console.log(`bundled dist/cli.js: ${format(size)} from ${inputs} modules${minify ? " (minified)" : ""}`);

// Photon (image resizing for the read tool) loads its WebAssembly through __dirname, which the
// banner points at dist/. Ship the binary next to the bundle; without it image reads degrade to
// "[Image omitted: ...]" instead of failing.
const require = createRequire(import.meta.url);
let photonWasm;
try {
	photonWasm = require.resolve("@silvia-odwyer/photon-node/photon_rs_bg.wasm");
} catch {
	photonWasm = undefined;
}
if (photonWasm) {
	const target = join(root, "dist", "photon_rs_bg.wasm");
	await copyFile(photonWasm, target);
	console.log(`copied dist/photon_rs_bg.wasm: ${format((await stat(target)).size)}`);
} else {
	console.warn("warning: @silvia-odwyer/photon-node is not installed, image resizing will be unavailable");
}
