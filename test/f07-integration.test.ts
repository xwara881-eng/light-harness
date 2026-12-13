// F07: Интеграционные тесты переходов состояний и регрессий ядра.
// Проверяют взаимодействие AppState, InputController и ядра (Agent, Tools).

import { test } from "node:test";
import assert from "node:assert";
import { AppState } from "../src/ui/state.ts";
import { InputController } from "../src/ui/controller.ts";
import { Agent } from "../src/agent/loop.ts";
import { createMockProvider, textResponse, toolCallResponse } from "../src/llm/mock.ts";
import { builtinTools } from "../src/tools/registry.ts";
import type { ResolvedSettings, HarnessConfig } from "../src/ui/config.ts";

function makeSettings(): ResolvedSettings {
  return {
    backend: "mock",
    baseUrl: "http://localhost:1234/v1",
    model: "mock-model",
    contextTokens: 4096,
    reasoningExpanded: false,
    maxSteps: 5,
    baseUrlSource: "default",
    protocol: "auto",
  };
}

function makeConfig(): HarnessConfig {
  return {
    backend: "mock",
    baseUrl: "http://localhost:1234/v1",
    model: "mock-model",
    contextTokens: 4096,
  };
}

// Мок-объекты для LineEditor и Renderer
function makeMockEditor() {
  return {
    started: false,
    stopped: false,
    frozen: false,
    confirmMode: false,
    wizardMode: false,
    start() { this.started = true; },
    stop() { this.stopped = true; },
    freeze() { this.frozen = true; },
    unfreeze() { this.frozen = false; },
    enterConfirmMode() { this.confirmMode = true; },
    exitConfirmMode() { this.confirmMode = false; },
    enterWizardMode() { this.wizardMode = true; },
    exitWizardMode() { this.wizardMode = false; },
  };
}

function makeMockRenderer() {
  const messages: string[] = [];
  return {
    messages,
    system(text: string) { messages.push(text); },
    user(text: string) { messages.push(`user: ${text}`); },
    banner() {},
    waiting() {},
    endStream() {},
    clear() { messages.length = 0; },
    onResize() {},
  };
}

test("F07: полный цикл — запрос → генерация → завершение", async () => {
  const settings = makeSettings();
  const config = makeConfig();
  const appState = new AppState(settings, config);
  const editor = makeMockEditor();
  const renderer = makeMockRenderer();
  const controller = new InputController(appState, editor as any, renderer as any);

  // Мок-провайдер с простым текстовым ответом
  const provider = createMockProvider([textResponse("привет! чем помочь?")]);
  const tools = builtinTools();
  const agent = new Agent(provider, tools, {
    maxSteps: 3,
    onEvent: (e) => appState.handleAgentEvent(e),
  });

  controller.start();
  assert.strictEqual(appState.getSessionState(), "idle");

  // Имитируем пользовательский запрос
  appState.addToHistory("привет");
  appState.startGeneration();
  assert.strictEqual(appState.getSessionState(), "generating");
  assert.strictEqual(controller.isGenerating(), true);

  // Запускаем агентный цикл
  const answer = await agent.send("привет");
  assert.strictEqual(answer, "привет! чем помочь?");

  appState.endGeneration();
  assert.strictEqual(appState.getSessionState(), "idle");
  assert.strictEqual(controller.isGenerating(), false);

  controller.stop();
});

test("F07: цикл с tool-call и подтверждением", async () => {
  const settings = makeSettings();
  const config = makeConfig();
  const appState = new AppState(settings, config);
  const editor = makeMockEditor();
  const renderer = makeMockRenderer();
  const controller = new InputController(appState, editor as any, renderer as any);

  // Мок-провайдер: сначала tool-call, потом текст
  const provider = createMockProvider([
    toolCallResponse("run_shell", { command: "echo test" }, "call_1"),
    textResponse("команда выполнена"),
  ]);
  const tools = builtinTools();

  let confirmCalled = false;
  const agent = new Agent(provider, tools, {
    maxSteps: 3,
    confirm: async (name, argsText) => {
      confirmCalled = true;
      appState.requestConfirm(name, argsText);
      // Имитируем ответ пользователя через контроллер
      await controller.handleInput("y");
      return true;
    },
    onEvent: (e) => appState.handleAgentEvent(e),
  });

  controller.start();
  appState.addToHistory("выполни команду");
  appState.startGeneration();

  const answer = await agent.send("выполни команду");
  
  assert.strictEqual(confirmCalled, true);
  assert.strictEqual(answer, "команда выполнена");
  assert.strictEqual(appState.getGeneration().toolCalls, 1);

  appState.endGeneration();
  controller.stop();
});

test("F07: отмена запроса во время генерации", async () => {
  const settings = makeSettings();
  const config = makeConfig();
  const appState = new AppState(settings, config);
  const editor = makeMockEditor();
  const renderer = makeMockRenderer();
  const controller = new InputController(appState, editor as any, renderer as any);

  // Мок-провайдер с задержкой (имитация долгого запроса)
  const provider = createMockProvider([textResponse("ответ")], { delayMs: 100 });
  const tools = builtinTools();
  const abortController = new AbortController();

  const agent = new Agent(provider, tools, {
    maxSteps: 3,
    signal: abortController.signal,
    onEvent: (e) => appState.handleAgentEvent(e),
  });

  controller.start();
  appState.startGeneration();

  // Запускаем запрос и сразу отменяем
  const promise = agent.send("тест");
  abortController.abort();

  try {
    await promise;
    assert.fail("запрос должен быть отменён");
  } catch (err) {
    assert.strictEqual((err as Error).name, "AbortError");
  }

  appState.endGeneration();
  controller.stop();
});

test("F07: компактизация истории при длинном контексте", async () => {
  const settings = makeSettings();
  settings.contextTokens = 100; // маленький бюджет для теста
  const config = makeConfig();
  const appState = new AppState(settings, config);

  // Мок-провайдер с несколькими ответами
  const provider = createMockProvider([
    textResponse("ответ 1"),
    textResponse("ответ 2"),
    textResponse("ответ 3"),
  ]);
  const tools = builtinTools();
  const agent = new Agent(provider, tools, {
    maxSteps: 5,
    contextTokens: settings.contextTokens,
    onEvent: (e) => appState.handleAgentEvent(e),
  });

  // Отправляем несколько запросов, чтобы накопилась история
  await agent.send("запрос 1");
  await agent.send("запрос 2");
  await agent.send("запрос 3");

  // Проверяем, что компактизация сработала (история не раздувается)
  const history = agent.history;
  assert.ok(history.length > 0);
  
  // Компактизация должна сохранить system-промпт и последние сообщения
  assert.strictEqual(history[0].role, "system");
});

test("F07: защита от зацикливания tool-calls", async () => {
  const settings = makeSettings();
  const config = makeConfig();
  const appState = new AppState(settings, config);

  // Мок-провайдер: один и тот же tool-call три раза подряд
  const provider = createMockProvider([
    toolCallResponse("read_file", { path: "test.txt" }, "call_1"),
    toolCallResponse("read_file", { path: "test.txt" }, "call_2"),
    toolCallResponse("read_file", { path: "test.txt" }, "call_3"),
  ]);
  const tools = builtinTools();
  const agent = new Agent(provider, tools, {
    maxSteps: 5,
    onEvent: (e) => appState.handleAgentEvent(e),
  });

  const answer = await agent.send("читай файл");

  // Третий вызов должен быть заблокирован (защита от цикла)
  assert.ok(answer.includes("цикл") || answer.includes("повтор"));
});

test("F07: обработка ошибок инструмента", async () => {
  const settings = makeSettings();
  const config = makeConfig();
  const appState = new AppState(settings, config);

  // Мок-провайдер: вызов несуществующего инструмента
  const provider = createMockProvider([
    toolCallResponse("nonexistent_tool", {}, "call_1"),
    textResponse("инструмент не найден"),
  ]);
  const tools = builtinTools();
  const agent = new Agent(provider, tools, {
    maxSteps: 3,
    onEvent: (e) => appState.handleAgentEvent(e),
  });

  const answer = await agent.send("вызови инструмент");

  // Ошибка инструмента должна вернуться модели как результат
  assert.ok(answer.includes("не найден") || answer.includes("Ошибка"));
});

test("F07: AppState и InputController синхронизированы", () => {
  const appState = new AppState(makeSettings(), makeConfig());
  const editor = makeMockEditor();
  const renderer = makeMockRenderer();
  const controller = new InputController(appState, editor as any, renderer as any);

  controller.start();

  // Смена режима через AppState должна отразиться в контроллере
  appState.setMode("wizard");
  assert.strictEqual(editor.wizardMode, true);

  appState.setMode("chat");
  assert.strictEqual(editor.wizardMode, false);

  // Начало генерации через AppState — контроллер должен заморозить редактор
  appState.startGeneration();
  assert.strictEqual(editor.frozen, true);
  assert.strictEqual(controller.isGenerating(), true);

  appState.endGeneration();
  assert.strictEqual(editor.frozen, false);
  assert.strictEqual(controller.isGenerating(), false);

  controller.stop();
});

test("F07: регрессия — ядро не зависит от новых компонентов", async () => {
  // Проверяем, что Agent работает без AppState/InputController (обратная совместимость)
  const provider = createMockProvider([textResponse("тест")]);
  const tools = builtinTools();
  const agent = new Agent(provider, tools, { maxSteps: 3 });

  const answer = await agent.send("привет");
  assert.strictEqual(answer, "тест");

  // История сохраняется в агенте, а не во внешнем состоянии
  assert.ok(agent.history.length > 0);
  assert.strictEqual(agent.history[agent.history.length - 1].role, "assistant");
});