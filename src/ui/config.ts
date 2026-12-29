import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import {
  DEFAULT_URLS,
  normalizeBaseUrl,
  positiveInteger,
  sameServerOrigin,
} from "../llm/urls.ts";

type Env = Record<string, string | undefined>;
export interface HarnessConfig {
  backend?: string;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  contextTokens?: number;
  reasoningExpanded?: boolean;
  maxSteps?: number;
}

export interface ResolvedSettings extends HarnessConfig {
  backend: string;
  baseUrl: string;
  reasoningExpanded: boolean;
  baseUrlSource: "env" | "config" | "default";
  contextDisabled?: boolean;
}

export function configPath(env: Env = process.env): string {
  return (
    env.HARNESS_CONFIG ||
    path.join(
      env.HARNESS_CONFIG_DIR || path.join(homedir(), ".harness"),
      "config.json",
    )
  );
}

export function loadConfig(env: Env = process.env): HarnessConfig {
  const file = configPath(env);
  try {
    const data = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw new Error();
    for (const key of ["backend", "baseUrl", "model", "apiKey"]) {
      if (key in data && typeof data[key] !== "string") throw new Error();
    }
    if (
      "reasoningExpanded" in data &&
      typeof data.reasoningExpanded !== "boolean"
    )
      throw new Error();
    for (const key of ["maxSteps", "contextTokens"]) {
      if (key in data && (!Number.isSafeInteger(data[key]) || data[key] <= 0))
        throw new Error();
    }
    if (data.baseUrl) normalizeBaseUrl(data.baseUrl);
    return data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(
      `Не удалось прочитать настройки: ${file}. Проверьте JSON и права доступа.`,
    );
  }
}

export function saveConfig(cfg: HarnessConfig, env: Env = process.env): void {
  const file = configPath(env);
  const tmp = `${file}.${randomUUID()}.tmp`;
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function resolveSettings(
  cfg: HarnessConfig,
  env: Env = process.env,
): ResolvedSettings {
  const backend = (
    env.HARNESS_PROVIDER ||
    cfg.backend ||
    "lmstudio"
  ).toLowerCase();
  const savedUrl =
    cfg.baseUrl ||
    DEFAULT_URLS[cfg.backend || "lmstudio"] ||
    DEFAULT_URLS.openai!;
  const baseUrl = normalizeBaseUrl(
    env.HARNESS_BASE_URL ||
      cfg.baseUrl ||
      DEFAULT_URLS[backend] ||
      DEFAULT_URLS.openai!,
  );
  return {
    backend,
    baseUrl,
    baseUrlSource: env.HARNESS_BASE_URL
      ? "env"
      : cfg.baseUrl
        ? "config"
        : "default",
    model: env.HARNESS_MODEL ?? cfg.model,
    apiKey:
      env.HARNESS_API_KEY ??
      (sameServerOrigin(savedUrl, baseUrl) ? cfg.apiKey : undefined),
    contextDisabled: env.HARNESS_CTX === "0",
    contextTokens:
      env.HARNESS_CTX === "0"
        ? undefined
        : positiveInteger(env.HARNESS_CTX || cfg.contextTokens, "HARNESS_CTX"),
    maxSteps: positiveInteger(
      env.HARNESS_MAX_STEPS || cfg.maxSteps,
      "HARNESS_MAX_STEPS",
    ),
    reasoningExpanded: cfg.reasoningExpanded === true,
  };
}

export function applySettingsToEnv(s: ResolvedSettings, env: Env): void {
  for (const [k, v] of Object.entries({
    HARNESS_PROVIDER: s.backend,
    HARNESS_BASE_URL: s.baseUrl,
    HARNESS_MODEL: s.model,
    HARNESS_API_KEY: s.apiKey,
    HARNESS_CTX: s.contextDisabled ? "0" : s.contextTokens,
    HARNESS_MAX_STEPS: s.maxSteps,
  })) {
    if (v === undefined) delete env[k];
    else env[k] = String(v);
  }
}
