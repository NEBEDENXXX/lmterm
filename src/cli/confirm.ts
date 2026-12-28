import { createInterface } from "node:readline/promises";
import { UsageError } from "../api/errors.js";

// Non-interactive sessions must pass --yes; a piped "yes" is never treated as consent.
export async function confirmDestructive(question: string, assumeYes: boolean | undefined): Promise<boolean> {
  if (assumeYes) return true;
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new UsageError(`${question} Pass --yes to confirm this action in a non-interactive session.`);
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}
