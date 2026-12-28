import fs from "node:fs";
import type { Command } from "commander";
import { buildContext, closeContext, type GlobalOptions } from "../context.js";
import { Output } from "../out.js";
import {
  ConfigError,
  DEFAULT_CONFIG,
  flattenConfig,
  getAtPath,
  normalizeEndpoint,
  parseConfigValue,
  readCredentials,
  setAtPath,
  writeConfigFile,
  writeCredentials,
  type AppConfig,
} from "../../config/config.js";
import { UsageError } from "../../api/errors.js";
import { readSecretFromStdin } from "../stdin.js";

function globalOutput(globals: GlobalOptions, stdoutTty = true): Output {
  return new Output(
    stdoutTty && !globals.noColor && !globals.json && Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined,
    Boolean(globals.json),
  );
}

function displayValue(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

export function registerConfig(program: Command): void {
  const config = program.command("config").description("Read and modify lmterm configuration");

  config
    .command("list")
    .description("Show effective configuration (no secrets)")
    .action((_opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = globalOutput(globals);
      const ctx = buildContext(globals);
      try {
        if (globals.json) {
          out.jsonOut({ ok: true, config: ctx.config });
          return;
        }
        const flat = flattenConfig(ctx.config);
        const keys = Object.keys(flat).sort();
        const width = Math.max(...keys.map((k) => k.length), 1);
        for (const key of keys) out.print(`${out.style(key.padEnd(width), "gray")}  ${displayValue(flat[key])}`);
      } finally {
        closeContext(ctx);
      }
    });

  config
    .command("get <key>")
    .description("Get one configuration value by dotted key")
    .action((key: string, _opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = globalOutput(globals);
      const ctx = buildContext(globals);
      try {
        const res = getAtPath(ctx.config, key);
        if (!res.found) throw new ConfigError(`Unknown config key: ${key}`);
        if (globals.json) {
          out.jsonOut({ ok: true, key, value: res.value });
          return;
        }
        out.print(displayValue(res.value));
      } finally {
        closeContext(ctx);
      }
    });

  config
    .command("set <key> <value>")
    .description("Set a configuration value (validated; JSON literals accepted for numbers, booleans and objects)")
    .action((key: string, rawValue: string, _opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = globalOutput(globals);
      const ctx = buildContext(globals);
      try {
        const value = parseConfigValue(rawValue);
        const candidate = setAtPath(ctx.config as unknown as Record<string, unknown>, key, value) as unknown as AppConfig;
        if (key === "endpoint" && typeof candidate.endpoint === "string") {
          candidate.endpoint = normalizeEndpoint(candidate.endpoint);
        }
        if (key === "theme" && typeof candidate.theme === "string") {
          if (candidate.theme !== "graphite" && candidate.theme !== "rosewood" && !(candidate.theme in candidate.customThemes)) {
            throw new ConfigError(`Unknown theme "${candidate.theme}". Built-in: rosewood, graphite. Custom themes: ${Object.keys(candidate.customThemes).join(", ") || "none"}.`);
          }
        }
        writeConfigFile(ctx.paths, candidate);
        const written = getAtPath(candidate, key);
        if (globals.json) {
          out.jsonOut({ ok: true, key, value: written.value, path: ctx.paths.configFile });
          return;
        }
        out.print(`${key} = ${displayValue(written.value)}`);
      } finally {
        closeContext(ctx);
      }
    });

  config
    .command("init")
    .description("Write the default configuration file (does not overwrite an existing one)")
    .action((_opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = globalOutput(globals);
      const ctx = buildContext(globals);
      try {
        if (fs.existsSync(ctx.paths.configFile)) {
          throw new ConfigError(`Configuration already exists: ${ctx.paths.configFile}`);
        }
        writeConfigFile(ctx.paths, structuredClone(DEFAULT_CONFIG));
        if (globals.json) out.jsonOut({ ok: true, path: ctx.paths.configFile });
        else out.print(`Wrote default configuration to ${ctx.paths.configFile}`);
      } finally {
        closeContext(ctx);
      }
    });

  config
    .command("path")
    .description("Show configuration, credentials and data file locations")
    .action((_opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = globalOutput(globals);
      const ctx = buildContext(globals);
      try {
        const info = {
          configDir: ctx.paths.configDir,
          configFile: ctx.paths.configFile,
          credentialsFile: ctx.paths.credentialsFile,
          dataDir: ctx.paths.dataDir,
          databaseFile: ctx.paths.databaseFile,
          stateDir: ctx.paths.stateDir,
          cacheDir: ctx.paths.cacheDir,
          lmstudioHome: ctx.paths.lmstudioHome,
          lmsBinary: ctx.paths.lmsBinary,
        };
        if (globals.json) {
          out.jsonOut({ ok: true, ...info });
          return;
        }
        for (const [k, v] of Object.entries(info)) out.labeled(k, v);
      } finally {
        closeContext(ctx);
      }
    });

  config
    .command("set-api-token-stdin")
    .description("Store an LM Studio API token read from stdin in the 0600 credentials file (never echoed)")
    .action(async (_opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = globalOutput(globals);
      const ctx = buildContext(globals);
      try {
        const token = await readSecretFromStdin();
        writeCredentials(ctx.paths, { ...readCredentials(ctx.paths), apiToken: token });
        if (globals.json) out.jsonOut({ ok: true, stored: true, path: ctx.paths.credentialsFile });
        else out.print(`API token stored in ${ctx.paths.credentialsFile} (mode 0600).`);
      } finally {
        closeContext(ctx);
      }
    });

  config
    .command("clear-api-token")
    .description("Remove the stored API token from the credentials file")
    .action((_opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = globalOutput(globals);
      const ctx = buildContext(globals);
      try {
        if (!fs.existsSync(ctx.paths.credentialsFile)) {
          if (globals.json) out.jsonOut({ ok: true, removed: false });
          else out.print("No stored API token.");
          return;
        }
        writeCredentials(ctx.paths, {});
        if (globals.json) out.jsonOut({ ok: true, removed: true, path: ctx.paths.credentialsFile });
        else out.print("Stored API token cleared.");
      } finally {
        closeContext(ctx);
      }
    });

  config.action((_opts, cmd: Command) => {
    throw new UsageError(`Unknown config subcommand. Try: ${cmd.helpInformation().split("\n").slice(0, 12).join("\n")}`);
  });
}
