// F05: Тесты версионированной конфигурации и миграции (config-v2).

import { test } from "node:test";
import assert from "node:assert";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  loadConfigV2,
  saveConfigV2,
  configPathV2,
  ensureMigrated,
  CONFIG_VERSION,
  getActiveProvider,
  setActiveProvider,
  addSessionRecord,
} from "../src/ui/config-v2.ts";
import type { HarnessConfig } from "../src/ui/config.ts";

test("config-v2: чистый запуск (нет конфигурации)", () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), "lh-config-"));
  // Изолируем от реальной конфигурации: указываем на пустую директорию
  // и переопределяем Legacy-путь на несуществующий файл
  const env = {
    LIGHT_HARNESS_CONFIG_DIR: tempDir,
    HARNESS_CONFIG: path.join(tempDir, "nonexistent-legacy.json"),
  };

  const cfg = loadConfigV2(env);
  assert.strictEqual(cfg.version, CONFIG_VERSION);
  assert.deepStrictEqual(cfg.global.providers, {});
  assert.deepStrictEqual(cfg.workspaces, {});
});

test("config-v2: сохранение и загрузка", () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), "lh-config-"));
  const env = { LIGHT_HARNESS_CONFIG_DIR: tempDir };

  const cfg = {
    version: CONFIG_VERSION,
    global: {
      activeProvider: "test",
      providers: {
        test: { baseUrl: "http://localhost:1234/v1", model: "test-model" },
      },
      defaults: { maxSteps: 10 },
    },
    workspaces: {},
  };

  saveConfigV2(cfg, env);
  const loaded = loadConfigV2(env);

  assert.strictEqual(loaded.version, CONFIG_VERSION);
  assert.strictEqual(loaded.global.activeProvider, "test");
  assert.strictEqual(loaded.global.providers["test"].model, "test-model");
});

test("config-v2: миграция из Legacy (плоские поля)", () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), "lh-config-"));
  const legacyPath = path.join(tempDir, "legacy-config.json");
  const env = {
    LIGHT_HARNESS_CONFIG_DIR: tempDir,
    HARNESS_CONFIG: legacyPath,
  };

  // Создаём Legacy-конфигурацию
  const legacyCfg: HarnessConfig = {
    backend: "lmstudio",
    baseUrl: "http://127.0.0.1:1234/v1",
    model: "qwen3.5-2b",
    contextTokens: 4096,
    maxSteps: 12,
  };
  writeFileSync(legacyPath, JSON.stringify(legacyCfg), "utf8");

  const cfg = loadConfigV2(env);
  assert.strictEqual(cfg.version, CONFIG_VERSION);
  assert.ok(cfg.global.providers["default"]);
  assert.strictEqual(cfg.global.providers["default"].baseUrl, "http://127.0.0.1:1234/v1");
  assert.strictEqual(cfg.global.providers["default"].model, "qwen3.5-2b");
  assert.strictEqual(cfg.global.defaults.maxSteps, 12);
});

test("config-v2: миграция из Legacy (multi-provider)", () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), "lh-config-"));
  const legacyPath = path.join(tempDir, "legacy-config.json");
  const env = {
    LIGHT_HARNESS_CONFIG_DIR: tempDir,
    HARNESS_CONFIG: legacyPath,
  };

  const legacyCfg: HarnessConfig = {
    backend: "openai",
    activeProvider: "cloud",
    providers: {
      local: { baseUrl: "http://localhost:1234/v1", model: "local-model" },
      cloud: { baseUrl: "https://api.openai.com/v1", model: "gpt-4" },
    },
  };
  writeFileSync(legacyPath, JSON.stringify(legacyCfg), "utf8");

  const cfg = loadConfigV2(env);
  assert.strictEqual(cfg.version, CONFIG_VERSION);
  assert.strictEqual(cfg.global.activeProvider, "cloud");
  assert.ok(cfg.global.providers["local"]);
  assert.ok(cfg.global.providers["cloud"]);
  assert.strictEqual(cfg.global.providers["cloud"].model, "gpt-4");
});

test("config-v2: активный провайдер", () => {
  const cfg = {
    version: CONFIG_VERSION,
    global: {
      activeProvider: "provider1",
      providers: {
        provider1: { baseUrl: "http://localhost:1234/v1" },
        provider2: { baseUrl: "http://localhost:8080/v1" },
      },
      defaults: {},
    },
    workspaces: {},
  };

  const active = getActiveProvider(cfg);
  assert.ok(active);
  assert.strictEqual(active.baseUrl, "http://localhost:1234/v1");

  setActiveProvider(cfg, "provider2");
  const newActive = getActiveProvider(cfg);
  assert.ok(newActive);
  assert.strictEqual(newActive.baseUrl, "http://localhost:8080/v1");
});

test("config-v2: запись сессии в workspace", () => {
  const cfg = {
    version: CONFIG_VERSION,
    global: { providers: {}, defaults: {} },
    workspaces: {
      "/home/user/project": {
        path: "/home/user/project",
        sessions: [],
      },
    },
  };

  addSessionRecord(cfg, "/home/user/project", {
    id: "session_123",
    createdAt: Date.now(),
    lastActivity: Date.now(),
    title: "Тестовая сессия",
  });

  const ws = cfg.workspaces["/home/user/project"];
  assert.ok(ws.sessions);
  assert.strictEqual(ws.sessions.length, 1);
  assert.strictEqual(ws.sessions[0].id, "session_123");
});

test("config-v2: ограничение истории сессий (максимум 50)", () => {
  const cfg = {
    version: CONFIG_VERSION,
    global: { providers: {}, defaults: {} },
    workspaces: {
      "/test": { path: "/test", sessions: [] },
    },
  };

  // Добавляем 60 сессий
  for (let i = 0; i < 60; i++) {
    addSessionRecord(cfg, "/test", {
      id: `session_${i}`,
      createdAt: Date.now(),
      lastActivity: Date.now(),
    });
  }

  const ws = cfg.workspaces["/test"];
  assert.strictEqual(ws.sessions.length, 50);
  // Должны остаться последние 50: session_10 .. session_59
  assert.strictEqual(ws.sessions[0].id, "session_10");
});

test("config-v2: атомарная запись (временный файл + rename)", () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), "lh-config-"));
  const env = { LIGHT_HARNESS_CONFIG_DIR: tempDir };

  const cfg = {
    version: CONFIG_VERSION,
    global: { providers: {}, defaults: {} },
    workspaces: {},
  };

  saveConfigV2(cfg, env);
  const configPath = configPathV2(env);
  assert.ok(existsSync(configPath));

  // Проверяем, что временных файлов не осталось
  const files = readdirSync(tempDir);
  const tempFiles = files.filter((f: string) => f.includes(".tmp."));
  assert.strictEqual(tempFiles.length, 0);
});

test("config-v2: повреждённый файл — чистый запуск", () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), "lh-config-"));
  const configPath = configPathV2({ LIGHT_HARNESS_CONFIG_DIR: tempDir });
  const env = { LIGHT_HARNESS_CONFIG_DIR: tempDir };

  // Создаём повреждённый файл
  writeFileSync(configPath, "{ invalid json", "utf8");

  const cfg = loadConfigV2(env);
  // Должна загрузиться чистая конфигурация, а не упасть
  assert.strictEqual(cfg.version, CONFIG_VERSION);
});

test("config-v2: BOM в файле — корректная загрузка", () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), "lh-config-"));
  const configPath = configPathV2({ LIGHT_HARNESS_CONFIG_DIR: tempDir });
  const env = { LIGHT_HARNESS_CONFIG_DIR: tempDir };

  const cfg = {
    version: CONFIG_VERSION,
    global: { providers: {}, defaults: {} },
    workspaces: {},
  };

  // Записываем с BOM (как делает Windows PowerShell)
  writeFileSync(configPath, "\uFEFF" + JSON.stringify(cfg), "utf8");

  const loaded = loadConfigV2(env);
  assert.strictEqual(loaded.version, CONFIG_VERSION);
});

// === Идемпотентная автоматическая миграция (решение владельца 2026-12-12) ===

test("миграция: выполняется один раз, исходная конфигурация сохраняется", () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), "lh-migrate-"));
  const legacyPath = path.join(tempDir, "legacy-config.json");
  const env = {
    LIGHT_HARNESS_CONFIG_DIR: tempDir,
    HARNESS_CONFIG: legacyPath,
  };

  const legacyCfg: HarnessConfig = {
    backend: "lmstudio",
    baseUrl: "http://127.0.0.1:1234/v1",
    model: "qwen3.5-2b",
    apiKey: "secret-key",
  };
  const legacyBefore = JSON.stringify(legacyCfg);
  writeFileSync(legacyPath, legacyBefore, "utf8");

  // Первая миграция: создаёт новую конфигурацию
  const res1 = ensureMigrated(env);
  assert.strictEqual(res1.migrated, true);
  assert.strictEqual(res1.reason, "ok");

  const v2Path = configPathV2(env);
  assert.ok(existsSync(v2Path), "новая конфигурация должна быть создана");

  // Исходная Legacy-конфигурация НЕ изменяется
  assert.strictEqual(readFileSync(legacyPath, "utf8"), legacyBefore, "исходная конфигурация должна сохраниться без изменений");

  // Копия исходной конфигурации сохранена в каталоге 1.0
  const backupPath = path.join(tempDir, "config.json.legacy-backup");
  assert.ok(existsSync(backupPath), "копия исходной конфигурации должна сохраниться");
  assert.strictEqual(readFileSync(backupPath, "utf8"), legacyBefore);
});

test("миграция: идемпотентна — повторный вызов ничего не меняет", () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), "lh-migrate-"));
  const legacyPath = path.join(tempDir, "legacy-config.json");
  const env = {
    LIGHT_HARNESS_CONFIG_DIR: tempDir,
    HARNESS_CONFIG: legacyPath,
  };

  writeFileSync(legacyPath, JSON.stringify({ baseUrl: "http://localhost:1234/v1", model: "m1" }), "utf8");

  ensureMigrated(env);
  const v2Path = configPathV2(env);
  const v2AfterFirst = readFileSync(v2Path, "utf8");
  const legacyAfterFirst = readFileSync(legacyPath, "utf8");

  // Повторные вызовы: «exists», файлы не меняются
  const res2 = ensureMigrated(env);
  assert.strictEqual(res2.migrated, false);
  assert.strictEqual(res2.reason, "exists");
  assert.strictEqual(readFileSync(v2Path, "utf8"), v2AfterFirst, "новая конфигурация не должна перезаписываться");
  assert.strictEqual(readFileSync(legacyPath, "utf8"), legacyAfterFirst, "Legacy-конфигурация не должна изменяться");

  // И третий раз — тоже
  const res3 = ensureMigrated(env);
  assert.strictEqual(res3.reason, "exists");
});

test("миграция: существующая новая конфигурация НЕ перезаписывается", () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), "lh-migrate-"));
  const legacyPath = path.join(tempDir, "legacy-config.json");
  const env = {
    LIGHT_HARNESS_CONFIG_DIR: tempDir,
    HARNESS_CONFIG: legacyPath,
  };

  // Новая конфигурация уже существует (пользователь её изменил)
  const existingV2 = {
    version: CONFIG_VERSION,
    global: {
      activeProvider: "mine",
      providers: { mine: { baseUrl: "http://my-server/v1", model: "my-model" } },
      defaults: {},
    },
    workspaces: {},
  };
  const v2Path = configPathV2(env);
  writeFileSync(v2Path, JSON.stringify(existingV2), "utf8");

  // Legacy тоже есть — но миграция не должна трогать существующую новую
  writeFileSync(legacyPath, JSON.stringify({ baseUrl: "http://legacy/v1", model: "legacy-model" }), "utf8");

  const res = ensureMigrated(env);
  assert.strictEqual(res.migrated, false);
  assert.strictEqual(res.reason, "exists");

  // Содержимое новой конфигурации не изменилось
  const after = JSON.parse(readFileSync(v2Path, "utf8"));
  assert.deepStrictEqual(after, existingV2);
});

test("миграция: без Legacy ничего не создаётся", () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), "lh-migrate-"));
  const env = {
    LIGHT_HARNESS_CONFIG_DIR: tempDir,
    HARNESS_CONFIG: path.join(tempDir, "nonexistent.json"),
  };

  const res = ensureMigrated(env);
  assert.strictEqual(res.migrated, false);
  assert.strictEqual(res.reason, "no-legacy");
  assert.strictEqual(existsSync(configPathV2(env)), false, "новая конфигурация не должна создаваться");
});

test("миграция: loadConfigV2 запускает миграцию автоматически и идемпотентно", () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), "lh-migrate-"));
  const legacyPath = path.join(tempDir, "legacy-config.json");
  const env = {
    LIGHT_HARNESS_CONFIG_DIR: tempDir,
    HARNESS_CONFIG: legacyPath,
  };

  writeFileSync(legacyPath, JSON.stringify({ baseUrl: "http://localhost:1234/v1", model: "auto-model" }), "utf8");

  // Первый loadConfigV2: мигрирует и сохраняет
  const cfg1 = loadConfigV2(env);
  assert.strictEqual(cfg1.global.providers["default"].model, "auto-model");
  assert.ok(existsSync(configPathV2(env)), "миграция должна сохраниться на диск");

  // Второй loadConfigV2: читает сохранённую, не мигрирует заново
  const cfg2 = loadConfigV2(env);
  assert.deepStrictEqual(cfg2, cfg1);
});