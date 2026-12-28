import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { LmsCliError, NotFoundError } from "../api/errors.js";
import { redactSecrets } from "../util/format.js";
import type { AppPaths } from "../config/paths.js";

export interface LmsRunOptions {
  timeoutMs?: number;
  maxBuffer?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export function findLmsBinary(paths: AppPaths, configured?: string | null): string | null {
  const candidates: string[] = [];
  if (configured) candidates.push(configured);
  if (process.env.LMTERM_LMS_BIN) candidates.push(process.env.LMTERM_LMS_BIN);
  candidates.push(paths.lmsBinary);
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, "lms"));
  }
  const expanded = process.platform === "win32"
    ? candidates.flatMap((candidate) => /\.(?:exe|cmd|bat)$/i.test(candidate) ? [candidate] : [candidate, `${candidate}.exe`])
    : candidates;
  for (const candidate of expanded) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
    }
  }
  return null;
}

export function requireLmsBinary(paths: AppPaths, configured?: string | null): string {
  const bin = findLmsBinary(paths, configured);
  if (!bin) {
    throw new NotFoundError(
      "The official LM Studio CLI (lms) was not found. It normally lives at ~/.lmstudio/bin/lms or in PATH. Set lmsBinary in lmterm config or LMTERM_LMS_BIN.",
    );
  }
  return bin;
}

function cleanEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return env ?? process.env;
}

export function runLms(bin: string, args: string[], options: LmsRunOptions = {}): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      {
        timeout: options.timeoutMs ?? 60_000,
        maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
        cwd: options.cwd,
        env: cleanEnv(options.env),
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error) {
          const code = typeof (error as NodeJS.ErrnoException & { code?: number | string }).code === "number"
            ? ((error as unknown as { code: number }).code)
            : 1;
          const detail = redactSecrets((stderr || stdout || error.message || "").trim()).slice(0, 1000);
          reject(new LmsCliError(`lms ${args[0] ?? ""} failed${detail ? `: ${detail}` : ""}`, code));
          return;
        }
        resolve({ stdout, stderr, code: 0 });
      },
    );
  });
}

export async function getLmsServerStatus(paths: AppPaths, configuredBinary?: string | null): Promise<{ running: boolean; port: number | null; details?: unknown }> {
  const bin = findLmsBinary(paths, configuredBinary);
  if (!bin) return { running: false, port: null };
  try {
    const { stdout } = await runLms(bin, ["server", "status", "--json"], { timeoutMs: 10_000 });
    const parsed = JSON.parse(stdout.trim()) as { running?: boolean; port?: number };
    return { running: Boolean(parsed.running), port: typeof parsed.port === "number" ? parsed.port : null, details: parsed };
  } catch {
    return { running: false, port: null };
  }
}

export async function startLmsServer(paths: AppPaths, configuredBinary?: string | null, extraArgs: string[] = []): Promise<{ binary: string; stdout: string; stderr: string }> {
  const bin = requireLmsBinary(paths, configuredBinary);
  const res = await runLms(bin, ["server", "start", ...extraArgs], { timeoutMs: 30_000 });
  return { binary: bin, stdout: res.stdout, stderr: res.stderr };
}

export async function stopLmsServer(paths: AppPaths, configuredBinary?: string | null): Promise<{ binary: string; stdout: string; stderr: string }> {
  const bin = requireLmsBinary(paths, configuredBinary);
  const res = await runLms(bin, ["server", "stop"], { timeoutMs: 30_000 });
  return { binary: bin, stdout: res.stdout, stderr: res.stderr };
}

export interface ServerLogFile {
  path: string;
  name: string;
  size: number;
  modifiedAt: number;
}

export function listServerLogFiles(paths: AppPaths): ServerLogFile[] {
  const out: ServerLogFile[] = [];
  const root = paths.lmsServerLogsDir;
  if (!fs.existsSync(root)) return out;
  const walk = (dir: string, depth: number) => {
    if (depth > 3) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile() && entry.name.endsWith(".log")) {
        try {
          const st = fs.statSync(full);
          out.push({ path: full, name: path.relative(root, full), size: st.size, modifiedAt: st.mtimeMs });
        } catch {
        }
      }
    }
  };
  walk(root, 0);
  out.sort((a, b) => b.modifiedAt - a.modifiedAt);
  return out;
}

export function readLogTail(file: string, lines: number, maxBytes = 256 * 1024): string {
  const st = fs.statSync(file);
  const length = Math.min(st.size, maxBytes);
  const start = Math.max(0, st.size - length);
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(length);
    fs.readSync(fd, buf, 0, length, start);
    const all = buf.toString("utf8").split(/\r?\n/);
    if (all.length > 0 && all[all.length - 1] === "") all.pop();
    return redactSecrets(all.slice(-Math.max(1, lines)).join("\n"));
  } finally {
    fs.closeSync(fd);
  }
}

export function followLmsLogs(
  paths: AppPaths,
  configuredBinary: string | null | undefined,
  source: string,
  onLine: (line: string) => void,
  signal?: AbortSignal,
): Promise<number> {
  const bin = requireLmsBinary(paths, configuredBinary);
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ["log", "stream", "--source", source], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
    let pending = "";
    const emit = (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines) onLine(redactSecrets(line));
    };
    child.stdout?.on("data", emit);
    child.stderr?.on("data", emit);
    child.on("error", reject);
    const abort = () => {
      child.kill("SIGTERM");
    };
    signal?.addEventListener("abort", abort, { once: true });
    child.on("exit", (code) => {
      signal?.removeEventListener("abort", abort);
      if (pending) onLine(redactSecrets(pending));
      resolve(code ?? 0);
    });
  });
}
