// Compiles each page's stylesheet: styles/pages/<page>.css -> ui/css/<page>.css.
import { execFileSync } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const cli = join(dirname(require.resolve("@tailwindcss/cli/package.json")), "dist/index.mjs");

rmSync("ui/css", { recursive: true, force: true });
for (const name of readdirSync("styles/pages").filter((file) => file.endsWith(".css"))) {
  execFileSync(process.execPath, [cli, "-i", join("styles/pages", name), "-o", join("ui/css", name), "--minify"], {
    stdio: ["ignore", "ignore", "inherit"],
  });
}
