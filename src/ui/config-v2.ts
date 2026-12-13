// F05: Версионированная конфигурация Light Harness 1.0.
// Поддержка миграции из Legacy (~/.harness/config.json) в новый формат.
// Раздельное хранение глобальных настроек, workspace-настроек и сессий.

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { HarnessConfig, ProviderConfig } from "./config.ts";

/** Версия схемы конфигурации. */
export const CONFIG_VERSION = 2;

/** Корневая структура конфигурации 1.0. */
export interface HarnessConfigV2 {
  /** Версия схемы (для миграции). */
  version: number;
  /** Глобальные настройки (провайдеры, модель, опции). */
  global: GlobalSettings;
  /** Workspace-настройки (привязаны к пути). */
  workspaces: Record<string, WorkspaceSettings>;
  /** Активный workspace (если задан). */
  activeWorkspace?: string;
}

/** Глобальные настройки. */
export interface GlobalSettings {
  /** Активный провайдер (имя из providers). */
  activeProvider?: string;
  /** Именованные провайдеры. */
  providers: Record<string, ProviderConfig>;
  /** Настройки по умолчанию для новых workspace. */
  defaults: ProviderConfig & {
    maxSteps?: number;
    reasoningExpanded?: boolean;
  };
}

/** Workspace-настройки. */
export interface WorkspaceSettings {
  /** Путь к workspace (абсолютный). */
  path: string;
  /** Переопределения глобальных настроек для этого workspace. */
  overrides?: Partial<ProviderConfig>;
  /** История сессий этого workspace. */
  sessions?: SessionRecord[];
}

/** Запись о сессии (для восстановления). */
export interface SessionRecord {
  id: string;
  createdAt: number;
  lastActivity: number;
  /** Краткое имя сессии (первые слова запроса). */
  title?: string;
}

/** Путь к конфигу 1.0: ~/.light-harness/config.json. */
export function configPathV2(env: Record<string, string | undefined> = process.env): string {
  if (env["LIGHT_HARNESS_CONFIG"]) return env["LIGHT_HARNESS_CONFIG"];
  if (env["LIGHT_HARNESS_CONFIG_DIR"]) return path.join(env["LIGHT_HARNESS_CONFIG_DIR"], "config.json");
  return path.join(homedir(), ".light-harness", "config.json");
}

/** Путь к Legacy-конфигу: ~/.harness/config.json. */
function legacyConfigPath(env: Record<string, string | undefined> = process.env): string {
  if (env["HARNESS_CONFIG"]) return env["HARNESS_CONFIG"];
  if (env["HARNESS_CONFIG_DIR"]) return path.join(env["HARNESS_CONFIG_DIR"], "config.json");
  return path.join(homedir(), ".harness", "config.json");
}

/** Загрузить конфигурацию 1.0 (с автоматической идемпотентной миграцией из Legacy). */
export function loadConfigV2(env: Record<string, string | undefined> = process.env): HarnessConfigV2 {
  // Автоматическая миграция (решение владельца 2026-12-12): если новой
  // конфигурации нет, а Legacy есть — создать новую, НЕ трогая исходную.
  // Идемпотентно: повторные вызовы ничего не меняют.
  ensureMigrated(env);
  const v2Path = configPathV2(env);
  
  // Пробуем загрузить конфигурацию 1.0
  if (existsSync(v2Path)) {
    try {
      const raw = readFileSync(v2Path, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw) as HarnessConfigV2;
      if (parsed.version === CONFIG_VERSION) {
        return parsed;
      }
      // Старая версия — мигрируем
      return migrateConfig(parsed, env);
    } catch {
      // Повреждённый файл — начинаем с чистого листа
    }
  }

  // Пробуем мигрировать из Legacy
  const legacyPath = legacyConfigPath(env);
  if (existsSync(legacyPath)) {
    try {
      const raw = readFileSync(legacyPath, "utf8").replace(/^\uFEFF/, "");
      const legacyCfg = JSON.parse(raw) as HarnessConfig;
      return migrateFromLegacy(legacyCfg, env);
    } catch {
      // Legacy-конфиг повреждён — начинаем с чистого листа
    }
  }

  // Чистый запуск: пустая конфигурация
  return {
    version: CONFIG_VERSION,
    global: {
      providers: {},
      defaults: {},
    },
    workspaces: {},
  };
}

/** Результат миграции. */
export interface MigrationResult {
  /** Была ли выполнена миграция (записан новый файл). */
  migrated: boolean;
  /** Причина: «exists» — новая конфигурация уже есть; «no-legacy» — Legacy отсутствует; «ok» — миграция выполнена. */
  reason: "exists" | "no-legacy" | "ok" | "legacy-unreadable";
  /** Путь исходной Legacy-конфигурации (если использовалась). */
  legacyPath?: string;
  /** Путь созданной/существующей новой конфигурации. */
  v2Path?: string;
}

/**
 * Идемпотентная автоматическая миграция Legacy → 1.0 (решение владельца
 * 2026-12-12):
 * - если новая конфигурация уже существует — НЕ перезаписываем (возврат
 *   «exists»); исходная новая конфигурация пользователя остаётся как есть;
 * - если её нет, а Legacy есть — создаём новую из Legacy;
 * - исходная Legacy-конфигурация НЕ изменяется и НЕ удаляется; дополнительно
 *   сохраняется её копия в каталоге 1.0 (`config.json.legacy-backup`), если
 *   такой копии ещё нет (идемпотентно);
 * - повторные вызовы ничего не меняют.
 */
export function ensureMigrated(env: Record<string, string | undefined> = process.env): MigrationResult {
  const v2Path = configPathV2(env);
  const legacyPath = legacyConfigPath(env);

  // Новая конфигурация уже есть — миграция не нужна и запрещена.
  if (existsSync(v2Path)) {
    return { migrated: false, reason: "exists", v2Path };
  }
  // Legacy отсутствует — мигрировать нечего.
  if (!existsSync(legacyPath)) {
    return { migrated: false, reason: "no-legacy", v2Path };
  }

  let legacyCfg: HarnessConfig;
  try {
    const raw = readFileSync(legacyPath, "utf8").replace(/^\uFEFF/, "");
    legacyCfg = JSON.parse(raw) as HarnessConfig;
  } catch {
    return { migrated: false, reason: "legacy-unreadable", legacyPath, v2Path };
  }

  const migrated = migrateFromLegacy(legacyCfg, env);
  try {
    saveConfigV2(migrated, env);
  } catch {
    return { migrated: false, reason: "legacy-unreadable", legacyPath, v2Path };
  }

  // Сохраняем копию исходной конфигурации (не трогаем оригинал).
  try {
    const backupPath = path.join(path.dirname(v2Path), "config.json.legacy-backup");
    if (!existsSync(backupPath)) {
      writeFileSync(backupPath, readFileSync(legacyPath), "utf8");
    }
  } catch {
    // Копия — защита, а не требование: не считаем миграцию неудачной.
  }

  return { migrated: true, reason: "ok", legacyPath, v2Path };
}

/** Сохранить конфигурацию 1.0 (атомарно: запись во временный файл + rename). */
export function saveConfigV2(cfg: HarnessConfigV2, env: Record<string, string | undefined> = process.env): void {
  const configPath = configPathV2(env);
  const dir = path.dirname(configPath);
  mkdirSync(dir, { recursive: true });

  // Атомарная запись: сначала во временный файл, потом rename
  const tempPath = `${configPath}.tmp.${Date.now()}`;
  try {
    writeFileSync(tempPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
    renameSync(tempPath, configPath);
  } catch (err) {
    // Не удалось записать — удаляем временный файл, если он создался
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {
      // Игнорируем ошибку удаления
    }
    throw err;
  }
}

/** Миграция из Legacy-конфигурации в формат 1.0. */
function migrateFromLegacy(legacy: HarnessConfig, env: Record<string, string | undefined>): HarnessConfigV2 {
  const providers: Record<string, ProviderConfig> = {};
  
  // Мигрируем multi-provider (если был)
  if (legacy.providers) {
    for (const [name, prov] of Object.entries(legacy.providers)) {
      providers[name] = { ...prov };
    }
  }

  // Мигрируем плоские поля в провайдера "default"
  const defaultProvider: ProviderConfig = {};
  if (legacy.baseUrl) defaultProvider.baseUrl = legacy.baseUrl;
  if (legacy.model) defaultProvider.model = legacy.model;
  if (legacy.apiKey) defaultProvider.apiKey = legacy.apiKey;
  if (legacy.contextTokens !== undefined) defaultProvider.contextTokens = legacy.contextTokens;
  if (legacy.protocol) defaultProvider.protocol = legacy.protocol;
  if (legacy.reasoningEffort) defaultProvider.reasoningEffort = legacy.reasoningEffort;
  if (legacy.store !== undefined) defaultProvider.store = legacy.store;
  if (legacy.maxOutputTokens !== undefined) defaultProvider.maxOutputTokens = legacy.maxOutputTokens;

  // Если есть плоские поля и нет providers — создаём "default"
  if (Object.keys(defaultProvider).length > 0 && Object.keys(providers).length === 0) {
    providers["default"] = defaultProvider;
  }

  return {
    version: CONFIG_VERSION,
    global: {
      activeProvider: legacy.activeProvider ?? (Object.keys(providers).length > 0 ? "default" : undefined),
      providers,
      defaults: {
        maxSteps: legacy.maxSteps,
        reasoningExpanded: legacy.reasoningExpanded,
      },
    },
    workspaces: {},
    // Не мигрируем activeWorkspace — пользователь выберет его заново
  };
}

/** Миграция из старой версии конфигурации 1.0 в текущую. */
function migrateConfig(oldCfg: any, env: Record<string, string | undefined>): HarnessConfigV2 {
  // Пока что единственная старая версия — это версия без поля version
  // В будущем здесь будут цепочки миграций v1 → v2 → v3 и т.д.
  
  if (!oldCfg.version) {
    // Самая старая форма: плоские поля как в Legacy
    return migrateFromLegacy(oldCfg as HarnessConfig, env);
  }

  // Если версия совпадает — возвращаем как есть
  if (oldCfg.version === CONFIG_VERSION) {
    return oldCfg as HarnessConfigV2;
  }

  // Неизвестная версия — начинаем с чистого листа
  return {
    version: CONFIG_VERSION,
    global: {
      providers: {},
      defaults: {},
    },
    workspaces: {},
  };
}

/** Получить настройки для текущего workspace. */
export function getWorkspaceSettings(cfg: HarnessConfigV2, workspacePath: string): WorkspaceSettings | undefined {
  return cfg.workspaces[workspacePath];
}

/** Установить настройки для workspace. */
export function setWorkspaceSettings(
  cfg: HarnessConfigV2,
  workspacePath: string,
  settings: WorkspaceSettings,
): void {
  cfg.workspaces[workspacePath] = settings;
}

/** Добавить запись о сессии в workspace. */
export function addSessionRecord(cfg: HarnessConfigV2, workspacePath: string, record: SessionRecord): void {
  const ws = cfg.workspaces[workspacePath];
  if (!ws) return;
  
  if (!ws.sessions) ws.sessions = [];
  ws.sessions.push(record);
  
  // Ограничиваем историю сессий (максимум 50 на workspace)
  if (ws.sessions.length > 50) {
    ws.sessions = ws.sessions.slice(-50);
  }
}

/** Получить активный провайдер из глобальных настроек. */
export function getActiveProvider(cfg: HarnessConfigV2): ProviderConfig | undefined {
  const name = cfg.global.activeProvider;
  if (!name) return undefined;
  return cfg.global.providers[name];
}

/** Установить активного провайдера. */
export function setActiveProvider(cfg: HarnessConfigV2, name: string): void {
  cfg.global.activeProvider = name;
}