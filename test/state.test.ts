// F03: Тесты единого состояния приложения (AppState).
// Проверяют переходы состояний, события и инварианты.

import { test } from "node:test";
import assert from "node:assert";
import { AppState } from "../src/ui/state.ts";
import type { ResolvedSettings, HarnessConfig } from "../src/ui/config.ts";

function makeSettings(): ResolvedSettings {
  return {
    backend: "lmstudio",
    baseUrl: "http://127.0.0.1:1234/v1",
    model: "qwen3.5-2b",
    contextTokens: 4096,
    reasoningExpanded: false,
    maxSteps: 12,
    baseUrlSource: "config",
    protocol: "auto",
  };
}

function makeConfig(): HarnessConfig {
  return {
    backend: "lmstudio",
    baseUrl: "http://127.0.0.1:1234/v1",
    model: "qwen3.5-2b",
    contextTokens: 4096,
  };
}

test("AppState: инициализация", () => {
  const settings = makeSettings();
  const config = makeConfig();
  const state = new AppState(settings, config);

  assert.strictEqual(state.getMode(), "chat");
  assert.strictEqual(state.getSessionState(), "idle");
  assert.strictEqual(state.isGenerating(), false);
  assert.strictEqual(state.canAcceptInput(), true);
  assert.strictEqual(state.canMutateProvider(), true);

  const session = state.getSession();
  assert.ok(session.id.startsWith("session_"));
  assert.strictEqual(session.workspace, process.cwd());
  assert.deepStrictEqual(session.history, []);
});

test("AppState: управление сессией", () => {
  const state = new AppState(makeSettings(), makeConfig());

  // Добавление в историю
  state.addToHistory("привет");
  state.addToHistory("пока");
  assert.strictEqual(state.getSession().history.length, 2);

  // Ограничение истории (максимум 100 записей)
  for (let i = 0; i < 150; i++) {
    state.addToHistory(`запрос ${i}`);
  }
  assert.strictEqual(state.getSession().history.length, 100);
  // После добавления 152 записей (2 + 150) остаётся последние 100: запросы 50..149
  assert.strictEqual(state.getSession().history[0], "запрос 50");

  // Сброс сессии
  state.resetSession();
  assert.deepStrictEqual(state.getSession().history, []);
  assert.strictEqual(state.getSessionState(), "idle");
});

test("AppState: переходы состояний генерации", () => {
  const state = new AppState(makeSettings(), makeConfig());

  // idle → generating
  state.startGeneration();
  assert.strictEqual(state.getSessionState(), "generating");
  assert.strictEqual(state.isGenerating(), true);
  assert.strictEqual(state.canAcceptInput(), false);
  assert.strictEqual(state.canMutateProvider(), false);

  // generating → confirming
  state.requestConfirm("run_shell", "echo test");
  assert.strictEqual(state.getSessionState(), "confirming");
  assert.strictEqual(state.isGenerating(), true);

  // confirming → generating (ответ пользователя)
  state.respondConfirm(true);
  assert.strictEqual(state.getSessionState(), "generating");

  // generating → idle
  state.endGeneration();
  assert.strictEqual(state.getSessionState(), "idle");
  assert.strictEqual(state.isGenerating(), false);
  assert.strictEqual(state.canAcceptInput(), true);
});

test("AppState: ошибка при старте генерации не в idle", () => {
  const state = new AppState(makeSettings(), makeConfig());

  state.startGeneration();
  assert.throws(() => state.startGeneration(), /нельзя начать генерацию/);
});

test("AppState: события состояния", () => {
  const state = new AppState(makeSettings(), makeConfig());
  const events: string[] = [];

  state.on((event) => {
    events.push(event.type);
  });

  state.startGeneration();
  assert.ok(events.includes("generation_start"));

  state.requestConfirm("run_shell", "ls");
  assert.ok(events.includes("confirm_request"));

  state.respondConfirm(true);
  assert.ok(events.includes("confirm_response"));

  state.endGeneration();
  assert.ok(events.includes("generation_end"));
});

test("AppState: отписка от событий", () => {
  const state = new AppState(makeSettings(), makeConfig());
  let count = 0;

  const unsubscribe = state.on(() => {
    count++;
  });

  state.startGeneration();
  assert.strictEqual(count, 1);

  unsubscribe();
  state.endGeneration();
  assert.strictEqual(count, 1); // не увеличилось после отписки
});

test("AppState: управление провайдером", () => {
  const state = new AppState(makeSettings(), makeConfig());

  // Смена модели
  state.setModel("new-model");
  assert.strictEqual(state.getProvider().model, "new-model");
  assert.strictEqual(state.getSettings().model, "new-model");

  // Смена провайдера
  state.setProvider("openai", { baseUrl: "https://api.openai.com/v1" });
  assert.strictEqual(state.getProvider().active, "openai");
  assert.ok(state.getProvider().providers["openai"]);
});

test("AppState: управление режимом", () => {
  const state = new AppState(makeSettings(), makeConfig());

  // chat → wizard
  state.setMode("wizard");
  assert.strictEqual(state.getMode(), "wizard");
  assert.strictEqual(state.getSessionState(), "wizard");

  // wizard → chat
  state.setMode("chat");
  assert.strictEqual(state.getMode(), "chat");
  assert.strictEqual(state.getSessionState(), "idle");
});

test("AppState: обработка событий агента", () => {
  const state = new AppState(makeSettings(), makeConfig());

  state.startGeneration();

  // Событие step
  state.handleAgentEvent({ type: "step", n: 1 });
  assert.strictEqual(state.getGeneration().step, 1);

  // Событие text_delta
  state.handleAgentEvent({ type: "text_delta", text: "привет" });
  state.handleAgentEvent({ type: "text_delta", text: ", мир" });
  assert.strictEqual(state.getGeneration().streamedText, "привет, мир");

  // Событие tool_call (сбрасывает streamedText)
  state.handleAgentEvent({ type: "tool_call", id: "1", name: "read_file", arguments: "{}" });
  assert.strictEqual(state.getGeneration().toolCalls, 1);
  assert.strictEqual(state.getGeneration().streamedText, "");

  // Событие usage
  state.handleAgentEvent({
    type: "usage",
    promptTokens: 100,
    completionTokens: 50,
    elapsedMs: 1000,
  });
  const usage = state.getGeneration().lastUsage;
  assert.strictEqual(usage?.promptTokens, 100);
  assert.strictEqual(usage?.completionTokens, 50);
  assert.strictEqual(usage?.elapsedMs, 1000);

  state.endGeneration();
});

test("AppState: обновление настроек", () => {
  const state = new AppState(makeSettings(), makeConfig());

  state.updateSettings({
    model: "updated-model",
    baseUrl: "http://new-server/v1",
    contextTokens: 8192,
  });

  assert.strictEqual(state.getSettings().model, "updated-model");
  assert.strictEqual(state.getSettings().baseUrl, "http://new-server/v1");
  assert.strictEqual(state.getSettings().contextTokens, 8192);
  assert.strictEqual(state.getProvider().model, "updated-model");
  assert.strictEqual(state.getProvider().baseUrl, "http://new-server/v1");
});

test("AppState: инвариант — ровно один активный send()", () => {
  const state = new AppState(makeSettings(), makeConfig());

  // Попытка начать генерацию дважды — вторая должна упасть
  state.startGeneration();
  assert.throws(() => state.startGeneration(), /нельзя начать генерацию/);

  state.endGeneration();
  // После завершения можно начать снова
  state.startGeneration();
  assert.strictEqual(state.getSessionState(), "generating");
});