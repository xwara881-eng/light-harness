import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { findOpenCodeConfig, importOpenCodeProviders } from "../src/ui/opencode.ts";

test("opencode: импорт provider из opencode.json (пункт 8)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "oc-"));
  try {
    const file = path.join(dir, "opencode.json");
    writeFileSync(
      file,
      JSON.stringify({
        provider: {
          openai: {
            npm: "@ai-sdk/openai",
            options: { baseURL: "https://api.openai.com/v1", apiKey: "sk-literal" },
            models: { "gpt-4o": {} },
          },
          myproxy: {
            options: { baseURL: "http://127.0.0.1:8080/v1", apiKey: "{env:MY_KEY}" },
            models: { "local-model": {} },
          },
        },
      }),
    );
    const res = importOpenCodeProviders(file, { MY_KEY: "from-env" });
    assert.equal(res.active, "openai", "первый провайдер — активный");
    assert.equal(res.providers.openai.baseUrl, "https://api.openai.com/v1");
    assert.equal(res.providers.openai.apiKey, "sk-literal");
    assert.equal(res.providers.openai.model, "gpt-4o");
    assert.equal(res.providers.myproxy.apiKey, "from-env", "{env:VAR} развёрнут из окружения");
    assert.equal(res.providers.myproxy.model, "local-model");
    assert.deepEqual(res.warnings, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("opencode: {env:VAR} без переменной — ключ не импортируется", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "oc-"));
  try {
    const file = path.join(dir, "opencode.json");
    writeFileSync(
      file,
      JSON.stringify({ provider: { p: { options: { baseURL: "http://x/v1", apiKey: "{env:MISSING}" }, models: { m: {} } } } }),
    );
    const res = importOpenCodeProviders(file, {});
    assert.equal(res.providers.p.apiKey, undefined, "нет переменной — нет ключа (без утечки плейсхолдера)");
    assert.equal(res.providers.p.baseUrl, "http://x/v1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("opencode: провайдер без baseUrl/apiKey/model — пропущен с предупреждением", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "oc-"));
  try {
    const file = path.join(dir, "opencode.json");
    writeFileSync(file, JSON.stringify({ provider: { empty: { options: {} } } }));
    const res = importOpenCodeProviders(file, {});
    assert.deepEqual(res.providers, {});
    assert.equal(res.warnings.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("opencode: findOpenCodeConfig поднимается от вложенного каталога", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "oc-"));
  try {
    writeFileSync(path.join(dir, "opencode.json"), "{}");
    const nested = path.join(dir, "a", "b");
    mkdirSync(nested, { recursive: true });
    assert.equal(findOpenCodeConfig(nested), path.join(dir, "opencode.json"));
    assert.equal(findOpenCodeConfig(dir), path.join(dir, "opencode.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});