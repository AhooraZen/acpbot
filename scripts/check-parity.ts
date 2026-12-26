import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const repoName = basename(repoRoot);
const siblingName = repoName === "codexbot" ? "acpbot" : "codexbot";
const siblingRoot = resolve(repoRoot, "..", siblingName);

if (!existsSync(siblingRoot)) {
  console.log(`check-parity: sibling ../${siblingName} not found; skipping`);
  process.exit(0);
}

const SINGLE_FILES = [
  "src/utils/native-core.ts",
  "src/utils/secret-redactor.ts",
  "src/utils/bounded-cache.ts",
  "src/handlers/album.ts",
];

function walkDir(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkDir(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function sha256(path: string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(readFileSync(path));
  return hasher.digest("hex");
}

const relPaths = new Set<string>(SINGLE_FILES);
for (const root of [repoRoot, siblingRoot]) {
  for (const full of walkDir(join(root, "src/telegram"))) {
    relPaths.add(relative(root, full));
  }
}

const sorted = [...relPaths].sort();
let drift = 0;

for (const rel of sorted) {
  const left = join(repoRoot, rel);
  const right = join(siblingRoot, rel);
  const leftExists = existsSync(left);
  const rightExists = existsSync(right);

  if (!leftExists && !rightExists) continue;
  if (!leftExists || !rightExists) {
    console.log(`MISSING  ${rel} (${leftExists ? siblingName : repoName})`);
    drift++;
    continue;
  }

  const lh = sha256(left);
  const rh = sha256(right);
  if (lh !== rh) {
    console.log(`MISMATCH ${rel} (${lh.slice(0, 12)} vs ${rh.slice(0, 12)})`);
    drift++;
  }
}

if (drift > 0) {
  console.log(`check-parity: ${drift} file(s) differ vs ../${siblingName}`);
  process.exit(1);
}
console.log(`check-parity: ${sorted.length} mirrored file(s) match ../${siblingName}`);
