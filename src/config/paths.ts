import os from "node:os";
import path from "node:path";
import fs from "node:fs";

export interface AppPaths {
  home: string;
  configDir: string;
  configFile: string;
  credentialsFile: string;
  dataDir: string;
  databaseFile: string;
  stateDir: string;
  cacheDir: string;
  lmstudioHome: string;
  lmsConfigFile: string;
  lmsServerLogsDir: string;
  lmsBinary: string;
}

function envDir(name: string, fallback: string): string {
  const v = process.env[name];
  return v && v.trim() ? path.resolve(v) : fallback;
}

export function resolveLmStudioHome(home = os.homedir()): string {
  const envHome = process.env.LMSTUDIO_HOME || process.env.LMS_HOME;
  if (envHome && envHome.trim()) return path.resolve(envHome);
  const pointer = path.join(home, ".lmstudio-home-pointer");
  try {
    const target = fs.readFileSync(pointer, "utf8").trim();
    if (target && path.isAbsolute(target)) return target;
  } catch {
  }
  return path.join(home, ".lmstudio");
}

export function resolvePaths(home = os.homedir()): AppPaths {
  const configBase = envDir("XDG_CONFIG_HOME", path.join(home, ".config"));
  const dataBase = envDir("XDG_DATA_HOME", path.join(home, ".local", "share"));
  const stateBase = envDir("XDG_STATE_HOME", path.join(home, ".local", "state"));
  const cacheBase = envDir("XDG_CACHE_HOME", path.join(home, ".cache"));

  const configDir = envDir("LMTERM_CONFIG_DIR", path.join(configBase, "lmterm"));
  const dataDir = envDir("LMTERM_DATA_DIR", path.join(dataBase, "lmterm"));
  const stateDir = envDir("LMTERM_STATE_DIR", path.join(stateBase, "lmterm"));
  const cacheDir = envDir("LMTERM_CACHE_DIR", path.join(cacheBase, "lmterm"));
  const lmstudioHome = resolveLmStudioHome(home);

  return {
    home,
    configDir,
    configFile: path.join(configDir, "config.json"),
    credentialsFile: path.join(configDir, "credentials.json"),
    dataDir,
    databaseFile: path.join(dataDir, "library.sqlite"),
    stateDir,
    cacheDir,
    lmstudioHome,
    lmsConfigFile: path.join(lmstudioHome, "mcp.json"),
    lmsServerLogsDir: path.join(lmstudioHome, "server-logs"),
    lmsBinary: path.join(lmstudioHome, "bin", "lms"),
  };
}

export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
  }
}

export function atomicWritePrivate(file: string, content: string): void {
  ensurePrivateDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
  }
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
  }
}
