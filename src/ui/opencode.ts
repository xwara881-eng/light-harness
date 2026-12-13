// Импорт конфигурации провайдеров из проектного opencode.json (пункт 8).
// OpenCode (sst) хранит провайдеры в ключе "provider" (реже "providers"):
//   { "provider": { "<id>": { "npm": "...", "options": { "baseURL", "apiKey" },
//                             "models": { "<id>": { ... } } } } }
// apiKey может быть литералом или ссылкой "{env:VAR}". Импорт переносит
// baseUrl / apiKey / первую модель в ProviderConfig харнесса. Протокол и
// остальные опции (reasoning_effort, store, лимиты) пользователь задаёт сам —
// по умолчанию действует chat (обратная совместимость, пункт 9).

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ProviderConfig } from "./config.ts";

export interface OpenCodeImportResult {
  providers: Record<string, ProviderConfig>;
  /** Провайдер, который предлагается сделать активным (первый в файле). */
  active?: string;
  /** Нефатальные замечания разбора. */
  warnings: string[];
}

interface OpenCodeProviderEntry {
  npm?: string;
  name?: string;
  options?: Record<string, unknown>;
  models?: Record<string, unknown>;
}

/** Ищет opencode.json в cwd и, поднимаясь вверх, до корня диска. */
export function findOpenCodeConfig(startDir: string = process.cwd()): string | null {
  let dir = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(dir, "opencode.json");
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null; // дошли до корня диска
    dir = parent;
  }
}

/** Разворачивает ссылку "{env:VAR}" OpenCode; если переменной нет — undefined. */
function resolveEnvRef(value: unknown, env: Record<string, string | undefined>): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const m = /^\{env:([A-Za-z0-9_]+)\}$/.exec(value.trim());
  if (m) return env[m[1]] || undefined;
  return value;
}

/** Первое непустое строковое поле из candidates (разные имена полей OpenCode). */
function firstString(source: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = source?.[k];
    if (typeof v === "string" && v) return v;
  }
  return undefined;
}

/** Разбирает opencode.json → набор ProviderConfig харнесса. */
export function importOpenCodeProviders(
  configPath: string,
  env: Record<string, string | undefined> = process.env,
): OpenCodeImportResult {
  const warnings: string[] = [];
  let parsed: {
    provider?: Record<string, OpenCodeProviderEntry>;
    providers?: Record<string, OpenCodeProviderEntry>;
  };
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8")) as typeof parsed;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { providers: {}, warnings: [`не удалось прочитать ${configPath}: ${msg}`] };
  }
  const entries = parsed.provider ?? parsed.providers ?? {};
  const providers: Record<string, ProviderConfig> = {};
  let active: string | undefined;
  for (const [name, entry] of Object.entries(entries)) {
    const options = (entry?.options ?? {}) as Record<string, unknown>;
    const baseUrl = firstString(options, ["baseURL", "baseUrl", "base_url"]);
    const apiKey = resolveEnvRef(options.apiKey ?? options.api_key ?? options.key, env);
    const modelKeys = Object.keys(entry?.models ?? {});
    const model = modelKeys[0] ?? firstString(options, ["model", "defaultModel", "default_model"]);
    if (!baseUrl && !apiKey && !model) {
      warnings.push(`провайдер «${name}»: не найдено baseUrl/apiKey/model — пропущен`);
      continue;
    }
    const cfg: ProviderConfig = {};
    if (baseUrl) cfg.baseUrl = baseUrl;
    if (apiKey) cfg.apiKey = apiKey;
    if (model) cfg.model = model;
    providers[name] = cfg;
    if (!active) active = name;
  }
  return { providers, active, warnings };
}

/** Удобная обёртка: найти opencode.json и импортировать; null — файл не найден. */
export function importOpenCodeFromProject(
  startDir: string = process.cwd(),
  env: Record<string, string | undefined> = process.env,
): (OpenCodeImportResult & { configPath: string }) | null {
  const configPath = findOpenCodeConfig(startDir);
  if (!configPath) return null;
  return { ...importOpenCodeProviders(configPath, env), configPath };
}