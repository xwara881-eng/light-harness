import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import readline from "node:readline";
import { createConfirmGate, createPrinter, createSigintHandler, isMainEntry } from "../src/cli.ts";

test("SIGINT: во время запроса отменяет генерацию, в простое завершает CLI", () => {
  const ac = new AbortController();
  let closed = 0;
  let exited: number | undefined;
  let busy = true;
  const handler = createSigintHandler({
    isBusy: () => busy,
    getController: () => ac,
    close: () => closed++,
    exit: (code) => {
      exited = code;
    },
  });
  handler();
  assert.ok(ac.signal.aborted, "во время запроса Ctrl+C отменяет генерацию");
  assert.equal(closed, 0, "readline не закрывается во время запроса");
  assert.equal(exited, undefined);
  busy = false;
  handler();
  assert.equal(closed, 1);
  assert.equal(exited, 0);
});

test("isMainEntry: точка входа распознаётся и через symlink", () => {
  const cliReal = path.resolve("src", "cli.ts");
  const tmp = mkdtempSync(path.join(tmpdir(), "harness-cli-"));
  try {
    assert.ok(isMainEntry(cliReal), "прямой путь должен распознаваться");
    assert.ok(!isMainEntry(path.join(tmp, "other.ts")), "чужой файл — не точка входа");
    assert.ok(!isMainEntry(undefined), "без argv[1] — не точка входа");
    // Настоящий symlink файла (на Windows требует прав/developer mode):
    let linked = false;
    try {
      symlinkSync(cliReal, path.join(tmp, "cli-link.ts"), "file");
      linked = true;
    } catch {
      console.log("(пропуск: не удалось создать symlink файла — прав не хватает)");
    }
    if (linked) {
      assert.ok(isMainEntry(path.join(tmp, "cli-link.ts")), "вход через symlink должен распознаваться");
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

/** Перехватывает вывод process.stdout на время выполнения fn. */
function captureStdout(fn: () => void): string {
  const stdout = process.stdout as unknown as { write: (chunk: string) => boolean };
  const real = stdout.write.bind(process.stdout);
  let out = "";
  stdout.write = (chunk: string): boolean => {
    out += chunk;
    return true;
  };
  try {
    fn();
  } finally {
    stdout.write = real;
  }
  return out;
}

test("printer: служебные строки TOOL: не дублируются в стриминге", () => {
  const p = createPrinter();
  const out = captureStdout(() => {
    p.printEvent({ type: "text_delta", text: 'обычный текст\nTOOL:{"name":"x","arguments":{}}\n' });
  });
  assert.ok(out.includes("обычный текст"), "обычный текст печатается");
  assert.ok(!out.includes("TOOL:"), "служебная строка TOOL: не печатается");
  assert.equal(p.streamedText().length, 'обычный текст\nTOOL:{"name":"x","arguments":{}}\n'.length);
});

test("printer: незавершённая строка сбрасывается перед служебным событием", () => {
  const p = createPrinter();
  const out = captureStdout(() => {
    p.printEvent({ type: "text_delta", text: "частично" });
    p.printEvent({ type: "tool_call", id: "c1", name: "probe", arguments: "{}" });
  });
  assert.ok(out.includes("частично"), "незавершённая строка сброшена");
  assert.ok(out.includes("⚙ probe({})"));
  assert.ok(out.indexOf("частично") < out.indexOf("⚙"), "порядок вывода сохранён");
});

test("printer: обрывок TOOL:-строки перед событием тоже подавляется", () => {
  const p = createPrinter();
  const out = captureStdout(() => {
    p.printEvent({ type: "text_delta", text: 'TOOL:{"name":"x"' });
    p.printEvent({ type: "tool_call", id: "c1", name: "x", arguments: "{}" });
  });
  assert.ok(!out.includes("TOOL:"));
  assert.ok(out.includes("⚙ x({})"));
});

test("printer: после tool-calls сегмент стриминга — только финальный ответ", () => {
  const p = createPrinter();
  captureStdout(() => {
    p.printEvent({ type: "text_delta", text: "промежуточный текст " });
    p.printEvent({ type: "tool_call", id: "c1", name: "probe", arguments: "{}" });
    p.printEvent({ type: "tool_result", id: "c1", name: "probe", ok: true, result: "ок" });
    p.printEvent({ type: "text_delta", text: "финальный ответ" });
  });
  // onLine сравнивает ответ именно с этим сегментом: промежуточный текст
  // в него не попадает, ответ не печатается повторно.
  assert.equal(p.streamedText(), "финальный ответ");
});

test("L09: printer печатает дельту сразу, не waiting за перевод строки", () => {
  const p = createPrinter();
  const real = process.stdout.write;
  let out = "";
  process.stdout.write = ((chunk: string): boolean => {
    out += chunk;
    return true;
  }) as typeof process.stdout.write;
  try {
    p.printEvent({ type: "text_delta", text: "частично" });
    // Дельта уже на экране — без flush и без служебных событий (L09).
    assert.equal(out, "частично");
    p.printEvent({ type: "text_delta", text: " продолжение\n" });
    assert.equal(out, "частично продолжение\n");
    // Служебное событие печатается следом; хвост без \n закрылся бы переводом.
    p.printEvent({ type: "tool_call", id: "c1", name: "x", arguments: "{}" });
    assert.ok(out.includes("⚙ x({})"));
    assert.ok(out.indexOf("частично") < out.indexOf("⚙"), "порядок вывода сохранён");
  } finally {
    process.stdout.write = real;
  }
});

test("printer: удержанный префикс «TOOL» без двоеточия — текст, печатается при flush", () => {
  const p = createPrinter();
  const out = captureStdout(() => {
    p.printEvent({ type: "text_delta", text: "TO" });
    // Конец сегмента: «TO» не может быть маркером TOOL: — печатаем как текст.
    p.flush();
  });
  assert.ok(out.includes("TO"), "удержанный префикс напечатан как текст");
  assert.ok(!out.includes("TOOL:"), "маркер не появился");
});

test("L14: printer помечает скорость как среднюю по запросу", () => {
  const p = createPrinter();
  const out = captureStdout(() => {
    p.printEvent({ type: "usage", promptTokens: 100, completionTokens: 50, elapsedMs: 1000 });
  });
  // elapsed включает prefill и сеть — честная метка «средняя по запросу».
  assert.ok(out.includes("50.0 ток/с (средняя по запросу)"), out);
});

function makeRl(): { rl: readline.Interface; input: PassThrough } {
  const input = new PassThrough();
  const rl = readline.createInterface({ input });
  return { rl, input };
}

test("confirm: не-run_shell подтверждается автоматически", async () => {
  const { rl } = makeRl();
  const gate = createConfirmGate(rl, () => null);
  assert.equal(await gate("read_file", "{}"), true);
  rl.close();
});

test("confirm: ответ y подтверждает, n — отклоняет", async () => {
  const { rl, input } = makeRl();
  const ac = new AbortController();
  const gate = createConfirmGate(rl, () => ac);
  let yes: Promise<boolean> | undefined;
  captureStdout(() => {
    yes = gate("run_shell", "echo да");
  });
  input.write("y\n");
  assert.equal(await yes, true);
  rl.close();

  const { rl: rl2, input: input2 } = makeRl();
  const gate2 = createConfirmGate(rl2, () => new AbortController());
  let no: Promise<boolean> | undefined;
  captureStdout(() => {
    no = gate2("run_shell", "echo нет");
  });
  input2.write("n\n");
  assert.equal(await no, false);
  rl2.close();
});

test("confirm: Ctrl+C во время вопроса отменяет вызов без повисшего слушателя", async () => {
  const { rl, input } = makeRl();
  const ac = new AbortController();
  const gate = createConfirmGate(rl, () => ac);
  let pending: Promise<boolean> | undefined;
  captureStdout(() => {
    pending = gate("run_shell", "опасная команда");
  });
  // Отмена до ответа пользователя
  ac.abort();
  assert.equal(await pending, false);
  // Слушатель вопроса снят: ввод после отмены «съедается» текущим промтом.
  let eaten = false;
  rl.once("line", () => {
    eaten = true;
  });
  input.write("y\n");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(eaten, true, "строка должна обрабатываться, а не зависать в старом вопросе");
  rl.close();
});

test("confirm: уже отменённый сигнал — мгновенный отказ без вопроса", async () => {
  const { rl } = makeRl();
  const ac = new AbortController();
  ac.abort();
  const out = captureStdout(() => {
    const gate = createConfirmGate(rl, () => ac);
    void gate("run_shell", "команда");
  });
  assert.ok(!out.includes("выполнить?"), "вопрос не задаётся");
  rl.close();
});
test("plain /exit and SIGTERM release stdin even when the pipe producer stays open", {timeout: 10000}, async () => {
  const {spawn}=await import("node:child_process");
  const {once}=await import("node:events");
  const {setTimeout: delay}=await import("node:timers/promises");
  const dir=mkdtempSync(path.join(tmpdir(),"lh-cli-exit-"));
  try {
    for (const close of ["/exit", "SIGTERM"] as const) {
      const child=spawn(process.execPath,[path.resolve("src/cli.ts"),"--plain"],{env:{...process.env,HARNESS_PROVIDER:"mock",HARNESS_CONFIG:path.join(dir,"config.json")},stdio:["pipe","pipe","pipe"]});
      let out="";child.stdout!.on("data",b=>{out+=b.toString();});child.stderr!.resume();
      const ac=new AbortController();
      try {
        const deadline=Date.now()+2500;
        while(!out.includes("ты > ")&&Date.now()<deadline)await delay(10);
        assert.match(out,/ты > /);
        const closed=once(child,"close",{signal:ac.signal});
        if(close==="/exit")child.stdin!.write("/exit\n");else child.kill("SIGTERM");
        const result=await Promise.race([closed,delay(2500,undefined,{signal:ac.signal}).then(()=>["timeout"])]);
        if (close === "SIGTERM" && process.platform === "win32") {
          assert.deepEqual(result, [null, "SIGTERM"]);
        } else {
          assert.equal(result[0],close==="/exit"?0:143,`${close} did not exit with pipe open`);
        }
      } finally {ac.abort();child.stdin!.destroy();if(child.exitCode===null&&child.signalCode===null)child.kill("SIGKILL");}
    }
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test("plain input pipe processes every queued request before EOF", async()=>{
  const {spawn}=await import("node:child_process");const {once}=await import("node:events");
  const dir=mkdtempSync(path.join(tmpdir(),"lh-cli-pipe-"));
  try{
    const env={...process.env,HARNESS_PROVIDER:"mock",HARNESS_CONFIG:path.join(dir,"cfg"),HARNESS_MOCK_SCRIPT:JSON.stringify([{content:"unique-one",tool_calls:[]},{content:"unique-two",tool_calls:[]}]),HARNESS_MOCK_DELAY:"50"};
    const child=spawn(process.execPath,[path.resolve("src/cli.ts"),"--plain"],{env,stdio:["pipe","pipe","pipe"]});
    let out="";child.stdout!.on("data",b=>out+=b.toString());child.stderr!.resume();
    child.stdin!.end("first\nsecond\n/exit\n");
    const [code]=await once(child,"close");assert.equal(code,0);
    assert.equal(out.match(/unique-one/g)?.length,1);assert.equal(out.match(/unique-two/g)?.length,1);
    assert.ok(out.indexOf("unique-one")<out.indexOf("unique-two"));
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test("printer displays TOOL examples within a Markdown fence but hides actual marker lines",()=>{
  const p=createPrinter();const out=captureStdout(()=>{
    p.printEvent({type:"text_delta",text:"`"});p.printEvent({type:"text_delta",text:"``json\n"});
    p.printEvent({type:"text_delta",text:'TOOL:{"name":"example"}\n```\n'});
    p.printEvent({type:"text_delta",text:'TOOL:{"name":"actual"}\n'});p.flush();
  });
  assert.match(out,/TOOL:\{"name":"example"\}/);assert.doesNotMatch(out,/actual/);
});
