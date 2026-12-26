import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const pkgPath = resolve(import.meta.dir, "..", "package.json");
const raw = readFileSync(pkgPath, "utf8");
const pkg = JSON.parse(raw) as { version?: string };
const cur = pkg.version ?? "1.3.0";
const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(cur);
if (!m) {
	console.error(`Invalid semver in package.json: ${cur}`);
	process.exit(1);
}

const arg = process.argv[2] ?? "patch";
let maj = Number(m[1]);
let min = Number(m[2]);
let pat = Number(m[3]);

if (arg === "major") {
	maj += 1;
	min = 0;
	pat = 0;
} else if (arg === "minor") {
	min += 1;
	pat = 0;
} else if (arg === "patch") {
	pat += 1;
} else if (/^\d+\.\d+\.\d+$/.test(arg)) {
	[maj, min, pat] = arg.split(".").map(Number) as [number, number, number];
} else {
	console.error(`Usage: bun run scripts/bump-version.ts [patch|minor|major|x.y.z]`);
	process.exit(1);
}

const next = `${maj}.${min}.${pat}`;
const updated = raw.replace(
	/("version"\s*:\s*")\d+\.\d+\.\d+(")/,
	`$1${next}$2`,
);
if (updated === raw) {
	console.error("Failed to update version field in package.json");
	process.exit(1);
}
writeFileSync(pkgPath, updated, "utf8");
console.log(`${cur} -> ${next}`);
