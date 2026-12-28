import { chmodSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "dist", "cli.js");
if (existsSync(cli)) {
  try {
    chmodSync(cli, 0o755);
  } catch {
  }
  console.log("Built lmterm -> dist/cli.js");
}
