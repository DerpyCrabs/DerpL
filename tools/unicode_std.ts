// Build an external standard library with one complete, verified UCD release.
// DERP_STD_DIR selects the resulting SDK at compile time.
import { cpSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { unicodeData } from "./unicode_data";
import { caseTables } from "./unicode_case";
import { normalizationTables } from "./unicode_normalization";
import { propertyTables } from "./unicode_sets";

const [version, input, output, ...rest] = Bun.argv.slice(2);
if (!version || !input || !output || rest.length) {
  throw new Error("Usage: bun tools/unicode_std.ts <version> <ucd-directory> <new-std-directory>");
}
const project = realpathSync(join(import.meta.dirname, ".."));
const target = join(realpathSync(dirname(resolve(output))), basename(resolve(output)));
if (target === project || target.startsWith(project + sep)) {
  throw new Error("Choose a new directory outside the DerpL checkout");
}

// Verify every source and build the three tables before publishing any files.
const ucd = unicodeData(input, version);
const cases = caseTables(ucd);
const tables = new Map([
  ["unicode_case.derp", cases],
  ["unicode_normalization_data.derp", normalizationTables(ucd)],
  ["unicode_sets_data.derp", propertyTables(ucd, cases)],
]);
const source = join(project, "std");
const generated = new Set([...tables.keys()].map(name => join(source, "core", name)));
mkdirSync(target);
try {
  cpSync(source, target, { recursive: true, filter: path => !generated.has(path) });
  for (const [file, contents] of tables) {
    writeFileSync(join(target, "core", file), contents, { flag: "wx" });
  }
} catch (error) {
  rmSync(target, { recursive: true, force: true });
  throw error;
}
console.log(`Generated Unicode ${version} standard library at ${target}`);
