import fs from "node:fs";
import path from "node:path";
import type { Command } from "commander";
import { buildContext, closeContext, resolveSessionRef, type GlobalOptions } from "../context.js";
import { Output } from "../out.js";
import { ConfigError, type GenerationParams } from "../../config/config.js";
import { UsageError } from "../../api/errors.js";
import { applyPresetToSession, buildPresetExport, exportPresetsToFile, importPresets } from "../../core/presets.js";
import { addGenerationOptions, generationFromCli, type GenerationCliOptions } from "../args.js";
import { confirmDestructive } from "../confirm.js";

function outFor(globals: GlobalOptions): Output {
  return new Output(!globals.noColor && !globals.json && Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined, Boolean(globals.json));
}

function fmtGeneration(g: GenerationParams): string {
  const bits: string[] = [];
  for (const [k, v] of Object.entries(g)) if (v !== undefined) bits.push(`${k}=${v}`);
  return bits.length ? bits.join(" · ") : "(model defaults)";
}

export function registerPresets(program: Command): void {
  const presets = program.command("presets").description("Manage lmterm presets (independent from LM Studio presets)");

  presets
    .command("list")
    .description("List presets")
    .action((_opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = outFor(globals);
      const ctx = buildContext(globals);
      try {
        const list = ctx.library.listPresets();
        if (globals.json) {
          out.jsonOut({ ok: true, presets: list });
          return;
        }
        if (list.length === 0) {
          out.print("No presets yet. Create one with `lmterm presets create <name> --from-session <id>` or from the TUI (/preset).");
          return;
        }
        out.table(list, [
          { header: "Name", value: (p) => p.name },
          { header: "Model", value: (p) => (p.model ? p.model : "—") },
          { header: "System prompt", value: (p) => (p.systemPrompt ? p.systemPrompt.replace(/\s+/g, " ").slice(0, 36) : "—") },
          { header: "Generation", value: (p) => fmtGeneration(p.generation) },
        ]);
      } finally {
        closeContext(ctx);
      }
    });

  presets
    .command("show <preset>")
    .description("Show one preset")
    .action((identifier: string, _opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = outFor(globals);
      const ctx = buildContext(globals);
      try {
        const preset = ctx.library.requirePreset(identifier);
        if (globals.json) {
          out.jsonOut({ ok: true, preset });
          return;
        }
        out.heading(preset.name);
        out.labeled("ID", preset.id);
        out.labeled("Model", preset.model ?? "—");
        out.labeled("Generation", fmtGeneration(preset.generation));
        out.labeled("System prompt", preset.systemPrompt || "—");
      } finally {
        closeContext(ctx);
      }
    });

  addGenerationOptions(
    presets
      .command("create <name>")
      .description("Create a preset (optionally seeded from an existing session)")
      .option("--from-session <session>", "Copy model, system prompt and parameters from a session")
      .option("--model <model>", "Default model key for the preset")
      .option("--system <text>", "System prompt (pass \"\" for none)"),
  ).action(async (name: string, opts, cmd: Command) => {
    const globals = cmd.optsWithGlobals() as GlobalOptions;
    const out = outFor(globals);
    const ctx = buildContext(globals);
    try {
      const fromCli = generationFromCli(opts as GenerationCliOptions);
      let base: GenerationParams = {};
      let model: string | null = null;
      let systemPrompt = "";
      if (opts.fromSession) {
        const session = resolveSessionRef(ctx.library, String(opts.fromSession));
        base = { ...session.generation };
        model = session.model;
        systemPrompt = session.systemPrompt;
      }
      if (opts.model !== undefined) model = String(opts.model) || null;
      if (opts.system !== undefined) systemPrompt = String(opts.system);
      const generation: GenerationParams = { ...base, ...fromCli };
      const preset = ctx.library.createPreset({ name, model, systemPrompt, generation });
      if (globals.json) out.jsonOut({ ok: true, preset });
      else out.print(`Created preset "${preset.name}".`);
    } finally {
      closeContext(ctx);
    }
  });

  addGenerationOptions(
    presets
      .command("update <preset>")
      .description("Update a preset (only the flags you pass are changed)")
      .option("--name <new-name>", "Rename the preset")
      .option("--model <model>", "Default model key")
      .option("--system <text>", "System prompt (pass \"\" for none)"),
  ).action((identifier: string, opts, cmd: Command) => {
    const globals = cmd.optsWithGlobals() as GlobalOptions;
    const out = outFor(globals);
    const ctx = buildContext(globals);
    try {
      const current = ctx.library.requirePreset(identifier);
      const fromCli = generationFromCli(opts as GenerationCliOptions);
      const patch: { name?: string; model?: string | null; systemPrompt?: string; generation?: GenerationParams } = {};
      if (opts.name !== undefined) patch.name = String(opts.name);
      if (opts.model !== undefined) patch.model = String(opts.model) || null;
      if (opts.system !== undefined) patch.systemPrompt = String(opts.system);
      if (Object.keys(fromCli).length > 0) patch.generation = { ...current.generation, ...fromCli };
      const updated = ctx.library.updatePreset(current.id, patch);
      if (globals.json) out.jsonOut({ ok: true, preset: updated });
      else out.print(`Updated preset "${updated.name}".`);
    } finally {
      closeContext(ctx);
    }
  });

  presets
    .command("delete <preset>")
    .description("Delete a preset (asks for confirmation)")
    .option("-y, --yes", "Confirm deletion without prompting")
    .action(async (identifier: string, opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = outFor(globals);
      const ctx = buildContext(globals);
      try {
        const preset = ctx.library.requirePreset(identifier);
        const confirmed = await confirmDestructive(`Delete preset "${preset.name}"?`, Boolean(opts.yes));
        if (!confirmed) {
          out.info("Aborted.");
          return;
        }
        const removed = ctx.library.deletePreset(preset.id);
        if (globals.json) out.jsonOut({ ok: removed, presetId: preset.id });
        else out.print(removed ? `Deleted preset "${preset.name}".` : "Preset was not found.");
      } finally {
        closeContext(ctx);
      }
    });

  presets
    .command("export [file]")
    .description("Export all presets as JSON (stdout or file)")
    .option("-o, --output <file>", "Write JSON to a file")
    .action((file: string | undefined, opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = outFor(globals);
      const ctx = buildContext(globals);
      try {
        const list = ctx.library.listPresets();
        const payload = buildPresetExport(list);
        const target = opts.output ?? file;
        if (target) {
          const resolved = path.resolve(String(target));
          exportPresetsToFile(list, resolved);
          if (globals.json) out.jsonOut({ ok: true, path: resolved, count: list.length });
          else out.print(`Exported ${list.length} preset(s) to ${resolved}`);
        } else {
          process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
        }
      } finally {
        closeContext(ctx);
      }
    });

  presets
    .command("import <file>")
    .description("Import presets from an exported JSON file")
    .option("--replace", "Overwrite presets with the same name instead of skipping them")
    .action((file: string, opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = outFor(globals);
      const ctx = buildContext(globals);
      try {
        const resolved = path.resolve(file);
        let text: string;
        try {
          text = fs.readFileSync(resolved, "utf8");
        } catch (err) {
          throw new ConfigError(`Cannot read preset import file ${resolved}: ${(err as Error).message}`);
        }
        const result = importPresets(ctx.library, text, { replace: Boolean(opts.replace) });
        if (globals.json) {
          out.jsonOut({ ok: true, ...result });
          return;
        }
        out.print(`Imported presets: ${result.created.length} created, ${result.updated.length} updated, ${result.skipped.length} skipped.`);
        if (result.created.length) out.print(`  created: ${result.created.join(", ")}`);
        if (result.updated.length) out.print(`  updated: ${result.updated.join(", ")}`);
        if (result.skipped.length) out.print(`  skipped (already exist; use --replace): ${result.skipped.join(", ")}`);
      } finally {
        closeContext(ctx);
      }
    });

  presets
    .command("apply <preset>")
    .description("Apply a preset to an existing session (overrides its model, system prompt and parameters)")
    .requiredOption("-s, --session <session>", "Target session id/title")
    .action((identifier: string, opts, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as GlobalOptions;
      const out = outFor(globals);
      const ctx = buildContext(globals);
      try {
        const session = resolveSessionRef(ctx.library, String(opts.session));
        const preset = ctx.library.requirePreset(identifier);
        const updated = applyPresetToSession(ctx.library, session, preset, ctx.config.defaults);
        if (globals.json) out.jsonOut({ ok: true, session: updated });
        else out.print(`Applied preset "${preset.name}" to session "${updated.title}".`);
      } finally {
        closeContext(ctx);
      }
    });

  presets.action(function (this: Command) {
    throw new UsageError(`Unknown presets subcommand.\n${this.helpInformation()}`);
  });
}
