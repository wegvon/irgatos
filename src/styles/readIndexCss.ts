import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Test helper: index.css with its own layer files inlined in import order,
// i.e. the rules index.css held before it was split. The interface looks
// (v2.css, studio.css, abotix.css) stay as imports, as they always were.
const STYLES_DIR = resolve(process.cwd(), "src/styles");
const LAYER_IMPORT = /^@import "\.\/((?!v2\.css|studio\.css|abotix\.css)[\w-]+\.css)";\n/gm;

export function readIndexCss(): string {
  return readFileSync(resolve(STYLES_DIR, "index.css"), "utf8").replace(
    LAYER_IMPORT,
    (_, file: string) => readFileSync(resolve(STYLES_DIR, file), "utf8"),
  );
}
