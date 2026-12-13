// F04: Тесты контроллера ввода/отрисовки и lifecycle (InputController).
// Проверяют инварианты: без утечек, отмена/выход, отсутствие параллельных запросов.

import { test } from "node:test";
import assert from "node:assert";
import { InputController } from "../src/ui/controller.ts";
import { AppState } from "../src/ui/state.ts";
import type { ResolvedSettings, HarnessConfig } from "../src/ui/config.ts";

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

test("InputController: инициализация и запуск", () => {
  const appState = new AppState(makeSettings(), makeConfig());
  const editor = makeMockEditor();
  const renderer = makeMockRenderer();
  const controller = new InputController(appState, editor as any, renderer as any);

  assert.strictEqual(controller.isInputEnabled(), true);
  assert.strictEqual(controller.isGenerating(), false);

  controller.start();
  assert.strictEqual(editor.started, true);
  assert.strictEqual(controller.getState().rawMode, true);

  controller.stop();
  assert.strictEqual(editor.stopped, true);
  assert.strictEqual(controller.getState().rawMode, false);
});

test("InputController: отмена запроса (Ctrl+C во время генерации)", () => {
  const appState = new AppState(makeSettings(), makeConfig());
  const editor = makeMockEditor();
  const renderer = makeMockRenderer();
  const controller = new InputController(appState, editor as any, renderer as any);

  controller.start();
  appState.startGeneration();

  assert.strictEqual(controller.isGenerating(), true);
  assert.strictEqual(editor.frozen, true);

  // Ctrl+C должен отменить запрос
  controller.handleCancel();
  assert.strictEqual(renderer.messages.some((m) => m.includes("[прервано]")), true);
});

test("InputController: выход в простое (Ctrl+C без генерации)", () => {
  const appState = new AppState(makeSettings(), makeConfig());
  const editor = makeMockEditor();
  const renderer = makeMockRenderer();
  const controller = new InputController(appState, editor as any, renderer as any);

  let exitCode: number | null = null;
  controller.onExit((code) => { exitCode = code; });

  controller.start();
  controller.handleCancel(); // в простое — выход

  assert.strictEqual(exitCode, 0);
  assert.strictEqual(editor.stopped, true);
});

test("InputController: отмена подтверждения", () => {
  const appState = new AppState(makeSettings(), makeConfig());
  const editor = makeMockEditor();
  const renderer = makeMockRenderer();
  const controller = new InputController(appState, editor as any, renderer as any);

  controller.start();
  appState.startGeneration();
  appState.requestConfirm("run_shell", "echo test");

  assert.strictEqual(controller.getState().confirmPending, true);
  assert.strictEqual(editor.confirmMode, true);

  // Ctrl+C на подтверждении — отмена
  controller.handleCancel();
  
  // Проверяем состояние сразу после отмены
  const stateAfterCancel = controller.getState();
  assert.strictEqual(stateAfterCancel.confirmPending, false, `confirmPending должен быть false после отмены, но равно ${stateAfterCancel.confirmPending}`);
  assert.strictEqual(editor.confirmMode, false, "confirmMode должен быть false после отмены");
});

test("InputController: отклонение ввода во время генерации", async () => {
  const appState = new AppState(makeSettings(), makeConfig());
  const editor = makeMockEditor();
  const renderer = makeMockRenderer();
  const controller = new InputController(appState, editor as any, renderer as any);

  controller.start();
  appState.startGeneration();

  // Попытка ввода во время генерации — должна быть отклонена
  await controller.handleInput("привет");
  assert.strictEqual(
    renderer.messages.some((m) => m.includes("генерация идёт")),
    true,
  );
});

test("InputController: обработка команды /help", async () => {
  const appState = new AppState(makeSettings(), makeConfig());
  const editor = makeMockEditor();
  const renderer = makeMockRenderer();
  const controller = new InputController(appState, editor as any, renderer as any);

  controller.start();
  await controller.handleInput("/help");

  assert.strictEqual(renderer.messages.some((m) => m.includes("команды:")), true);
});

test("InputController: команда /reset запрещена во время генерации", async () => {
  const appState = new AppState(makeSettings(), makeConfig());
  const editor = makeMockEditor();
  const renderer = makeMockRenderer();
  const controller = new InputController(appState, editor as any, renderer as any);

  controller.start();
  appState.startGeneration();

  await controller.handleInput("/reset");
  assert.strictEqual(
    renderer.messages.some((m) => m.includes("генерация идёт")),
    true,
  );
});

test("InputController: ответ на подтверждение (y/n)", async () => {
  const appState = new AppState(makeSettings(), makeConfig());
  const editor = makeMockEditor();
  const renderer = makeMockRenderer();
  const controller = new InputController(appState, editor as any, renderer as any);

  controller.start();
  appState.startGeneration();
  appState.requestConfirm("run_shell", "echo test");

  // Ответ "y" — разрешить
  await controller.handleInput("y");
  assert.strictEqual(controller.getState().confirmPending, false);
  assert.strictEqual(appState.getSessionState(), "generating");

  // Снова подтверждение
  appState.requestConfirm("run_shell", "ls");
  await controller.handleInput("n");
  assert.strictEqual(controller.getState().confirmPending, false);
});

test("InputController: неизвестный ответ на подтверждение — повтор вопроса", async () => {
  const appState = new AppState(makeSettings(), makeConfig());
  const editor = makeMockEditor();
  const renderer = makeMockRenderer();
  const controller = new InputController(appState, editor as any, renderer as any);

  controller.start();
  appState.startGeneration();
  appState.requestConfirm("run_shell", "echo test");

  // Неизвестный ответ — вопрос повторяется
  await controller.handleInput("мбда");
  assert.strictEqual(controller.getState().confirmPending, true);
  assert.strictEqual(
    renderer.messages.some((m) => m.includes("неизвестный ответ")),
    true,
  );
});

test("InputController: смена режима chat ↔ wizard", () => {
  const appState = new AppState(makeSettings(), makeConfig());
  const editor = makeMockEditor();
  const renderer = makeMockRenderer();
  const controller = new InputController(appState, editor as any, renderer as any);

  controller.start();

  // chat → wizard
  appState.setMode("wizard");
  assert.strictEqual(editor.wizardMode, true);
  assert.strictEqual(controller.isInputEnabled(), true);

  // wizard → chat
  appState.setMode("chat");
  assert.strictEqual(editor.wizardMode, false);
});

test("InputController: освобождение ресурсов в stop()", () => {
  const appState = new AppState(makeSettings(), makeConfig());
  const editor = makeMockEditor();
  const renderer = makeMockRenderer();
  const controller = new InputController(appState, editor as any, renderer as any);

  controller.start();
  assert.strictEqual(controller.getState().rawMode, true);

  controller.stop();
  assert.strictEqual(controller.getState().rawMode, false);
  assert.strictEqual(editor.stopped, true);

  // Повторный stop() не должен ломать состояние
  controller.stop();
  assert.strictEqual(editor.stopped, true);
});