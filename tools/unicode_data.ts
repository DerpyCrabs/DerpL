// Official final UCD and Emoji releases. Update the version and digests together.
// https://www.unicode.org/versions/Unicode17.0.0/ and https://www.unicode.org/Public/
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const DEFAULT_VERSION = "17.0.0";
const digests: Readonly<Record<string, string>> = {
  "UnicodeData.txt": "2e1efc1dcb59c575eedf5ccae60f95229f706ee6d031835247d843c11d96470c",
  "SpecialCasing.txt": "efc25faf19de21b92c1194c111c932e03d2a5eaf18194e33f1156e96de4c9588",
  "PropertyValueAliases.txt": "64e9a5f76f7a1e8b5a47d6a1f9a26522a251208f5276bdfa1559dac7cf2e827a",
  "extracted/DerivedGeneralCategory.txt": "d62e5bab70ca74f099343f71224fa051cb1fdd61a1ab45c0488c44cfc0b6102e",
  "Scripts.txt": "9f5e50d3abaee7d6ce09480f325c706f485ae3240912527e651954d2d6b035bf",
  "ScriptExtensions.txt": "ec2107e58825a1586acee8e0911ce18260394ac8b87e535ca325f1ccbeb06bc6",
  "PropertyAliases.txt": "4441f573caf952ffece1d7c892e7715bd7136dfc26f96eb6f268bf1e474715fb",
  "PropList.txt": "130dcddcaadaf071008bdfce1e7743e04fdfbc910886f017d9f9ac931d8c64dd",
  "DerivedCoreProperties.txt": "24c7fed1195c482faaefd5c1e7eb821c5ee1fb6de07ecdbaa64b56a99da22c08",
  "DerivedNormalizationProps.txt": "71fd6a206a2c0cdd41feb6b7f656aa31091db45e9cedc926985d718397f9e488",
  "extracted/DerivedBinaryProperties.txt": "13dd09d35a9377e33eb388a01e6581d4bfec6b2685316078c341982fa444071a",
  "emoji/emoji-data.txt": "2cb2bb9455cda83e8481541ecf5b6dfda66a3bb89efa3fa7c5297eccf607b72b",
  "emoji-sequences.txt": "12cc8267dc33cbd11ed32bcf6fc5dc2ad9c7a77bae1bdfba2f41b1b9b3ead8dd",
  "emoji-zwj-sequences.txt": "5b25441daed2322b068c5e70cda522946a4f0274df864445a1965a92e5fc5cad",
  "CaseFolding.txt": "ff8d8fefbf123574205085d6714c36149eb946d717a0c585c27f0f4ef58c4183",
};

export interface UnicodeData {
  version: string;
  digests: Readonly<Record<string, string>>;
  read(name: string): string;
}

export function unicodeData(dir: string, version: string = DEFAULT_VERSION): UnicodeData {
  if (version !== DEFAULT_VERSION) {
    throw new Error(`Unsupported Unicode release: ${version}`);
  }
  return {
    version,
    digests,
    read(name) {
      if (!Object.hasOwn(digests, name)) throw new Error(`Unknown Unicode data file: ${name}`);
      const path = join(dir, name);
      const bytes = readFileSync(path);
      const actual = createHash("sha256").update(bytes).digest("hex");
      if (actual !== digests[name]) {
        throw new Error(`${path}: unexpected Unicode ${version} input (SHA-256 ${actual})`);
      }
      return bytes.toString("utf8");
    },
  };
}
