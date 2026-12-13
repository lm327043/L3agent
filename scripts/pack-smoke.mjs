// Packs the project into an npm tarball, verifies its contents, then installs it
// into a throwaway directory and runs the installed CLI as a smoke test.
//
// Usage: node scripts/pack-smoke.mjs [--keep] [--pack-destination <dir>]
//   --keep                      keep the temporary workspace for inspection
//   --pack-destination <dir>    write the tarball to <dir> (default: a temp dir)
// When GITHUB_OUTPUT is set, `tarball=<path>` is appended to it.
import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const argv = process.argv.slice(2);
const keep = argv.includes("--keep");
const destinationIndex = argv.indexOf("--pack-destination");
const packDestination =
	destinationIndex >= 0 && argv[destinationIndex + 1]
		? resolve(argv[destinationIndex + 1])
		: mkdtempSync(join(tmpdir(), "l3agent-pack-"));
mkdirSync(packDestination, { recursive: true });
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const workspace = mkdtempSync(join(tmpdir(), "l3agent-pack-"));

function run(command, args, cwd, options = {}) {
	const useShell = process.platform === "win32";
	const invocation = useShell
		? [command, ...args.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg))].join(" ")
		: null;
	const result = spawnSync(invocation ?? command, invocation ? [] : args, {
		cwd,
		encoding: "utf8",
		shell: useShell,
		...options,
	});
	if (result.error) throw result.error;
	if (result.status !== 0) {
		const details = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
		throw new Error(`${command} ${args.join(" ")} failed (exit ${result.status})\n${details}`);
	}
	return result;
}

function assert(condition, message) {
	if (!condition) throw new Error(`pack smoke test failed: ${message}`);
}

const expectedVersion = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

try {
	// 1. Build + pack (npm runs prepack automatically).
	const packed = run(npm, ["pack", "--json", "--pack-destination", packDestination], root);
	const jsonStart = packed.stdout.indexOf("[");
	if (jsonStart < 0) throw new Error(`npm pack --json returned no JSON:\n${packed.stdout}`);
	const [tarball] = JSON.parse(packed.stdout.slice(jsonStart));
	const tarballPath = join(packDestination, tarball.filename);
	if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `tarball=${tarballPath}\n`);
	const files = tarball.files.map((file) => file.path);
	console.log(`packed ${tarball.filename} (${tarball.size} bytes, ${files.length} files)`);

	// 2. Validate the tarball contents.
	assert(files.includes("dist/cli.js"), "dist/cli.js is missing from the tarball");
	assert(files.includes("dist/photon_rs_bg.wasm"), "dist/photon_rs_bg.wasm is missing from the tarball");
	assert(files.includes("dist/index.js"), "dist/index.js is missing from the tarball");
	assert(files.includes("dist/index.d.ts"), "type declarations are missing from the tarball");
	assert(files.includes("README.md"), "README.md is missing from the tarball");
	assert(files.includes("LICENSE"), "LICENSE is missing from the tarball");
	assert(files.includes("package.json"), "package.json is missing from the tarball");
	assert(
		!files.some((file) => /(^|\/)[^/]*\.test\.[^/]*$/.test(file)),
		"test files leaked into the tarball",
	);
	assert(!files.some((file) => file.startsWith("scripts/")), "build scripts leaked into the tarball");
	assert(!files.some((file) => file.startsWith(".github/")), "workflow files leaked into the tarball");

	// 3. Install the tarball as a consumer would.
	writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "pack-smoke", private: true }, null, 2));
	run(npm, ["install", "--ignore-scripts", "--no-audit", "--no-fund", tarballPath], workspace);

	const installed = join(workspace, "node_modules", "l3agent");
	const manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
	// The library entry (dist/index.js) is not bundled, so consumers must still get the SDK.
	assert(
		manifest.dependencies?.["@earendil-works/pi-coding-agent"] !== undefined,
		"the installed package no longer declares the Pi SDK as a dependency",
	);
	assert(manifest.license === "MIT", `installed package declares license "${manifest.license}", expected MIT`);
	assert(existsSync(join(installed, "LICENSE")), "installed package has no LICENSE file");
	for (const [name, target] of Object.entries(manifest.bin ?? {})) {
		assert(existsSync(join(installed, target)), `bin "${name}" points at missing file ${target}`);
		const binFile = readFileSync(join(installed, target), "utf8");
		assert(binFile.startsWith("#!"), `bin "${name}" has no shebang`);
	}

	// 4. Run the installed CLI through its bin entry.
	const cli = join(installed, "dist", "cli.js");
	const [binName] = Object.keys(manifest.bin ?? {});
	assert(binName, "package.json declares no bin entry");
	const version = run(process.execPath, [cli, "--version"], workspace);
	assert(version.stdout.trim() === expectedVersion, `--version printed "${version.stdout.trim()}", expected ${expectedVersion}`);
	const help = run(process.execPath, [cli, "--help"], workspace);
	assert(help.stdout.includes(binName), `--help output does not mention the bin name ${binName}`);

	// 5. The bundled CLI must run on its own, outside the installed dependency tree.
	const solo = mkdtempSync(join(tmpdir(), "l3agent-solo-"));
	try {
		copyFileSync(cli, join(solo, "cli.mjs"));
		copyFileSync(join(installed, "dist", "photon_rs_bg.wasm"), join(solo, "photon_rs_bg.wasm"));
		const soloVersion = run(process.execPath, [join(solo, "cli.mjs"), "--version"], solo);
		assert(
			soloVersion.stdout.trim() === expectedVersion,
			`standalone bundle printed "${soloVersion.stdout.trim()}", expected ${expectedVersion}`,
		);
	} finally {
		rmSync(solo, { recursive: true, force: true });
	}

	// 6. Guard the Pi extension loader wiring in the bundle: jiti must stay external (a static
	//    import would break standalone runs) and pi's extension aliases must be patched.
	const bundleSource = readFileSync(cli, "utf8");
	assert(!/from\s*["']jiti(?:\/static)?["']/.test(bundleSource), "the bundle statically imports jiti");
	assert(
		bundleSource.includes('import.meta.resolve("@earendil-works/pi-coding-agent")'),
		"pi extension aliases are not patched for the bundle layout",
	);

	console.log(`pack smoke test passed: l3agent@${expectedVersion}`);
} finally {
	if (keep) console.log(`workspace kept at ${workspace}`);
	else rmSync(workspace, { recursive: true, force: true });
}
