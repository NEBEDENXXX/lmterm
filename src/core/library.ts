import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import { ensurePrivateDir, type AppPaths } from "../config/paths.js";
import { generationParamsSchema, type GenerationParams } from "../config/config.js";
import { NotFoundError, UsageError } from "../api/errors.js";
import type { ChatStats, OutputItem, ProviderInfo } from "../api/types.js";

export interface SessionIntegrationPlugin {
  type: "plugin";
  id: string;
  allowed_tools?: string[];
}

export interface SessionIntegrationEphemeral {
  type: "ephemeral_mcp";
  serverId: string;
  allowed_tools?: string[];
}

export type SessionIntegration = SessionIntegrationPlugin | SessionIntegrationEphemeral;

export interface Session {
  id: string;
  title: string;
  model: string | null;
  systemPrompt: string;
  presetId: string | null;
  generation: GenerationParams;
  responseId: string | null;
  contextDirty: boolean;
  integrations: SessionIntegration[];
  skillIds: string[];
  folderId: string | null;
  parentId: string | null;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface Folder {
  id: string;
  name: string;
  collapsed: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface Skill {
  id: string;
  name: string;
  description: string;
  body: string;
  createdAt: number;
  updatedAt: number;
}

export interface AttachmentRef {
  id: string;
  name: string;
  kind: "text" | "image";
  mime: string;
  size: number;
  path: string;
}

export interface MessageMeta {
  model?: string;
  modelInstanceId?: string;
  stats?: ChatStats;
  responseId?: string;
  fallback?: boolean;
  error?: string;
  cancelled?: boolean;
  searchable?: boolean;
  reasoningMs?: number;
  attachments?: AttachmentRef[];
}

export interface Message {
  id: number;
  sessionId: string;
  role: "user" | "assistant";
  content: string;
  reasoning: string;
  output: OutputItem[] | null;
  meta: MessageMeta;
  createdAt: number;
}

export interface Preset {
  id: string;
  name: string;
  model: string | null;
  systemPrompt: string;
  generation: GenerationParams;
  createdAt: number;
  updatedAt: number;
}

export interface EphemeralMcpServer {
  id: string;
  label: string;
  url: string;
  allowedTools: string[];
  // Header name -> environment variable name; secrets are never stored.
  headerEnv: Record<string, string>;
  createdAt: number;
  updatedAt: number;
}

export interface DownloadRecord {
  jobId: string;
  model: string;
  quantization: string | null;
  status: string;
  totalBytes: number | null;
  downloadedBytes: number | null;
  bytesPerSecond: number | null;
  error: string | null;
  startedAt: number;
  updatedAt: number;
}

export interface SessionSearchResult {
  session: Session;
  snippet: string | null;
}

export interface ChatMessageInput {
  role: "user" | "assistant";
  content: string;
  reasoning?: string;
  output?: OutputItem[] | null;
  meta?: MessageMeta;
  createdAt?: number;
}

const SCHEMA_VERSION = 2;

function jsonParse<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function toInt(value: unknown): number {
  return typeof value === "bigint" ? Number(value) : Number(value ?? 0);
}

function cleanGeneration(input: GenerationParams): GenerationParams {
  const parsed = generationParamsSchema.safeParse(input);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new UsageError(`Invalid generation parameters: ${detail}`);
  }
  return parsed.data;
}

function rowToSession(row: Record<string, unknown>): Session {
  return {
    id: String(row.id),
    title: String(row.title),
    model: row.model ? String(row.model) : null,
    systemPrompt: String(row.system_prompt ?? ""),
    presetId: row.preset_id ? String(row.preset_id) : null,
    generation: jsonParse<GenerationParams>(row.generation_json as string, {}),
    responseId: row.response_id ? String(row.response_id) : null,
    contextDirty: Boolean(row.context_dirty),
    integrations: jsonParse<SessionIntegration[]>(row.integrations_json as string, []),
    skillIds: jsonParse<string[]>(row.skills_json as string, []),
    folderId: row.folder_id ? String(row.folder_id) : null,
    parentId: row.parent_id ? String(row.parent_id) : null,
    pinned: Boolean(row.pinned),
    createdAt: toInt(row.created_at),
    updatedAt: toInt(row.updated_at),
  };
}

function rowToFolder(row: Record<string, unknown>): Folder {
  return {
    id: String(row.id),
    name: String(row.name),
    collapsed: Boolean(row.collapsed),
    createdAt: toInt(row.created_at),
    updatedAt: toInt(row.updated_at),
  };
}

function rowToSkill(row: Record<string, unknown>): Skill {
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description ?? ""),
    body: String(row.body ?? ""),
    createdAt: toInt(row.created_at),
    updatedAt: toInt(row.updated_at),
  };
}

function rowToMessage(row: Record<string, unknown>): Message {
  return {
    id: toInt(row.id),
    sessionId: String(row.session_id),
    role: String(row.role) === "assistant" ? "assistant" : "user",
    content: String(row.content ?? ""),
    reasoning: String(row.reasoning ?? ""),
    output: row.output_json ? jsonParse<OutputItem[] | null>(row.output_json as string, null) : null,
    meta: jsonParse<MessageMeta>(row.meta_json as string, {}),
    createdAt: toInt(row.created_at),
  };
}

function rowToPreset(row: Record<string, unknown>): Preset {
  return {
    id: String(row.id),
    name: String(row.name),
    model: row.model ? String(row.model) : null,
    systemPrompt: String(row.system_prompt ?? ""),
    generation: jsonParse<GenerationParams>(row.generation_json as string, {}),
    createdAt: toInt(row.created_at),
    updatedAt: toInt(row.updated_at),
  };
}

function rowToServer(row: Record<string, unknown>): EphemeralMcpServer {
  return {
    id: String(row.id),
    label: String(row.label),
    url: String(row.url),
    allowedTools: jsonParse<string[]>(row.allowed_tools_json as string, []),
    headerEnv: jsonParse<Record<string, string>>(row.header_env_json as string, {}),
    createdAt: toInt(row.created_at),
    updatedAt: toInt(row.updated_at),
  };
}

export interface SessionCreateInput {
  title?: string;
  model?: string | null;
  systemPrompt?: string;
  generation?: GenerationParams;
  presetId?: string | null;
  folderId?: string | null;
  parentId?: string | null;
  skillIds?: string[];
}

export class Library {
  private readonly db: DatabaseSync;

  constructor(paths: AppPaths) {
    ensurePrivateDir(paths.dataDir);
    this.db = new DatabaseSync(paths.databaseFile);
    try {
      fs.chmodSync(paths.databaseFile, 0o600);
    } catch {
    }
    this.db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
    this.migrate();
  }

  close(): void {
    try {
      this.db.close();
    } catch {
    }
  }

  private migrate(): void {
    const versionRow = this.db.prepare("PRAGMA user_version").get() as Record<string, unknown> | undefined;
    const version = toInt(versionRow?.user_version ?? 0);
    if (version > SCHEMA_VERSION) {
      throw new UsageError(`Database schema version ${version} is newer than this lmterm knows (${SCHEMA_VERSION}). Update lmterm.`);
    }
    if (version < 1) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          model TEXT,
          system_prompt TEXT NOT NULL DEFAULT '',
          preset_id TEXT,
          generation_json TEXT NOT NULL DEFAULT '{}',
          response_id TEXT,
          context_dirty INTEGER NOT NULL DEFAULT 0,
          integrations_json TEXT NOT NULL DEFAULT '[]',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK(role IN ('user','assistant')),
          content TEXT NOT NULL DEFAULT '',
          reasoning TEXT NOT NULL DEFAULT '',
          output_json TEXT,
          meta_json TEXT NOT NULL DEFAULT '{}',
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id);
        CREATE TABLE IF NOT EXISTS presets (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE COLLATE NOCASE,
          model TEXT,
          system_prompt TEXT NOT NULL DEFAULT '',
          generation_json TEXT NOT NULL DEFAULT '{}',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS mcp_servers (
          id TEXT PRIMARY KEY,
          label TEXT NOT NULL UNIQUE COLLATE NOCASE,
          url TEXT NOT NULL,
          allowed_tools_json TEXT NOT NULL DEFAULT '[]',
          header_env_json TEXT NOT NULL DEFAULT '{}',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS downloads (
          job_id TEXT PRIMARY KEY,
          model TEXT NOT NULL,
          quantization TEXT,
          status TEXT NOT NULL,
          total_bytes INTEGER,
          downloaded_bytes INTEGER,
          bytes_per_second REAL,
          error TEXT,
          started_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        PRAGMA user_version = 1;
      `);
    }
    if (version < 2) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS folders (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE COLLATE NOCASE,
          collapsed INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS skills (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE COLLATE NOCASE,
          description TEXT NOT NULL DEFAULT '',
          body TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      const columns = new Set(
        (this.db.prepare("PRAGMA table_info(sessions)").all() as Array<Record<string, unknown>>).map((row) => String(row.name)),
      );
      const addColumn = (name: string, definition: string) => {
        if (!columns.has(name)) this.db.exec(`ALTER TABLE sessions ADD COLUMN ${name} ${definition}`);
      };
      addColumn("folder_id", "TEXT");
      addColumn("parent_id", "TEXT");
      addColumn("pinned", "INTEGER NOT NULL DEFAULT 0");
      addColumn("skills_json", "TEXT NOT NULL DEFAULT '[]'");
      this.db.exec("PRAGMA user_version = 2;");
    }
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
      }
      throw err;
    }
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as Record<string, unknown> | undefined;
    return row ? String(row.value) : null;
  }

  setMeta(key: string, value: string | null): void {
    if (value === null) {
      this.db.prepare("DELETE FROM meta WHERE key = ?").run(key);
    } else {
      this.db.prepare("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
    }
  }

  createSession(input: SessionCreateInput = {}): Session {
    const now = Date.now();
    const id = crypto.randomUUID();
    const session: Session = {
      id,
      title: (input.title ?? "New chat").trim() || "New chat",
      model: input.model ?? null,
      systemPrompt: input.systemPrompt ?? "",
      presetId: input.presetId ?? null,
      generation: cleanGeneration(input.generation ?? {}),
      responseId: null,
      contextDirty: false,
      integrations: [],
      skillIds: input.skillIds ?? [],
      folderId: input.folderId ?? null,
      parentId: input.parentId ?? null,
      pinned: false,
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare(
        `INSERT INTO sessions(id, title, model, system_prompt, preset_id, generation_json, response_id, context_dirty, integrations_json, skills_json, folder_id, parent_id, pinned, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, NULL, 0, '[]', ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        session.id,
        session.title,
        session.model,
        session.systemPrompt,
        session.presetId,
        JSON.stringify(session.generation),
        JSON.stringify(session.skillIds),
        session.folderId,
        session.parentId,
        now,
        now,
      );
    return session;
  }

  getSession(id: string): Session | null {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? rowToSession(row) : null;
  }

  requireSession(id: string): Session {
    const session = this.getSession(id);
    if (!session) throw new NotFoundError(`Session not found: ${id}`);
    return session;
  }

  listSessions(limit = 200): Session[] {
    const rows = this.db.prepare("SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?").all(limit) as Array<Record<string, unknown>>;
    return rows.map(rowToSession);
  }

  updateSession(id: string, patch: Partial<Omit<Session, "id" | "createdAt">>): Session {
    const current = this.requireSession(id);
    const next: Session = {
      ...current,
      ...patch,
      generation: patch.generation ? cleanGeneration(patch.generation) : current.generation,
      updatedAt: patch.updatedAt ?? Date.now(),
    };
    this.db
      .prepare(
        `UPDATE sessions SET title = ?, model = ?, system_prompt = ?, preset_id = ?, generation_json = ?, response_id = ?, context_dirty = ?, integrations_json = ?, skills_json = ?, folder_id = ?, parent_id = ?, pinned = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        next.title,
        next.model,
        next.systemPrompt,
        next.presetId,
        JSON.stringify(next.generation),
        next.responseId,
        next.contextDirty ? 1 : 0,
        JSON.stringify(next.integrations),
        JSON.stringify(next.skillIds),
        next.folderId,
        next.parentId,
        next.pinned ? 1 : 0,
        next.updatedAt,
        id,
      );
    return next;
  }

  touchSession(id: string): void {
    this.db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(Date.now(), id);
  }

  setSessionSkills(sessionId: string, skillIds: string[]): Session {
    const session = this.requireSession(sessionId);
    const next = Array.from(new Set(skillIds));
    const hasMessages = this.listMessages(sessionId).length > 0;
    return this.updateSession(sessionId, {
      skillIds: next,
      ...(hasMessages && next.length !== session.skillIds.length ? { contextDirty: true, responseId: null } : {}),
    });
  }

  moveSession(sessionId: string, folderId: string | null): Session {
    if (folderId !== null && !this.getFolder(folderId)) throw new NotFoundError(`Folder not found: ${folderId}`);
    return this.updateSession(sessionId, { folderId });
  }

  setSessionPinned(sessionId: string, pinned: boolean): Session {
    return this.updateSession(sessionId, { pinned });
  }

  branchSession(sessionId: string, beforeMessageId?: number, title?: string): Session {
    const source = this.requireSession(sessionId);
    const messages = this.listMessages(sessionId).filter((message) => beforeMessageId === undefined || message.id < beforeMessageId);
    const branchTitle = (title ?? `branch of ${source.title || "New chat"}`).trim().slice(0, 200) || "branch";
    return this.tx(() => {
      const created = this.createSession({
        title: branchTitle,
        model: source.model,
        systemPrompt: source.systemPrompt,
        generation: source.generation,
        presetId: source.presetId,
        folderId: source.folderId,
        parentId: source.id,
        skillIds: source.skillIds,
      });
      for (const message of messages) {
        this.addMessage(created.id, {
          role: message.role,
          content: message.content,
          reasoning: message.reasoning,
          output: message.output,
          meta: message.meta,
          createdAt: message.createdAt,
        });
      }
      const context = this.deriveContextState(created.id);
      return this.setSessionContext(created.id, context);
    });
  }

  listFolders(): Folder[] {
    const rows = this.db.prepare("SELECT * FROM folders ORDER BY name COLLATE NOCASE ASC").all() as Array<Record<string, unknown>>;
    return rows.map(rowToFolder);
  }

  getFolder(identifier: string): Folder | null {
    const row = this.db.prepare("SELECT * FROM folders WHERE id = ? OR name = ? COLLATE NOCASE").get(identifier, identifier) as Record<string, unknown> | undefined;
    return row ? rowToFolder(row) : null;
  }

  createFolder(name: string): Folder {
    const clean = name.trim();
    if (!clean) throw new UsageError("Folder name cannot be empty.");
    const now = Date.now();
    const folder: Folder = { id: crypto.randomUUID(), name: clean.slice(0, 120), collapsed: false, createdAt: now, updatedAt: now };
    try {
      this.db
        .prepare("INSERT INTO folders(id, name, collapsed, created_at, updated_at) VALUES(?, ?, 0, ?, ?)")
        .run(folder.id, folder.name, now, now);
    } catch (err) {
      if (String((err as Error).message).includes("UNIQUE")) throw new UsageError(`A folder named "${clean}" already exists.`);
      throw err;
    }
    return folder;
  }

  renameFolder(identifier: string, name: string): Folder {
    const folder = this.getFolder(identifier);
    if (!folder) throw new NotFoundError(`Folder not found: ${identifier}`);
    const clean = name.trim();
    if (!clean) throw new UsageError("Folder name cannot be empty.");
    try {
      this.db.prepare("UPDATE folders SET name = ?, updated_at = ? WHERE id = ?").run(clean.slice(0, 120), Date.now(), folder.id);
    } catch (err) {
      if (String((err as Error).message).includes("UNIQUE")) throw new UsageError(`A folder named "${clean}" already exists.`);
      throw err;
    }
    return this.getFolder(folder.id)!;
  }

  setFolderCollapsed(identifier: string, collapsed: boolean): Folder {
    const folder = this.getFolder(identifier);
    if (!folder) throw new NotFoundError(`Folder not found: ${identifier}`);
    this.db.prepare("UPDATE folders SET collapsed = ?, updated_at = ? WHERE id = ?").run(collapsed ? 1 : 0, Date.now(), folder.id);
    return this.getFolder(folder.id)!;
  }

  deleteFolder(identifier: string): boolean {
    const folder = this.getFolder(identifier);
    if (!folder) return false;
    this.db.prepare("UPDATE sessions SET folder_id = NULL WHERE folder_id = ?").run(folder.id);
    return Number(this.db.prepare("DELETE FROM folders WHERE id = ?").run(folder.id).changes) > 0;
  }

  listSkills(): Skill[] {
    const rows = this.db.prepare("SELECT * FROM skills ORDER BY name COLLATE NOCASE ASC").all() as Array<Record<string, unknown>>;
    return rows.map(rowToSkill);
  }

  getSkill(identifier: string): Skill | null {
    const row = this.db.prepare("SELECT * FROM skills WHERE id = ? OR name = ? COLLATE NOCASE").get(identifier, identifier) as Record<string, unknown> | undefined;
    return row ? rowToSkill(row) : null;
  }

  saveSkill(input: { id?: string; name: string; description?: string; body: string }): Skill {
    const name = input.name.trim();
    if (!name) throw new UsageError("Skill name cannot be empty.");
    if (!input.body.trim()) throw new UsageError("Skill body cannot be empty.");
    const existing = input.id ? this.getSkill(input.id) : this.getSkill(name);
    const now = Date.now();
    const skill: Skill = {
      id: existing?.id ?? crypto.randomUUID(),
      name: name.slice(0, 120),
      description: (input.description ?? "").trim().slice(0, 300),
      body: input.body.slice(0, 200_000),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    try {
      this.db
        .prepare(
          `INSERT INTO skills(id, name, description, body, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description, body = excluded.body, updated_at = excluded.updated_at`,
        )
        .run(skill.id, skill.name, skill.description, skill.body, skill.createdAt, skill.updatedAt);
    } catch (err) {
      if (String((err as Error).message).includes("UNIQUE")) throw new UsageError(`A skill named "${name}" already exists.`);
      throw err;
    }
    return skill;
  }

  deleteSkill(identifier: string): boolean {
    const skill = this.getSkill(identifier);
    if (!skill) return false;
    for (const session of this.listSessions(10_000)) {
      if (session.skillIds.includes(skill.id)) {
        this.updateSession(session.id, { skillIds: session.skillIds.filter((id) => id !== skill.id) });
      }
    }
    return Number(this.db.prepare("DELETE FROM skills WHERE id = ?").run(skill.id).changes) > 0;
  }

  deleteSession(id: string): boolean {
    const res = this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }

  searchSessions(query: string, limit = 50): SessionSearchResult[] {
    const q = query.trim();
    const rows = q
      ? (this.db
          .prepare(
            `SELECT s.*,
               (SELECT m.content FROM messages m WHERE m.session_id = s.id AND m.content LIKE ? ESCAPE '\\' ORDER BY m.id DESC LIMIT 1) AS snippet
             FROM sessions s
             WHERE s.title LIKE ? ESCAPE '\\'
                OR EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id AND m.content LIKE ? ESCAPE '\\')
             ORDER BY s.updated_at DESC LIMIT ?`,
          )
          .all(`%${escapeLike(q)}%`, `%${escapeLike(q)}%`, `%${escapeLike(q)}%`, limit) as Array<Record<string, unknown>>)
      : (this.db.prepare("SELECT s.*, NULL AS snippet FROM sessions s ORDER BY s.updated_at DESC LIMIT ?").all(limit) as Array<Record<string, unknown>>);
    return rows.map((row) => ({
      session: rowToSession(row),
      snippet: row.snippet ? String(row.snippet) : null,
    }));
  }

  addMessage(sessionId: string, input: ChatMessageInput): Message {
    this.requireSession(sessionId);
    const now = input.createdAt ?? Date.now();
    const output = input.output ?? null;
    const reasoning = input.reasoning ?? (output ? output.filter((o) => o.type === "reasoning").map((o) => (o as { content: string }).content).join("") : "");
    const res = this.db
      .prepare("INSERT INTO messages(session_id, role, content, reasoning, output_json, meta_json, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)")
      .run(sessionId, input.role, input.content, reasoning, output ? JSON.stringify(output) : null, JSON.stringify(input.meta ?? {}), now);
    this.touchSession(sessionId);
    return {
      id: Number(res.lastInsertRowid),
      sessionId,
      role: input.role,
      content: input.content,
      reasoning,
      output,
      meta: input.meta ?? {},
      createdAt: now,
    };
  }

  addExchange(sessionId: string, user: ChatMessageInput, assistant: ChatMessageInput): { user: Message; assistant: Message } {
    return this.tx(() => ({
      user: this.addMessage(sessionId, user),
      assistant: this.addMessage(sessionId, assistant),
    }));
  }

  listMessages(sessionId: string): Message[] {
    const rows = this.db.prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY id ASC").all(sessionId) as Array<Record<string, unknown>>;
    return rows.map(rowToMessage);
  }

  getMessage(id: number): Message | null {
    const row = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? rowToMessage(row) : null;
  }

  deleteMessagesFrom(sessionId: string, messageId: number): number {
    const res = this.db.prepare("DELETE FROM messages WHERE session_id = ? AND id >= ?").run(sessionId, messageId);
    this.touchSession(sessionId);
    return Number(res.changes);
  }

  removeLastExchange(sessionId: string): Message | null {
    const lastUser = this.db
      .prepare("SELECT * FROM messages WHERE session_id = ? AND role = 'user' ORDER BY id DESC LIMIT 1")
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!lastUser) return null;
    const msg = rowToMessage(lastUser);
    this.deleteMessagesFrom(sessionId, msg.id);
    return msg;
  }

  deriveContextState(sessionId: string): { responseId: string | null; contextDirty: boolean } {
    const messages = this.listMessages(sessionId).filter((m) => m.role === "assistant");
    let responseId: string | null = null;
    let dirty = false;
    for (const m of messages) {
      if (m.meta.error && !m.meta.responseId) {
        dirty = true;
        continue;
      }
      if (m.meta.fallback) {
        dirty = true;
        responseId = null;
      } else if (m.meta.responseId) {
        if (!dirty) responseId = m.meta.responseId;
      } else {
        dirty = true;
      }
    }
    return { responseId, contextDirty: dirty };
  }

  setSessionContext(sessionId: string, context: { responseId: string | null; contextDirty: boolean }): Session {
    return this.updateSession(sessionId, { responseId: context.responseId, contextDirty: context.contextDirty });
  }

  listPresets(): Preset[] {
    const rows = this.db.prepare("SELECT * FROM presets ORDER BY name COLLATE NOCASE ASC").all() as Array<Record<string, unknown>>;
    return rows.map(rowToPreset);
  }

  getPreset(identifier: string): Preset | null {
    const row = this.db.prepare("SELECT * FROM presets WHERE id = ? OR name = ? COLLATE NOCASE").get(identifier, identifier) as Record<string, unknown> | undefined;
    return row ? rowToPreset(row) : null;
  }

  requirePreset(identifier: string): Preset {
    const p = this.getPreset(identifier);
    if (!p) throw new NotFoundError(`Preset not found: ${identifier}`);
    return p;
  }

  createPreset(input: { name: string; model?: string | null; systemPrompt?: string; generation?: GenerationParams; id?: string }): Preset {
    const name = input.name.trim();
    if (!name) throw new UsageError("Preset name cannot be empty.");
    const now = Date.now();
    const preset: Preset = {
      id: input.id ?? crypto.randomUUID(),
      name,
      model: input.model ?? null,
      systemPrompt: input.systemPrompt ?? "",
      generation: cleanGeneration(input.generation ?? {}),
      createdAt: now,
      updatedAt: now,
    };
    try {
      this.db
        .prepare("INSERT INTO presets(id, name, model, system_prompt, generation_json, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?)")
        .run(preset.id, preset.name, preset.model, preset.systemPrompt, JSON.stringify(preset.generation), now, now);
    } catch (err) {
      if (String((err as Error).message).includes("UNIQUE")) throw new UsageError(`A preset named "${name}" already exists.`);
      throw err;
    }
    return preset;
  }

  updatePreset(identifier: string, patch: { name?: string; model?: string | null; systemPrompt?: string; generation?: GenerationParams }): Preset {
    const current = this.requirePreset(identifier);
    const next: Preset = {
      ...current,
      name: patch.name !== undefined ? patch.name.trim() : current.name,
      model: patch.model !== undefined ? patch.model : current.model,
      systemPrompt: patch.systemPrompt !== undefined ? patch.systemPrompt : current.systemPrompt,
      generation: patch.generation !== undefined ? cleanGeneration(patch.generation) : current.generation,
      updatedAt: Date.now(),
    };
    if (!next.name) throw new UsageError("Preset name cannot be empty.");
    try {
      this.db
        .prepare("UPDATE presets SET name = ?, model = ?, system_prompt = ?, generation_json = ?, updated_at = ? WHERE id = ?")
        .run(next.name, next.model, next.systemPrompt, JSON.stringify(next.generation), next.updatedAt, current.id);
    } catch (err) {
      if (String((err as Error).message).includes("UNIQUE")) throw new UsageError(`A preset named "${next.name}" already exists.`);
      throw err;
    }
    return next;
  }

  deletePreset(identifier: string): boolean {
    const preset = this.getPreset(identifier);
    if (!preset) return false;
    this.db.prepare("UPDATE sessions SET preset_id = NULL WHERE preset_id = ?").run(preset.id);
    return Number(this.db.prepare("DELETE FROM presets WHERE id = ?").run(preset.id).changes) > 0;
  }

  listMcpServers(): EphemeralMcpServer[] {
    const rows = this.db.prepare("SELECT * FROM mcp_servers ORDER BY label COLLATE NOCASE ASC").all() as Array<Record<string, unknown>>;
    return rows.map(rowToServer);
  }

  getMcpServer(identifier: string): EphemeralMcpServer | null {
    const row = this.db.prepare("SELECT * FROM mcp_servers WHERE id = ? OR label = ? COLLATE NOCASE").get(identifier, identifier) as Record<string, unknown> | undefined;
    return row ? rowToServer(row) : null;
  }

  saveMcpServer(input: { id?: string; label: string; url: string; allowedTools?: string[]; headerEnv?: Record<string, string> }): EphemeralMcpServer {
    const label = input.label.trim();
    if (!label) throw new UsageError("MCP server label cannot be empty.");
    let url: URL;
    try {
      url = new URL(input.url);
    } catch {
      throw new UsageError(`Invalid MCP server URL: ${input.url}`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new UsageError("MCP server URL must use http:// or https://.");
    if (url.username || url.password) {
      throw new UsageError("Do not embed credentials in the MCP server URL. Use --header-env HeaderName=ENV_VAR so secrets stay in the environment.");
    }
    for (const key of Object.keys(input.headerEnv ?? {})) {
      if (!/^[A-Za-z0-9-]+$/.test(key)) throw new UsageError(`Invalid header name: ${key}`);
    }
    const existing = input.id ? this.listMcpServers().find((s) => s.id === input.id) : this.listMcpServers().find((s) => s.label.toLowerCase() === label.toLowerCase());
    const now = Date.now();
    const server: EphemeralMcpServer = {
      id: existing?.id ?? input.id ?? crypto.randomUUID(),
      label,
      url: url.toString(),
      allowedTools: (input.allowedTools ?? []).map((t) => t.trim()).filter(Boolean),
      headerEnv: input.headerEnv ?? {},
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    try {
      this.db
        .prepare(
          `INSERT INTO mcp_servers(id, label, url, allowed_tools_json, header_env_json, created_at, updated_at)
           VALUES(?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET label = excluded.label, url = excluded.url, allowed_tools_json = excluded.allowed_tools_json,
             header_env_json = excluded.header_env_json, updated_at = excluded.updated_at`,
        )
        .run(server.id, server.label, server.url, JSON.stringify(server.allowedTools), JSON.stringify(server.headerEnv), server.createdAt, server.updatedAt);
    } catch (err) {
      if (String((err as Error).message).includes("UNIQUE")) throw new UsageError(`An MCP server labelled "${label}" already exists.`);
      throw err;
    }
    return server;
  }

  deleteMcpServer(identifier: string): boolean {
    const server = this.getMcpServer(identifier);
    if (!server) return false;
    // Detach so no session keeps a reference to a removed server.
    for (const session of this.listSessions(10_000)) {
      if (session.integrations.some((i) => i.type === "ephemeral_mcp" && i.serverId === server.id)) {
        this.updateSession(session.id, { integrations: session.integrations.filter((i) => !(i.type === "ephemeral_mcp" && i.serverId === server.id)) });
      }
    }
    return Number(this.db.prepare("DELETE FROM mcp_servers WHERE id = ?").run(server.id).changes) > 0;
  }

  upsertDownload(rec: DownloadRecord): void {
    this.db
      .prepare(
        `INSERT INTO downloads(job_id, model, quantization, status, total_bytes, downloaded_bytes, bytes_per_second, error, started_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET status = excluded.status, total_bytes = excluded.total_bytes, downloaded_bytes = excluded.downloaded_bytes,
           bytes_per_second = excluded.bytes_per_second, error = excluded.error, updated_at = excluded.updated_at`,
      )
      .run(rec.jobId, rec.model, rec.quantization, rec.status, rec.totalBytes, rec.downloadedBytes, rec.bytesPerSecond, rec.error, rec.startedAt, rec.updatedAt);
  }

  listDownloads(limit = 30): DownloadRecord[] {
    const rows = this.db.prepare("SELECT * FROM downloads ORDER BY updated_at DESC LIMIT ?").all(limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      jobId: String(row.job_id),
      model: String(row.model),
      quantization: row.quantization ? String(row.quantization) : null,
      status: String(row.status),
      totalBytes: row.total_bytes === null ? null : toInt(row.total_bytes),
      downloadedBytes: row.downloaded_bytes === null ? null : toInt(row.downloaded_bytes),
      bytesPerSecond: row.bytes_per_second === null ? null : Number(row.bytes_per_second),
      error: row.error ? String(row.error) : null,
      startedAt: toInt(row.started_at),
      updatedAt: toInt(row.updated_at),
    }));
  }
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function providerLabel(info?: ProviderInfo): string {
  if (!info) return "tool";
  if (info.type === "plugin") return info.plugin_id ?? "plugin";
  return info.server_label ?? "mcp";
}
