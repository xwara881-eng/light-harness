// Конфигурация 1.0: ~/.light-harness/preferences.json + переменные окружения.
// Хранит выбранный бэкенд (llama.cpp / lmstudio / openai-compatible), baseUrl,
// модель, опциональный ключ и окно контекста. Меняется командами /model,
// /set — без ручного редактирования файлов.
// Multi-provider (пункт 4): cfg.providers — именованные записи провайдеров,
// cfg.activeProvider — активный; приоритет env > providers[active] > плоские поля.

import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DEFAULT_AGENT_MODE, MAX_AGENT_STEPS, parseAgentMode, type AgentMode } from "../agent/modes.ts";
import { STRATA_URL } from "../llm/strata.ts";
import type { SearchProvider } from "../tools/web.ts";
import type { ConfirmMode, ToolRules } from "../confirm.ts";
import { resolveIconMode } from "./glyphs.ts";

/** Именованная запись провайдера (cfg.providers[name]). */
export interface ProviderConfig {
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  /** Окно контекста в токенах. */
  contextTokens?: number;
  /** chat-completions | responses | auto (легаси «chat» нормализуется при использовании). */
  protocol?: string;
  /** Responses API: усилие reasoning (low|medium|high). */
  reasoningEffort?: string;
  /** Responses API: store. */
  store?: boolean;
  /** Responses API: max_output_tokens. */
  maxOutputTokens?: number;
}

export interface HarnessConfig {
  mode?: AgentMode;
  confirmMode?: ConfirmMode;
  confirmRules?: Partial<ToolRules>;
  searchProvider?: SearchProvider;
  saveSessions?: boolean;
  /** llama.cpp | lmstudio | openai — выбор пользователя при первом запуске. */
  backend?: string;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  /** Окно контекста в токенах; undefined — спрашивать сервер или не ограничивать. */
  contextTokens?: number;
  /** Показывать reasoning раскрытым (команда /reasoning). */
  reasoningExpanded?: boolean;
  /** Лимит шагов агентного цикла; undefined — значение по умолчанию. */
  maxSteps?: number;
  /** chat-completions | responses | auto; undefined — «auto» (спецификация Responses API). */
  protocol?: string;
  /** Responses API: усилие reasoning. */
  reasoningEffort?: string;
  /** Responses API: store. */
  store?: boolean;
  /** Responses API: max_output_tokens. */
  maxOutputTokens?: number;
  /** User-Agent для провайдеров с gate по клиенту; env HARNESS_USER_AGENT приоритетнее. */
  userAgent?: string;
  /** Multi-provider: именованные записи; undefined — одиночный провайдер в плоских полях. */
  providers?: Record<string, ProviderConfig>;
  /** Имя активного провайдера: запись cfg.providers[activeProvider] приоритетнее плоских полей. */
  activeProvider?: string;
  /** Режим глифов: auto | nerd | ascii (env LIGHT_HARNESS_ICONS приоритетнее). */
  icons?: string;
  /** Этап 5 (N04): недавние папки workspace (MRU, абсолютные пути). */
  recentWorkspaces?: string[];
}

export function configPath(env: Record<string, string | undefined> = process.env): string {
  if (env["HARNESS_CONFIG"]) return env["HARNESS_CONFIG"];
  if (env["HARNESS_CONFIG_DIR"]) return path.join(env["HARNESS_CONFIG_DIR"], "config.json");
  return path.join(homedir(), ".light-harness", "preferences.json");
}

export function loadConfig(env: Record<string, string | undefined> = process.env): HarnessConfig {
  const p = configPath(env);
  if (!existsSync(p) && !env.HARNESS_CONFIG && !env.HARNESS_CONFIG_DIR) {
    return importLegacyPreferences(path.join(homedir(), ".harness", "config.json"), p);
  }
  return readConfig(p) ?? {};
}

function readConfig(p: string): HarnessConfig | undefined {
  try {
    // Некоторые инструменты пишут JSON с UTF-8 BOM (например Set-Content в Windows
    // PowerShell): JSON.parse на BOM падает, и конфиг молча превращался в дефолты.
    const raw = readFileSync(p, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as HarnessConfig;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function importLegacyPreferences(source: string, destination: string): HarnessConfig {
  if (existsSync(destination)) return readConfig(destination) ?? {};
  const legacy = readConfig(source);
  if (!legacy) return {};
  const { apiKey: _key, providers, ...rest } = legacy;
  const preferences: HarnessConfig = rest;
  if (providers) {
    preferences.providers = Object.fromEntries(Object.entries(providers).flatMap(([name, value]) => {
      if (!value || typeof value !== "object") return [];
      const { apiKey: _providerKey, ...profile } = value;
      return [[name, profile]];
    }));
  }
  try {
    writePreferences(destination, preferences, false);
  } catch {
    if (existsSync(destination)) return readConfig(destination) ?? preferences;
  }
  return preferences;
}

export function saveConfig(cfg: HarnessConfig, env: Record<string, string | undefined> = process.env): void {
  writePreferences(configPath(env), cfg, true);
}

function writePreferences(file: string, value: HarnessConfig, overwrite: boolean): void {
  const temp = `${file}.${randomUUID()}.tmp`;
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flush: true });
    if (overwrite) renameSync(temp, file);
    else linkSync(temp, file);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

/**
 * Итоговые настройки запуска: переменные окружения имеют приоритет над
 * конфигом (скрипты и live-тесты не должны зависеть от состояния ~/.harness).
 * Внутри конфига: активная запись providers[activeProvider] приоритетнее
 * плоских полей.
 */
export interface ResolvedSettings {
  mode: AgentMode;
  backend: string;
  baseUrl: string;
  model?: string;
  apiKey?: string;
  contextTokens?: number;
  reasoningExpanded: boolean;
  /** Лимит шагов агентного цикла (env HARNESS_MAX_STEPS приоритетнее). */
  maxSteps?: number;
  /** Источник baseUrl: env | config | default — для /status. */
  baseUrlSource: "env" | "config" | "default";
  /** chat-completions | responses | auto (спецификация Responses API). */
  protocol: string;
  /** Имя активного провайдера (multi-provider). */
  activeProvider?: string;
  /** Responses API: усилие reasoning. */
  reasoningEffort?: string;
  /** Responses API: store. */
  store?: boolean;
  /** Responses API: max_output_tokens. */
  maxOutputTokens?: number;
  /** User-Agent для провайдеров с gate по клиенту (env приоритетнее конфига). */
  userAgent?: string;
  /** Режим глифов интерфейса (U13). */
  icons: string;
}

/** Безопасное положительное целое из env/конфига. */
function positiveInteger(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  }
  if (typeof value !== "string" || !value.trim()) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  }
  if (typeof value !== "string" || !value.trim()) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

const DEFAULT_URLS: Record<string, string> = {
  lmstudio: "http://127.0.0.1:1234/v1",
  "llama.cpp": "http://127.0.0.1:8080/v1",
  ollama: "http://localhost:11434/v1",
  strata: STRATA_URL,
  openai: "http://127.0.0.1:8080/v1",
};

export function resolveSettings(
  cfg: HarnessConfig,
  env: Record<string, string | undefined> = process.env,
): ResolvedSettings {
  const providerEnv = env["HARNESS_PROVIDER"];
  const backend = providerEnv ?? cfg.backend ?? "lmstudio";
  const activeProvider = cfg.activeProvider;
  const prov: ProviderConfig | undefined = activeProvider ? cfg.providers?.[activeProvider] : undefined;
  const urlEnv = env["HARNESS_BASE_URL"];
  // Изоляция провайдеров (этап 5 final п.3): при активном профиле плоские
  // baseUrl/apiKey НЕ наследуются — иначе ключ провайдера A уходил бы на
  // сервер провайдера B (утечка между провайдерами). Дефолт — DEFAULT_URLS.
  const cfgUrl = prov ? prov.baseUrl : cfg.baseUrl;
  const baseUrl = urlEnv ?? cfgUrl ?? DEFAULT_URLS[backend] ?? DEFAULT_URLS["openai"];
  const baseUrlSource: ResolvedSettings["baseUrlSource"] = urlEnv
    ? "env"
    : cfgUrl
      ? "config"
      : "default";
  const ctxEnv = env["HARNESS_CTX"];
  const storeEnv = env["HARNESS_STORE"];
  const maxOutEnv = env["HARNESS_MAX_OUTPUT_TOKENS"];
  const contextTokens = nonNegativeInteger(ctxEnv) ?? nonNegativeInteger(prov?.contextTokens ?? cfg.contextTokens);
  const maxSteps = [env["HARNESS_MAX_STEPS"], cfg.maxSteps]
    .map(positiveInteger)
    .find((value) => value !== undefined && value <= MAX_AGENT_STEPS);
  const maxOutputTokens = positiveInteger(maxOutEnv) ?? positiveInteger(prov?.maxOutputTokens ?? cfg.maxOutputTokens);
  return {
    mode: parseAgentMode(env["HARNESS_MODE"]) ?? parseAgentMode(cfg.mode) ?? DEFAULT_AGENT_MODE,
    backend,
    baseUrl,
    model: env["HARNESS_MODEL"] ?? prov?.model ?? (prov ? undefined : cfg.model),
    // Ключ профиля изолирован: плоский cfg.apiKey не подмешивается (п.3).
    apiKey: env["HARNESS_API_KEY"] ?? (prov ? prov.apiKey : cfg.apiKey),
    contextTokens,
    reasoningExpanded: cfg.reasoningExpanded === true,
    maxSteps,
    baseUrlSource,
    // Протокол API (спецификация Responses API): undefined/пустое — «auto».
    protocol: env["HARNESS_PROTOCOL"] ?? prov?.protocol ?? cfg.protocol ?? "auto",
    activeProvider,
    reasoningEffort: env["HARNESS_REASONING_EFFORT"] ?? prov?.reasoningEffort ?? cfg.reasoningEffort,
    store: storeEnv !== undefined ? storeEnv === "1" : (prov?.store ?? cfg.store),
    maxOutputTokens,
    userAgent: env["HARNESS_USER_AGENT"] ?? cfg.userAgent,
    icons: resolveIconMode(env, cfg.icons),
  };
}

/** Настройки → переменные окружения (общий источник для ядра и интерфейса). */
export function applySettingsToEnv(s: ResolvedSettings, env: Record<string, string | undefined>): void {
  env["HARNESS_PROVIDER"] = s.backend;
  env["HARNESS_BASE_URL"] = s.baseUrl;
  if (s.model) env["HARNESS_MODEL"] = s.model;
  if (s.apiKey) env["HARNESS_API_KEY"] = s.apiKey;
  if (s.contextTokens !== undefined) env["HARNESS_CTX"] = String(s.contextTokens);
  else delete env["HARNESS_CTX"];
  if (s.maxSteps !== undefined) env["HARNESS_MAX_STEPS"] = String(s.maxSteps);
  else delete env["HARNESS_MAX_STEPS"];
  // Протокол и опции Responses API ядро (resolve.ts) читает из env.
  env["HARNESS_PROTOCOL"] = s.protocol;
  if (s.reasoningEffort) env["HARNESS_REASONING_EFFORT"] = s.reasoningEffort;
  if (s.store !== undefined) env["HARNESS_STORE"] = s.store ? "1" : "0";
  if (s.maxOutputTokens !== undefined) env["HARNESS_MAX_OUTPUT_TOKENS"] = String(s.maxOutputTokens);
  else delete env["HARNESS_MAX_OUTPUT_TOKENS"];
  if (s.userAgent) env["HARNESS_USER_AGENT"] = s.userAgent;
  env["LIGHT_HARNESS_ICONS"] = s.icons;
}
