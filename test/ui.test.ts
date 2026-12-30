// Юнит-тесты UI-модулей: стили, рендерер, редактор, конфиг.
// TTY не требуется: рендерер пишет в fake sink, редактор — чистая applyKey.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { setColorEnabled, paint, visibleLen, truncateVisual, highlightLine, visWidth, charWidth } from "../src/ui/style.ts";
import { Renderer } from "../src/ui/render.ts";
import { applyKey, initialState, renderEditor, LineEditor, type EditorState, type KeyLike } from "../src/ui/editor.ts";
import { PassThrough } from "node:stream";
import { loadConfig, saveConfig, resolveSettings, applySettingsToEnv } from "../src/ui/config.ts";

function typeText(state: EditorState, text: string): void {
  for (const ch of text) applyKey(state, { name: undefined, sequence: ch });
}

test("style: paint без цвета возвращает текст как есть", () => {
  setColorEnabled(false);
  assert.equal(paint("привет", "bold"), "привет");
  assert.equal(highlightLine("# заголовок"), "# заголовок");
  setColorEnabled(true);
  try {
    const painted = paint("код", "bold");
    assert.ok(painted.includes("\x1b["));
    assert.equal(visibleLen(painted), 3);
    const truncated = truncateVisual(painted, 2);
    assert.equal(visibleLen(truncated), 2);
    assert.ok(truncated.endsWith("…"));
  } finally {
    setColorEnabled(false);
  }
});

test("style: подсветка заголовков и инлайн-кода", () => {
  setColorEnabled(true);
  try {
    assert.ok(highlightLine("## раздел").startsWith("\x1b[1m"));
    const line = highlightLine("вызов `fn()` внутри");
    assert.ok(line.includes("\x1b[2mfn()\x1b[0m"));
  } finally {
    setColorEnabled(false);
  }
});

function makeRenderer(cols = 80): { renderer: Renderer; out: string[] } {
  const out: string[] = [];
  const renderer = new Renderer({ write: (s) => out.push(s) }, () => cols);
  return { renderer, out };
}

test("render: стриминг печатается дельтами, остаток обновляется на месте (L09)", () => {
  const { renderer, out } = makeRenderer();
  renderer.streamDelta("первая\nвторая");
  // L09: завершённые строки — дозапись; незавершённая уже на экране,
  // без ожидания перевода строки.
  assert.equal(out.join(""), "первая\nвторая");
  renderer.streamDelta(" строка");
  const text = out.join("");
  assert.ok(text.includes("\r\x1b[K"), "незавершённая строка затирается на месте");
  assert.ok(text.includes("вторая строка"), "новая версия строки на экране");
  renderer.endStream();
  // SYNCH-маркеры — обёртка кадра, для содержимого раскрываем их.
  const final = out.join("").replaceAll("\x1b[?2026h", "").replaceAll("\x1b[?2026l", "");
  assert.ok(final.endsWith("вторая строка\n\n"), "после flush: строка + пустая");
});

test("render: tool_result компактен, длинные результаты сворачиваются", () => {
  const { renderer, out } = makeRenderer(40);
  renderer.toolResult("read_file", true, "строка1\nстрока2\nстрока3\nстрока4");
  const text = out.join("");
  assert.ok(text.includes("строка1"));
  assert.ok(text.includes("строка2"));
  assert.ok(!text.includes("строка3"));
  assert.ok(text.includes("+2 строк"));
  // L13: две длинные строки — подсказка «+0 строк» не печатается.
  const r2 = makeRenderer(20);
  r2.renderer.toolResult("read_file", true, "длинная-строка-один-два-три-четыре-пять\nдлинная-строка-шесть-семь-восемь-девять-десять");
  const t2 = r2.out.join("");
  assert.ok(!t2.includes("+0 строк"), "нет мусорной подсказки о скрытых строках");
});

test("render: строка ожидания обновляется на месте и затирается", () => {
  const { renderer, out } = makeRenderer();
  renderer.waiting(true);
  assert.ok(out.join("").includes("ожидание ответа модели"));
  assert.ok(out.join("").includes("\x1b[K"));
  renderer.streamDelta("токен");
  renderer.endStream();
  const text = out.join("");
  assert.ok(text.includes("\r\x1b[K"), "строка ожидания затёрта на месте");
  assert.ok(!text.includes("\x1b[1A"), "без подъёма курсора наверх при затирании");
  assert.ok(text.includes("токен"));
});

test("render: статистика без данных не выдумывает значения", () => {
  const { renderer, out } = makeRenderer();
  renderer.stats({ model: "m", toolCalls: 0, elapsedMs: 1000 });
  const text = out.join("");
  assert.ok(text.includes("контекст: —"));
  assert.ok(text.includes("скорость: —"));
  renderer.stats({ model: "m", contextUsed: 100, contextTotal: 200, speed: 12.5, toolCalls: 3, elapsedMs: 2000 });
  const text2 = out.join("");
  assert.ok(text2.includes("100/200 ток."));
  // L14: скорость помечена как средняя по запросу (elapsed включает prefill).
  assert.ok(text2.includes("12.5 ток/с (средняя по запросу)"));
  assert.ok(text2.includes("инструментов: 3"));
  assert.ok(text2.includes("2.0с"));
});

test("render: фенс кода приглушается целиком, инлайн-код внутри не подсвечивается", () => {
  setColorEnabled(true);
  try {
    const { renderer, out } = makeRenderer();
    renderer.streamDelta("```\n`код`\n```\nтекст `inline`\n");
    const text = out.join("");
    const fenceLines = text.split("\n").filter((l) => l.includes("`код`"));
    assert.ok(fenceLines.length === 1);
    // Строка фенса обёрнута в dim один раз; инлайн-подсветка внутри не
    // добавляется (иначе было бы два \x1b[2m).
    assert.equal(fenceLines[0].split("\x1b[2m").length - 1, 1);
    const textLine = text.split("\n").find((l) => l.includes("текст")) ?? "";
    assert.ok(textLine.includes("\x1b[2minline\x1b[0m"));
  } finally {
    setColorEnabled(false);
  }
});

test("render: /clear чистит экран и scrollback", () => {
  const { renderer, out } = makeRenderer();
  renderer.clear();
  assert.equal(out.join(""), "\x1b[2J\x1b[3J\x1b[H");
});

test("L19/L20/L21: стриминг без полноэкранной очистки; on-place обновление слитно в DECSET 2026", () => {
  const { renderer, out } = makeRenderer();
  renderer.banner({ name: "t", version: "1", model: "m", cwd: ".", connection: "c" });
  out.length = 0; // считаем только байты хода (баннер отброшен)
  renderer.user("запрос");
  renderer.streamDelta("раз ");
  renderer.streamDelta("два");
  renderer.endStream();
  const bytes = out.join("");
  // L19: во время стриминга нет полной очистки экрана (её делает только /clear).
  assert.ok(!bytes.includes("\x1b[2J"), "нет полноэкранной очистки при стриминге");
  // L21: on-place обновление незавершённой строки обёрнуто в synchronized output.
  assert.ok(bytes.includes("\x1b[?2026h"), "DECSET 2026 begin присутствует");
  assert.ok(bytes.includes("\x1b[?2026l"), "DECSET 2026 end присутствует");
  // L20: стирание и текст одного обновления идут в ОДНОЙ записи stdout
  // (нет раздельных write на erase и на перерисовку).
  const eraseChunks = out.filter((c) => c.includes("\x1b[K"));
  assert.ok(eraseChunks.length > 0, "on-place стирание было");
  for (const c of eraseChunks) {
    assert.ok(
      c.includes("\x1b[?2026h") && c.includes("\x1b[?2026l"),
      "стирание и текст в одной записи (L20)",
    );
  }
});

test("editor: ввод, backspace, ctrl+w, ctrl+u, курсор", () => {
  const s = initialState();
  typeText(s, "hello world");
  assert.equal(s.lines[0], "hello world");
  assert.equal(s.col, 11);
  applyKey(s, { name: "backspace" });
  assert.equal(s.lines[0], "hello worl");
  applyKey(s, { name: "w", ctrl: true });
  assert.equal(s.lines[0], "hello ");
  assert.equal(s.col, 6);
  applyKey(s, { name: "u", ctrl: true });
  assert.equal(s.lines[0], "");
  assert.equal(s.col, 0);
  typeText(s, "мир");
  assert.equal(s.lines[0], "мир");
  applyKey(s, { name: "a", ctrl: true });
  assert.equal(s.col, 0);
  applyKey(s, { name: "e", ctrl: true });
  assert.equal(s.col, 3);
});

test("editor: многострочность — meta+enter и конец на backslash", () => {
  const s = initialState();
  typeText(s, "раз");
  applyKey(s, { name: "enter", meta: true });
  typeText(s, "два");
  assert.deepEqual(s.lines, ["раз", "два"]);
  assert.equal(s.row, 1);
  assert.equal(renderEditor(s), "❯ раз\n… два");

  const s2 = initialState();
  typeText(s2, "продолжение\\");
  const action = applyKey(s2, { name: "enter" });
  assert.equal(action.type, "none");
  assert.deepEqual(s2.lines, ["продолжение", ""]);
  typeText(s2, "и конец");
  const submit = applyKey(s2, { name: "enter" });
  assert.equal(submit.type, "submit");
  assert.equal((submit as { text: string }).text, "продолжение\nи конец");
});

test("editor: история вверх/вниз с черновиком", () => {
  const s = initialState(["первый", "второй"]);
  typeText(s, "черновик");
  applyKey(s, { name: "up" });
  assert.equal(s.lines[0], "второй");
  applyKey(s, { name: "up" });
  assert.equal(s.lines[0], "первый");
  applyKey(s, { name: "down" });
  assert.equal(s.lines[0], "второй");
  applyKey(s, { name: "down" });
  assert.equal(s.lines[0], "черновик");
  assert.equal(s.histIdx, -1);
});

test("editor: многострочная история восстанавливается по строкам", () => {
  const s = initialState(["раз\nдва"]);
  applyKey(s, { name: "up" });
  assert.deepEqual(s.lines, ["раз", "два"]);
  assert.equal(s.row, 1);
  assert.equal(s.col, 3);
  assert.equal(renderEditor(s), "❯ раз\n… два");
  applyKey(s, { name: "down" });
  assert.deepEqual(s.lines, [""]);
});

test("editor: режим маскирования — секрет показывается звёздочками (баг 1)", () => {
  const s = initialState();
  typeText(s, "s3cr3t");
  // Без маски текст виден; с маской — звёздочки той же длины.
  assert.equal(renderEditor(s), "❯ s3cr3t");
  assert.equal(renderEditor(s, true), "❯ ******");
  // Маска не меняет сам текст (в onSubmit уходит он как есть).
  assert.deepEqual(s.lines, ["s3cr3t"]);
  assert.equal(s.col, 6);
});

test("editor: пробел (name space) вставляется, enter/return — отправка", () => {
  const s = initialState();
  typeText(s, "раз");
  applyKey(s, { name: "space" });
  typeText(s, "два");
  assert.equal(s.lines[0], "раз два");
  // "\r" в node keypress имеет name "return" — тоже отправка.
  const a = applyKey(s, { name: "return", sequence: "\r" });
  assert.equal(a.type, "submit");
  assert.equal((a as { text: string }).text, "раз два");
});

test("editor: ctrl+c — cancel, ctrl+d на пустой — eof, пустой enter — none", () => {
  const s = initialState();
  assert.equal(applyKey(s, { name: "c", ctrl: true }).type, "cancel");
  assert.equal(applyKey(s, { name: "d", ctrl: true }).type, "eof");
  assert.equal(applyKey(s, { name: "enter" }).type, "none");
  typeText(s, "x");
  const submit = applyKey(s, { name: "enter" });
  assert.equal(submit.type, "submit");
});

test("config: файл с UTF-8 BOM читается (Windows PowerShell пишет JSON с BOM)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-cfg-bom-"));
  try {
    const env = { HARNESS_CONFIG: path.join(dir, "config.json") };
    const file = path.join(dir, "config.json");
    writeFileSync(file, String.fromCharCode(0xfeff) + JSON.stringify({ backend: "openai", model: "m-bom", protocol: "auto" }), "utf8");
    const loaded = loadConfig(env);
    assert.equal(loaded.model, "m-bom", "BOM не ломает parse");
    assert.equal(resolveSettings(loaded, {}).protocol, "auto");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config: userAgent из конфига уходит в env; env приоритетнее", () => {
  const s = resolveSettings({ backend: "openai", userAgent: "TestUA/1.0" }, {});
  assert.equal(s.userAgent, "TestUA/1.0");
  const env: Record<string, string | undefined> = {};
  applySettingsToEnv(s, env);
  assert.equal(env["HARNESS_USER_AGENT"], "TestUA/1.0", "мост в env для resolve.ts");
  const s2 = resolveSettings({ backend: "openai", userAgent: "TestUA/1.0" }, { HARNESS_USER_AGENT: "EnvUA/2.0" });
  assert.equal(s2.userAgent, "EnvUA/2.0");
  const s3 = resolveSettings({ backend: "openai" }, {});
  assert.equal(s3.userAgent, undefined, "без настройки UA не выдумываем");
});

test("config: round-trip и приоритет env над конфигом", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-cfg-"));
  try {
    const env = { HARNESS_CONFIG: path.join(dir, "config.json") };
    assert.deepEqual(loadConfig(env), {});
    saveConfig({ backend: "lmstudio", baseUrl: "http://127.0.0.1:1234/v1", model: "m1", reasoningExpanded: true }, env);
    const loaded = loadConfig(env);
    assert.equal(loaded.model, "m1");
    assert.equal(loaded.reasoningExpanded, true);

    const s1 = resolveSettings(loaded, {});
    assert.equal(s1.model, "m1");
    assert.equal(s1.baseUrlSource, "config");
    assert.equal(s1.reasoningExpanded, true);

    const s2 = resolveSettings(loaded, { HARNESS_MODEL: "m2", HARNESS_BASE_URL: "http://x/v1" });
    assert.equal(s2.model, "m2");
    assert.equal(s2.baseUrl, "http://x/v1");
    assert.equal(s2.baseUrlSource, "env");

    const s3 = resolveSettings({}, { HARNESS_PROVIDER: "llama.cpp" });
    assert.equal(s3.baseUrl, "http://127.0.0.1:8080/v1");
    assert.equal(s3.baseUrlSource, "default");

    // L11: maxSteps — env приоритетнее конфига.
    assert.equal(resolveSettings({ maxSteps: 7 }, {}).maxSteps, 7);
    assert.equal(resolveSettings({ maxSteps: 7 }, { HARNESS_MAX_STEPS: "3" }).maxSteps, 3);

    // Numeric env overrides must not pass NaN, fractional or non-positive
    // limits into the agent/provider. Invalid env values fall back to config.
    const invalid = {
      HARNESS_CTX: "NaN",
      HARNESS_MAX_STEPS: "0",
      HARNESS_MAX_OUTPUT_TOKENS: "-2",
    };
    const safe = resolveSettings({ contextTokens: 4096, maxSteps: 7, maxOutputTokens: 512 }, invalid);
    assert.equal(safe.contextTokens, 4096);
    assert.equal(safe.maxSteps, 7);
    assert.equal(safe.maxOutputTokens, 512);

    const malformed = {
      HARNESS_CTX: "abc",
      HARNESS_MAX_STEPS: "1.5",
      HARNESS_MAX_OUTPUT_TOKENS: "Infinity",
    };
    const defaults = resolveSettings({}, malformed);
    assert.equal(defaults.contextTokens, undefined);
    assert.equal(defaults.maxSteps, undefined);
    assert.equal(defaults.maxOutputTokens, undefined);
    applySettingsToEnv(defaults, malformed);
    assert.equal(malformed.HARNESS_CTX, undefined);
    assert.equal(malformed.HARNESS_MAX_STEPS, undefined);
    assert.equal(malformed.HARNESS_MAX_OUTPUT_TOKENS, undefined);

    assert.equal(resolveSettings({}, { HARNESS_CTX: "0" }).contextTokens, 0);
    assert.equal(resolveSettings({}, { HARNESS_MAX_STEPS: "1024" }).maxSteps, 1024);
    assert.equal(resolveSettings({}, { HARNESS_MAX_STEPS: "1025" }).maxSteps, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config: multi-provider — активный провайдер, протокол и опции (пункты 4 и 8)", () => {
  const cfg = {
    backend: "openai",
    activeProvider: "cloud",
    providers: {
      cloud: {
        baseUrl: "https://api.example.com/v1",
        model: "gpt-4o",
        protocol: "responses",
        reasoningEffort: "high",
        store: false,
        maxOutputTokens: 256,
        contextTokens: 8192,
      },
      local: { baseUrl: "http://127.0.0.1:1234/v1", model: "qwen" },
    },
  };
  // Активный провайдер переопределяет плоские поля.
  const s = resolveSettings(cfg, {});
  assert.equal(s.activeProvider, "cloud");
  assert.equal(s.baseUrl, "https://api.example.com/v1");
  assert.equal(s.model, "gpt-4o");
  assert.equal(s.protocol, "responses");
  assert.equal(s.reasoningEffort, "high");
  assert.equal(s.store, false);
  assert.equal(s.maxOutputTokens, 256);
  assert.equal(s.contextTokens, 8192);
  // Env приоритетнее провайдера.
  assert.equal(resolveSettings(cfg, { HARNESS_MODEL: "override" }).model, "override");
  // Пустой providers — старое плоское поведение (обратная совместимость, пункт 9).
  // Протокол по умолчанию теперь «auto» (спецификация Responses API): старт с
  // Chat Completions, переключение на Responses при chat_completions_disabled.
  const flat = resolveSettings({ backend: "lmstudio", model: "m" }, {});
  assert.equal(flat.protocol, "auto");
  assert.equal(flat.activeProvider, undefined);
});

test("editor: стирание идёт от курсора к началу блока, не поднимаясь выше", () => {
  const stdin = new PassThrough() as PassThrough & { setRawMode?: (on: boolean) => void };
  stdin.setRawMode = (): void => {};
  const chunks: string[] = [];
  const stdout = { write: (s: string): boolean => chunks.push(s) && true, columns: 80 } as unknown as NodeJS.WriteStream;
  const ed = new LineEditor(stdin, stdout, {
    onSubmit: (): void => {},
    onCancel: (): void => {},
    onEof: (): void => {},
    onClear: (): void => {},
  });
  ed.start();
  stdin.write("ab");
  return new Promise((resolve) => setTimeout(resolve, 30)).then(() => {
    const joined = chunks.join("");
    // Курсор в однострочном блоке — на его первой строке: стирание не должно
    // подниматься наверх (\x1b[1A...) и стирать содержимое над блоком.
    assert.ok(!joined.includes("\x1b[1A\r\x1b[J"), "нет стирания выше начала блока");
    assert.ok(joined.includes("\r\x1b[J"), "затирание от курсора присутствует");
  });
});

test("render: reasoningClose между дельтами не рвёт стрим на фрагменты", () => {
  const { renderer, out } = makeRenderer();
  renderer.streamDelta("раз ");
  renderer.reasoningClose();
  renderer.streamDelta("два");
  renderer.reasoningClose();
  renderer.endStream();
  const text = out.join("");
  // L09/L21: дельты печатаются сразу; незавершённая строка обновляется на
  // месте в синхронизированном кадре; промежуточных фрагментов/переносов нет.
  const cleaned = text.replaceAll("\x1b[?2026h", "").replaceAll("\x1b[?2026l", "");
  assert.equal(cleaned, "раз \r\x1b[Kраз два\n\n");
});

test("render: пользовательский ввод многострочный с префиксом продолжения", () => {
  const { renderer, out } = makeRenderer();
  renderer.user("раз\nдва");
  const text = out.join("");
  assert.ok(text.includes("❯ раз"));
  assert.ok(text.includes("… два"));
});
test("editor: freeze не рисует, unfreeze возвращает блок с состоянием", async () => {
  const { PassThrough } = await import("node:stream");
  const { LineEditor } = await import("../src/ui/editor.ts");
  const stdin = new PassThrough();
  stdin.setRawMode = () => {};
  const out: string[] = [];
  const stdout = new PassThrough();
  stdout.on("data", (d: Buffer) => out.push(d.toString()));
  const ed = new LineEditor(stdin, stdout, { onSubmit: () => {} });
  ed.start();
  const frozenAt = out.join("").length;
  ed.freeze();
  const frozen = out.join("").length;
  stdin.write("abc");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(out.join("").length, frozen, "в заморозке байтов нет");
  ed.unfreeze();
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(out.join("").slice(frozen).includes("abc"), "после разморозки блок с вводом");
  ed.stop();
});

// ---- L10: длинные строки, Unicode, широкие символы, resize, вставка ----

test("style: visWidth/charWidth — широкие CJK/эмодзи и zero-width", () => {
  assert.equal(charWidth("a"), 1);
  assert.equal(charWidth("ж"), 1);
  assert.equal(charWidth("中"), 2);
  assert.equal(charWidth("🚀"), 2);
  assert.equal(charWidth("\u0301"), 0); // combining acute
  assert.equal(charWidth("\u200b"), 0); // zero-width space
  assert.equal(visWidth("abc"), 3);
  assert.equal(visWidth("Привет"), 6);
  assert.equal(visWidth("中文"), 4);
  assert.equal(visWidth("🚀x"), 3);
  assert.equal(visWidth("e\u0301"), 1, "комбинирующий знак не добавляет ширину");
});

test("style: visibleLen игнорирует ANSI и считает широкие символы", () => {
  setColorEnabled(true);
  try {
    assert.equal(visibleLen("\x1b[1mabc\x1b[0m"), 3);
    assert.equal(visibleLen("\x1b[1m中文\x1b[0m"), 4);
  } finally {
    setColorEnabled(false);
  }
});

test("style: truncateVisual не разрывает широкий символ", () => {
  // Бюджет 3: «中»(2) влезает, вторая «中» (итого 4 > 2) — нет.
  const t = truncateVisual("中中中", 3);
  assert.equal(t, "中…");
  assert.equal(visibleLen(t), 3);
  // Суррогатная пара (эмодзи) считается одним символом шириной 2.
  const t2 = truncateVisual("🚀🚀", 3);
  assert.equal(t2, "🚀…");
});

test("editor: эмодзи (суррогатная пара) вводится и удаляется целиком", () => {
  const s = initialState([]);
  applyKey(s, { name: "🚀" });
  assert.equal(s.lines[0], "🚀");
  assert.equal(s.col, 2, "курсор сдвинулся на кодовые единицы пары");
  applyKey(s, { name: "left" });
  assert.equal(s.col, 0, "левый курсор не встаёт внутрь пары");
  applyKey(s, { name: "right" });
  assert.equal(s.col, 2, "правый курсор перешагивает пару");
  applyKey(s, { name: "backspace" });
  assert.equal(s.lines[0], "", "backspace удаляет пару целиком");
  assert.equal(s.col, 0);
  // delete — тоже целиком.
  applyKey(s, { name: "a" });
  applyKey(s, { name: "🚀" });
  applyKey(s, { name: "left" }); // курсор перед эмодзи
  applyKey(s, { name: "delete" });
  assert.equal(s.lines[0], "a", "delete удалил эмодзи, не разрывая строку");
});

test("editor: bracketed paste вставляет многострочный текст целиком", async () => {
  const stdin = new PassThrough();
  stdin.setRawMode = () => {};
  const out: string[] = [];
  const stdout = new PassThrough();
  stdout.on("data", (d: Buffer) => out.push(d.toString()));
  let submitted = "";
  const ed = new LineEditor(stdin, stdout, { onSubmit: (t) => (submitted = t) });
  ed.start();
  // Терминал с DECSET 2004 шлёт \x1b[200~ … \x1b[201~ вокруг вставки.
  stdin.write("\x1b[200~первая\nвторая\x1b[201~");
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(ed.currentState.lines, ["первая", "вторая"], "вставка стала двумя строками");
  assert.equal(ed.currentState.row, 1, "курсор на последней строке вставки");
  // Один Enter отправляет весь вставленный текст — не по строке на запрос.
  stdin.write("\r");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(submitted, "первая\nвторая");
  ed.stop();
});

test("editor: стирание блока с переносами учитывает физические строки (L10)", async () => {
  const stdin = new PassThrough();
  stdin.setRawMode = () => {};
  const out: string[] = [];
  const stdout = new PassThrough();
  (stdout as PassThrough & { columns?: number }).columns = 20;
  stdout.on("data", (d: Buffer) => out.push(d.toString()));
  let submitted = "";
  const ed = new LineEditor(stdin, stdout, { onSubmit: (t) => (submitted = t) });
  ed.start();
  // 40 символов при ширине 20: промпт «❯ »(2) + 40 = 42 ячейки → 3 физ. строки.
  stdin.write("x".repeat(40));
  await new Promise((r) => setTimeout(r, 60));
  stdin.write("\r");
  await new Promise((r) => setTimeout(r, 60));
  const joined = out.join("");
  // Стирание поднимается на 2 строки вверх (curPhys=3, rowsAbove=0 → up=2),
  // а не на 0 (старый баг: стирал только текущую физ. строку).
  assert.ok(joined.includes("\x1b[2A\r\x1b[J"), "стирание поднимается на 2 физических строки");
  assert.equal(submitted, "x".repeat(40));
  ed.stop();
});

test("editor: resize перерисовывает блок с новой геометрией (L10)", async () => {
  const stdin = new PassThrough();
  stdin.setRawMode = () => {};
  const out: string[] = [];
  const stdout = new PassThrough();
  (stdout as PassThrough & { columns?: number }).columns = 80;
  stdout.on("data", (d: Buffer) => out.push(d.toString()));
  const ed = new LineEditor(stdin, stdout, { onSubmit: () => {} });
  ed.start();
  stdin.write("длинная-строка-ввода");
  await new Promise((r) => setTimeout(r, 60));
  const before = out.join("").length;
  (stdout as PassThrough & { columns?: number }).columns = 10;
  stdout.emit("resize");
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(out.join("").length > before, "после resize событие вызвало перерисовку");
  ed.stop();
});
