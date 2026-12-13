import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadStrataApiKey, STRATA_HINT } from "../src/llm/strata.ts";

function stateFile(json: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-strata-"));
  const file = path.join(dir, "state.json");
  writeFileSync(file, json, "utf8");
  return file;
}

test("ключ достаётся из serving.apiKey", () => {
  const file = stateFile(
    JSON.stringify({ serving: { apiKey: "sk-strata-123" }, other: true }),
  );
  assert.equal(loadStrataApiKey(file), "sk-strata-123");
});

test("нет файла — null, без исключения", () => {
  assert.equal(
    loadStrataApiKey(path.join(tmpdir(), "нет-такого-state.json")),
    null,
  );
});

test("битый JSON или пустой ключ — null", () => {
  assert.equal(loadStrataApiKey(stateFile("{ сломано")), null);
  assert.equal(
    loadStrataApiKey(stateFile(JSON.stringify({ serving: { apiKey: "" } }))),
    null,
  );
  assert.equal(loadStrataApiKey(stateFile(JSON.stringify({}))), null);
});

test("подсказка упоминает strata launch и путь к ключу", () => {
  assert.match(STRATA_HINT, /strata launch/);
  assert.match(STRATA_HINT, /\.strata/);
});
