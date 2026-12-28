import { UsageError } from "../api/errors.js";

export async function readSecretFromStdin(maxBytes = 8192): Promise<string> {
  if (process.stdin.isTTY) {
    throw new UsageError("Pipe the token via stdin, e.g. printf '%s' \"$TOKEN\" | lmterm config set-api-token-stdin");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.length;
    if (total > maxBytes) throw new UsageError("Token input is too large.");
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  const token = (text.split(/\r?\n/)[0] ?? "").trim();
  if (!token) throw new UsageError("No token received on stdin.");
  if (/[\u0000-\u001f\u007f]/.test(token)) throw new UsageError("Token contains unexpected control characters.");
  return token;
}

export async function readPromptFromStdin(maxBytes = 2 * 1024 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.length;
    if (total > maxBytes) throw new UsageError("Prompt input is too large.");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}
