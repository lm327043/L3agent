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
	plugins: [inlineVersion],
	// Nothing is resolved from the consumer's node_modules at runtime.
	external: [],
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
