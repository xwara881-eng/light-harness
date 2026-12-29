import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync,
  renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import type { ChatMessage } from "../types.ts";
import { withoutImages } from "../images.ts";
import type { AgentEvent, ToolEvent } from "../agent/loop.ts";
import { configPath } from "./config.ts";

export type TurnEvent = ToolEvent | Extract<AgentEvent, { type: "text_delta" | "reasoning" }>;

export interface SessionTurn {
  prompt: string;
  events: TurnEvent[];
  state: "running" | "done" | "interrupted" | "error";
  note?: string;
  resumable?: boolean;
  resumePrompt?: string;
}

interface SessionHeader {
  id: string;
  title: string;
  updated: number;
  revision: number;
}

export interface SavedSession extends SessionHeader {
  version: 1;
  context: ChatMessage[];
  turns: SessionTurn[];
}

const SESSION_ID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
export const SESSION_VIEW_PAGE = 30;

export function newSession(): SavedSession {
  return {
    version: 1, id: randomUUID(), title: "", updated: Date.now(), revision: 0,
    context: [], turns: [],
  };
}

export function sessionTitle(prompt: string): string {
  return [...prompt.trim().split(/\s+/).slice(0, 7).join(" ")].slice(0, 64).join("");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isHeader(value: unknown): value is SessionHeader {
  return isObject(value) && typeof value.id === "string" && SESSION_ID.test(value.id)
    && typeof value.title === "string" && Number.isFinite(value.updated)
    && Number.isSafeInteger(value.revision) && Number(value.revision) > 0;
}

function isEvent(event: unknown): event is TurnEvent {
  if (!isObject(event)) return false;
  switch (event.type) {
    case "text_delta":
    case "reasoning": return typeof event.text === "string";
    case "tool_call": return typeof event.id === "string" && typeof event.name === "string" && typeof event.arguments === "string"
      && (event.tracked === undefined || typeof event.tracked === "boolean");
    case "tool_started": return typeof event.id === "string" && typeof event.key === "string" && /^[a-f0-9]{64}$/.test(event.key);
    case "tool_result": return typeof event.id === "string" && typeof event.name === "string" && typeof event.ok === "boolean" && typeof event.result === "string"
      && (event.webEvidence === undefined || typeof event.webEvidence === "string");
    case "tool_parse_error": return typeof event.name === "string" && typeof event.error === "string";
    default: return false;
  }
}

function isTurn(value: unknown): value is SessionTurn {
  return isObject(value) && typeof value.prompt === "string"
    && (value.resumable === undefined || typeof value.resumable === "boolean")
    && (value.resumePrompt === undefined || typeof value.resumePrompt === "string")
    && ["running", "done", "interrupted", "error"].includes(String(value.state))
    && (value.note === undefined || typeof value.note === "string")
    && Array.isArray(value.events) && value.events.every(isEvent);
}

function isMessage(value: unknown): value is ChatMessage {
  if (!isObject(value) || !["user", "assistant", "tool"].includes(String(value.role))) return false;
  if ("images" in value || (typeof value.content !== "string" && value.content !== null)) return false;
  if (value.role === "tool" && (typeof value.tool_call_id !== "string" || typeof value.name !== "string")) return false;
  if (value.tool_calls === undefined) return true;
  return value.role === "assistant" && Array.isArray(value.tool_calls) && value.tool_calls.every((call) =>
    isObject(call) && typeof call.id === "string" && typeof call.name === "string" && typeof call.arguments === "string",
  );
}

/** Replacer works on string values before JSON escaping, including multiline keys. */
export function redactSessionText(value: string, secrets: readonly string[]): string {
  for (const secret of secrets) if (secret) value = value.replaceAll(secret, "[скрыто]");
  return value.replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]{12,}/gi, "Bearer [скрыто]")
    .replace(/\b(?:sk|AIza)[-_A-Za-z0-9]{20,}\b/g, "[скрыто]");
}

export class SessionStore {
  readonly root: string;
  private cache = new Map<string, { signature: string; session: SavedSession }>();

  constructor(env: Record<string, string | undefined>) {
    this.root = env.HARNESS_SESSIONS_DIR || path.join(path.dirname(configPath(env)), "sessions-v1");
  }

  private workspaceDir(workspace: string): string {
    const root = path.resolve(workspace);
    const key = process.platform === "win32" ? root.toLowerCase() : root;
    return path.join(this.root, createHash("sha256").update(key).digest("hex"));
  }

  private recordPath(workspace: string, id: string, extension: string): string {
    if (!SESSION_ID.test(id)) throw new Error("неверный ID сессии");
    return path.join(this.workspaceDir(workspace), id + extension);
  }

  private readHeader(file: string): SessionHeader {
    const fd = openSync(file, "r");
    try {
      const buffer = Buffer.alloc(4096);
      const bytes = readSync(fd, buffer, 0, buffer.length, 0);
      const header = buffer.subarray(0, bytes);
      const newline = header.indexOf(10);
      if (newline < 0) throw new Error("отсутствует заголовок сессии");
      const item: unknown = JSON.parse(header.subarray(0, newline).toString("utf8"));
      if (!isHeader(item)) throw new Error("повреждён заголовок сессии");
      return item;
    } finally {
      closeSync(fd);
    }
  }

  list(workspace: string): SessionHeader[] {
    const dir = this.workspaceDir(workspace);
    if (!existsSync(dir)) return [];
    const entries: SessionHeader[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json") || !SESSION_ID.test(entry.name.slice(0, -5))) continue;
      try {
        const item = this.readHeader(path.join(dir, entry.name));
        if (entry.name === item.id + ".json") entries.push(item);
      } catch {
        // A missing or unreadable record is isolated from other sessions.
      }
    }
    return entries.sort((a, b) => b.updated - a.updated);
  }

  load(workspace: string, id: string): SavedSession {
    const file = this.recordPath(workspace, id, ".json");
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(MAX_FILE_BYTES)) throw new Error("недопустимый файл сессии");
    const signature = `${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
    const cached = this.cache.get(file);
    this.cache.delete(file);
    if (cached?.signature === signature) {
      this.cache.set(file, cached);
      return this.sessionCopy(cached.session);
    }
    const raw = readFileSync(file, "utf8");
    const separator = raw.indexOf("\n");
    const header: unknown = JSON.parse(raw.slice(0, separator));
    const data: unknown = JSON.parse(raw.slice(separator + 1));
    if (!isHeader(header) || header.id !== id || !isObject(data) || data.version !== 1
      || !Array.isArray(data.context) || !data.context.every(isMessage)
      || !Array.isArray(data.turns) || !data.turns.every(isTurn)) {
      throw new Error("повреждённая или неподдерживаемая сессия");
    }
    const turns: SessionTurn[] = data.turns.map((turn: SessionTurn) => turn.state === "running"
      ? { ...turn, state: "interrupted", note: "Прервано закрытием терминала" }
      : turn);
    const session: SavedSession = { ...header, version: 1, context: data.context, turns };
    if (stat.size <= 1024n * 1024n) {
      if (this.cache.size === 2) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(file, { signature, session });
    }
    return this.sessionCopy(session);
  }

  private sessionCopy(session: SavedSession): SavedSession {
    // The recorder appends new turns, never edits completed events.
    return { ...session, context: [...session.context], turns: [...session.turns] };
  }

  save(workspace: string, session: SavedSession, secrets: readonly string[]): void {
    const file = this.recordPath(workspace, session.id, ".json");
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const header = {
      id: session.id, title: redactSessionText(session.title, secrets), updated: Date.now(),
      revision: session.revision + 1,
    };
    const textFields = new Set(["content", "arguments", "prompt", "resumePrompt", "text", "result", "webEvidence", "note", "error"]);
    const body = JSON.stringify({ version: 1, context: session.context.map(withoutImages), turns: session.turns },
      (key, value: unknown) => typeof value === "string" && textFields.has(key) ? redactSessionText(value, secrets) : value,
    );
    const content = JSON.stringify(header) + "\n" + body;
    if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw new Error("достигнут лимит истории сессии (16 МБ)");
    this.withLock(file, () => {
      const current = existsSync(file) ? this.readHeader(file).revision : 0;
      if (current !== session.revision) throw new Error("сессия изменена в другом окне или удалена");
      this.cache.delete(file);
      const temp = this.recordPath(workspace, session.id, ".tmp");
      try {
        writeFileSync(temp, content, { mode: 0o600, flush: true });
        renameSync(temp, file);
      } finally {
        if (existsSync(temp)) unlinkSync(temp);
      }
      session.revision = header.revision;
      session.updated = header.updated;
    });
  }

  remove(workspace: string, id: string): void {
    const file = this.recordPath(workspace, id, ".json");
    this.withLock(file, () => unlinkSync(file));
    this.cache.delete(file);
  }

  private withLock(file: string, action: () => void): void {
    const lock = file + ".lock";
    let fd: number;
    try {
      fd = openSync(lock, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = Number(readFileSync(lock, "utf8"));
      if (!Number.isSafeInteger(owner) || owner <= 0) {
        if (Date.now() - lstatSync(lock).mtimeMs < 60_000) throw new Error("файл сессии занят");
        unlinkSync(lock);
        fd = openSync(lock, "wx", 0o600);
      } else {
        try {
          process.kill(owner, 0);
          throw new Error("файл сессии занят");
        } catch (probe) {
          if ((probe as NodeJS.ErrnoException).code !== "ESRCH") throw probe;
        }
        unlinkSync(lock);
        fd = openSync(lock, "wx", 0o600);
      }
    }
    try {
      writeFileSync(fd, String(process.pid));
      action();
    } finally {
      closeSync(fd);
      unlinkSync(lock);
    }
  }
}
