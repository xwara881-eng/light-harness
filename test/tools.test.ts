import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { builtinTools, findTool, toolSpecs } from "../src/tools/registry.ts";
import { editFileTool, readFileTool, writeFileTool } from "../src/tools/fs.ts";
import { runShellTool } from "../src/tools/shell.ts";
import { calculateTool } from "../src/tools/calculate.ts";

test("calculate groups arithmetic without executing arbitrary expressions", async () => {
  const ctx = { cwd: process.cwd() };
  const result = await calculateTool.execute({ expressions: ["560+790-190+430", "(380+210)*2", "-1.2+0.2"] }, ctx);
  assert.equal(result, "560+790-190+430 = 1590\n(380+210)*2 = 1180\n-1.2+0.2 = -1");
  for (const expression of ["1/0", "1+(2", "2 3", "process.exit()", "2*3;4"]) {
    await assert.rejects(calculateTool.execute({ expressions: [expression] }, ctx));
  }
});

function tmpCwd(): string {
  return mkdtempSync(path.join(tmpdir(), "harness-test-"));
}

test("реестр отдаёт ровно 5 инструментов", () => {
  const names = builtinTools().map((t) => t.spec.name).sort();
  assert.deepEqual(names, ["edit_file", "read_file", "run_shell", "web_search", "write_file"]);
});

test("суммарный размер определений инструментов < 2000 символов", () => {
  const json = JSON.stringify(toolSpecs(builtinTools()));
  assert.ok(json.length < 2000, `спеки слишком большие: ${json.length} символов`);
});

test("стартовый ввод (системный промпт + определения инструментов) ≤ 1000 токенов", async () => {
  const { DEFAULT_SYSTEM_PROMPT } = await import("../src/agent/loop.ts");
  const { estimateTokens } = await import("../src/agent/tokens.ts");
  const { TEMPLATE_BASE_TOKENS } = await import("../src/agent/context.ts");
  const specJson = JSON.stringify(toolSpecs(builtinTools()));
  const total =
    estimateTokens(DEFAULT_SYSTEM_PROMPT) + estimateTokens(specJson) + TEMPLATE_BASE_TOKENS;
  assert.ok(total <= 1000, `стартовый ввод слишком большой: ${total} токенов (оценка)`);
});

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

test("run_shell: при отмене убивается всё дерево процессов, а не только оболочка", async () => {
  const cwd = tmpCwd();
  const pidFile = path.join(cwd, "child.pid");
  // Скрипт запускает собственного ребёнка (внуковный процесс), пишет его pid
  // и сам не завершается — имитация «команды с дочерними процессами».
  const scriptFile = path.join(cwd, "spawn-child.js");
  writeFileSync(
    scriptFile,
    [
      "const { spawn } = require('child_process');",
      "const fs = require('fs');",
      "const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));`,
      "console.log('ready');",
      "setTimeout(() => {}, 120000);",
    ].join("\n"),
    "utf8",
  );
  const ac = new AbortController();
  const promise = runShellTool.execute(
    { command: `"${process.execPath}" "${scriptFile}"` },
    { cwd, signal: ac.signal },
  );
  const startDeadline = Date.now() + 10_000;
  while (!existsSync(pidFile) && Date.now() < startDeadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(existsSync(pidFile), "дочерний процесс не запустился");
  const childPid = Number(readFileSync(pidFile, "utf8"));
  assert.ok(pidExists(childPid), "дочерний процесс должен существовать до отмены");

  ac.abort();
  await assert.rejects(() => promise, (e: Error) => e.name === "AbortError");

  const dieDeadline = Date.now() + 5_000;
  while (pidExists(childPid) && Date.now() < dieDeadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(pidExists(childPid), false, `процесс ${childPid} выжил после отмены run_shell`);
});

test("run_shell: отменённый сигнал до spawn — отказ без запуска процесса (L32)", async () => {
  const cwd = tmpCwd();
  const marker = path.join(cwd, "l32-marker.txt");
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () =>
      runShellTool.execute(
        { command: `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')"` },
        { cwd, signal: ac.signal },
      ),
    (e: Error) => e.name === "AbortError",
  );
  assert.equal(existsSync(marker), false, "побочный эффект при отмене до spawn невозможен");
});

test("toolSpecs соответствуют инструментам, findTool ищет по имени", () => {
  const tools = builtinTools();
  const specs = toolSpecs(tools);
  assert.equal(specs.length, tools.length);
  assert.ok(findTool(tools, "read_file"));
  assert.equal(findTool(tools, "list_dir"), undefined);
  assert.equal(findTool(tools, "search_files"), undefined);
});

test("edit_file: единственное вхождение заменяется", async () => {
  const cwd = tmpCwd();
  writeFileSync(path.join(cwd, "a.txt"), "раз\nраз\nуникальная строка\nраз", "utf8");
  const res = await editFileTool.execute(
    { path: "a.txt", old_text: "уникальная строка", new_text: "новая строка" },
    { cwd },
  );
  assert.ok(res.includes("изменено"));
  assert.equal(readFileSync(path.join(cwd, "a.txt"), "utf8"), "раз\nраз\nновая строка\nраз");
});

test("edit_file: ноль вхождений — понятная ошибка", async () => {
  const cwd = tmpCwd();
  writeFileSync(path.join(cwd, "a.txt"), "только текст", "utf8");
  await assert.rejects(
    () => editFileTool.execute({ path: "a.txt", old_text: "нет такого", new_text: "x" }, { cwd }),
    /не найден/,
  );
});

test("edit_file: несколько вхождений — ошибка с числом вхождений", async () => {
  const cwd = tmpCwd();
  writeFileSync(path.join(cwd, "a.txt"), "лоп-лоп-лоп", "utf8");
  await assert.rejects(
    () => editFileTool.execute({ path: "a.txt", old_text: "лоп", new_text: "оп" }, { cwd }),
    /встречается в файле .* 3 раз/,
  );
  // файл не изменён
  assert.equal(readFileSync(path.join(cwd, "a.txt"), "utf8"), "лоп-лоп-лоп");
});

test("read_file: по умолчанию отдаёт не больше 150 строк и подсказывает, с какой строки продолжать", async () => {
  const cwd = tmpCwd();
  const lines = Array.from({ length: 200 }, (_, i) => `строка ${i + 1}`);
  writeFileSync(path.join(cwd, "big.txt"), lines.join("\n"), "utf8");
  const out = await readFileTool.execute({ path: "big.txt" }, { cwd });
  assert.ok(out.startsWith("строка 1\nстрока 2\n"));
  assert.ok(out.includes("строка 150"));
  assert.ok(!out.includes("строка 151"), "строка 151 выдана быть не должна");
  assert.ok(out.includes("продолжай с offset=151"), "должно быть подсказано, с какой строки продолжать");
});

test("read_file: offset/limit выдают нужный диапазон", async () => {
  const cwd = tmpCwd();
  const lines = Array.from({ length: 20 }, (_, i) => `L${i + 1}`);
  writeFileSync(path.join(cwd, "f.txt"), lines.join("\n"), "utf8");
  const out = await readFileTool.execute({ path: "f.txt", offset: 5, limit: 3 }, { cwd });
  assert.ok(out.startsWith("L5\nL6\nL7"));
  assert.ok(out.includes("продолжай с offset=8"), "хвост подсказывает следующую строку");
  const tail = await readFileTool.execute({ path: "f.txt", offset: 18 }, { cwd });
  assert.equal(tail, "L18\nL19\nL20"); // хвостового маркера нет — доехали до конца
});

test("edit_file: спецпоследовательности $ в new_text вставляются дословно", async () => {
  const cwd = tmpCwd();
  writeFileSync(path.join(cwd, "a.txt"), "было: старое", "utf8");
  await editFileTool.execute(
    { path: "a.txt", old_text: "старое", new_text: "стало $& $1 $$ $` $' \\d" },
    { cwd },
  );
  assert.equal(
    readFileSync(path.join(cwd, "a.txt"), "utf8"),
    "было: стало $& $1 $$ $` $' \\d",
  );
});

test("read_file: символическая ссылка наружу из workspace отклоняется", async () => {
  const cwd = tmpCwd();
  const outside = mkdtempSync(path.join(tmpdir(), "harness-outside-"));
  writeFileSync(path.join(outside, "secret.txt"), "секрет", "utf8");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  try {
    symlinkSync(outside, path.join(cwd, "link"), linkType);
  } catch {
    console.log("(пропуск: не удалось создать символическую ссылку в тестах)");
    return;
  }
  await assert.rejects(
    () => readFileTool.execute({ path: "link/secret.txt" }, { cwd }),
    /вне рабочей области|подозрительная/,
  );
  await assert.rejects(
    () => writeFileTool.execute({ path: "link/evil.txt", content: "x" }, { cwd }),
    /вне рабочей области|подозрительная/,
  );
  // файл снаружи не изменён и не создан
  assert.equal(readFileSync(path.join(outside, "secret.txt"), "utf8"), "секрет");
});

test("read_file: длинные строки — лимит 4000 символов, целостность строк и offset", async () => {
  const cwd = tmpCwd();
  // 300 строк по ~60 символов ≈ 18000 символов: в 4000 символов не влезут
  const lines = Array.from({ length: 300 }, (_, i) => `L${String(i + 1).padStart(4, "0")} ${"x".repeat(52)}`);
  writeFileSync(path.join(cwd, "long.txt"), lines.join("\n"), "utf8");

  // Страницами доезжаем до конца файла без пропусков и дублей
  let offset = 1;
  const collected: string[] = [];
  for (let page = 0; page < 20; page++) {
    const out = await readFileTool.execute({ path: "long.txt", offset }, { cwd });
    const body = out.split("\n…[")[0]!; // отбрасываем хвостовую подсказку
    const pageLines = body.split("\n");
    assert.ok(body.length <= 4000, `страница ${page + 1} больше 4000 символов: ${body.length}`);
    // целостность строк: каждая выданная строка ровно совпадает со строкой файла
    for (const ln of pageLines) {
      assert.ok(lines.includes(ln), `строка повреждена: ${ln.slice(0, 40)}…`);
    }
    collected.push(...pageLines);
    const m = /продолжай с offset=(\d+)/.exec(out);
    if (!m) break; // доехали до конца
    offset = Number(m[1]);
  }
  assert.deepEqual(collected, lines, "постраничное чтение должно покрыть файл точно");
});

test("read_file: строка длиннее бюджета читается по частям через charOffset без потерь", async () => {
  const cwd = tmpCwd();
  const huge = "y".repeat(9000);
  writeFileSync(path.join(cwd, "huge.txt"), `${huge}\nвторая строка`, "utf8");
  let offset = 1;
  let charOffset = 0;
  const lineParts: string[] = [];
  let lastBody = "";
  for (let page = 0; page < 10; page++) {
    const out = await readFileTool.execute({ path: "huge.txt", offset, charOffset }, { cwd });
    assert.ok(out.length <= 4000, `страница ${page + 1}: ${out.length} символов > 4000`);
    const hintIdx = out.indexOf("\n…[");
    const hasHint = hintIdx >= 0;
    const body = hasHint ? out.slice(0, hintIdx) : out;
    lastBody = body;
    lineParts.push(body.split("\n")[0]!);
    const cMatch = hasHint ? /charOffset=(\d+)/.exec(out) : null;
    if (cMatch) {
      charOffset = Number(cMatch[1]); // строка не дочитана — продолжаем её
      continue;
    }
    const oMatch = /продолжай с offset=(\d+)/.exec(out);
    if (oMatch) {
      offset = Number(oMatch[1]);
      charOffset = 0;
      continue;
    }
    break; // доехали до конца
  }
  assert.equal(lineParts.join(""), huge, "длинная строка должна покрываться по частям точно");
  assert.ok(lastBody.includes("вторая строка"), "следующая строка доступна в последней части");
});

test("read_file: charOffset за пределами строки — понятная ошибка", async () => {
  const cwd = tmpCwd();
  writeFileSync(path.join(cwd, "f.txt"), "короткая строка", "utf8");
  await assert.rejects(
    () => readFileTool.execute({ path: "f.txt", charOffset: 100 }, { cwd }),
    /за пределами строки/,
  );
});

test("read_file: пустые строки сохраняются (в том числе ведущие)", async () => {
  const cwd = tmpCwd();
  const content = "\n\nпервая\n\nвторая\n\n";
  writeFileSync(path.join(cwd, "empty.txt"), content, "utf8");
  const out = await readFileTool.execute({ path: "empty.txt" }, { cwd });
  // Файл читается целиком: содержимое должно совпадать дословно.
  assert.equal(out, content, "пустые строки потеряны или добавлены лишние");
});

test("read_file: offset за пределами файла — понятная ошибка", async () => {
  const cwd = tmpCwd();
  writeFileSync(path.join(cwd, "f.txt"), "одна\nдве", "utf8");
  await assert.rejects(
    () => readFileTool.execute({ path: "f.txt", offset: 10 }, { cwd }),
    /за пределами файла/,
  );
});
test("decodeOutput: UTF-8 как есть; cp1251 и cp866 на русской Windows", async () => {
  const { decodeOutput } = await import("../src/tools/shell.ts");
  assert.equal(decodeOutput(Buffer.from("привет\n", "utf8")), "привет\n");
  const bad = Buffer.from([0xf0, 0x41, 0x28, 0x8f]); // заведомо невалидный UTF-8
  assert.equal(typeof decodeOutput(bad), "string");
  if (process.platform === "win32") {
    // «Привет» в cp1251 (ANSI) — байты известны.
    assert.equal(decodeOutput(Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2])), "Привет");
    // Байты cp866 (OEM) собираем сканированием таблицы декодера, чтобы
    // проверять выбор страницы (статистику символов), а не таблицу.
    const target = "Привет";
    const bytes = [];
    for (const ch of target) {
      let found = -1;
      for (let b = 0x80; b <= 0xff; b += 1) {
        if (new TextDecoder("ibm866").decode(Buffer.from([b])) === ch) {
          found = b;
          break;
        }
      }
      assert.ok(found >= 0, `cp866: символ ${ch} не найден в таблице`);
      bytes.push(found);
    }
    assert.equal(decodeOutput(Buffer.from(bytes)), "Привет");
  }
});

test("file read/edit rejects oversized and non-text files without loading them", async()=>{
  const {truncateSync,rmSync}=await import("node:fs");
  const cwd=tmpCwd();try{
    const big=path.join(cwd,"large.txt");writeFileSync(big,"start");truncateSync(big,17*1024*1024);
    await assert.rejects(readFileTool.execute({path:"large.txt"},{cwd}),/16 МиБ/);
    await assert.rejects(editFileTool.execute({path:"large.txt",old_text:"start",new_text:"lost"},{cwd}),/16 МиБ/);
    writeFileSync(path.join(cwd,"data.bin"),Buffer.from([1,0,2]));
    await assert.rejects(readFileTool.execute({path:"data.bin"},{cwd}),/текстов/);
  }finally{rmSync(cwd,{recursive:true,force:true});}
});

test("search skips oversized files explicitly instead of claiming complete results",async()=>{
  const {truncateSync,rmSync}=await import("node:fs");const {searchFilesTool}=await import("../src/tools/search.ts");
  const cwd=tmpCwd();try{
    const big=path.join(cwd,"large.txt");writeFileSync(big,"needle");truncateSync(big,5*1024*1024);
    writeFileSync(path.join(cwd,"small.txt"),"needle safe");
    const out=await searchFilesTool.execute({query:"needle"},{cwd});
    assert.match(out,/small\.txt:1: needle safe/);assert.match(out,/пропущен/);assert.doesNotMatch(out,/large\.txt:1:/);
    const none=await searchFilesTool.execute({query:"missing"},{cwd});assert.match(none,/пропущен/);
  }finally{rmSync(cwd,{recursive:true,force:true});}
});
