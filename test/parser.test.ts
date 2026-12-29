import test from "node:test";
import assert from "node:assert/strict";
import { parseToolArgs, parseTextToolCalls } from "../src/tools/parser.ts";

test("строгий JSON", () => {
  const r = parseToolArgs('{"path": "a.txt", "limit": 5}');
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.args["path"], "a.txt");
    assert.equal(r.args["limit"], 5);
    assert.equal(r.repaired, false);
  }
});

test("хвостовая запятая", () => {
  const r = parseToolArgs('{"path": "a.txt",}');
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.args["path"], "a.txt");
});

test("JSON внутри ```json-блока", () => {
  const r = parseToolArgs('Вот вызов:\n```json\n{"path": "a.txt"}\n```\nНадеюсь, верно.');
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.args["path"], "a.txt");
});

test("объект с мусором вокруг", () => {
  const r = parseToolArgs('Sure! {"path": "a.txt"} hope that works');
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.args["path"], "a.txt");
});

test("незакрытая скобка", () => {
  const r = parseToolArgs('{"path": "a.txt"');
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.args["path"], "a.txt");
});

test("сырой перенос строки внутри строки", () => {
  const r = parseToolArgs('{"content": "line1\nline2"}');
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.args["content"], "line1\nline2");
});

test("вложенные массивы и объекты", () => {
  const r = parseToolArgs('{"items": [{"a": 1}, {"b": [2, 3]}],}');
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.args["items"], [{ a: 1 }, { b: [2, 3] }]);
});

test("пропуск: не JSON вообще", () => {
  const r = parseToolArgs("просто текст без всякого json");
  assert.equal(r.ok, false);
});

test("пустая строка — пустые аргументы", () => {
  const r = parseToolArgs("");
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.args, {});
});

test("объект passthrough (сервер прислал не строку)", () => {
  const r = parseToolArgs({ path: "a.txt" });
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.args["path"], "a.txt");
});

test("экранированные кавычки внутри строк", () => {
  const r = parseToolArgs('{"s": "он сказал \\"привет\\""}');
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.args["s"], 'он сказал "привет"');
});

test("запятые внутри строк не трогаются ремонтом", () => {
  // строгий разбор падает из-за хвостовой запятой; ремонт не должен трогать
  // запятые внутри строкового значения "x, y,]"
  const r = parseToolArgs('{"s": "x, y,]",}');
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.args["s"], "x, y,]");
});

test("оборванная строка не закрывается и не угадывается", () => {
  const r = parseToolArgs('{"path": "a.txt');
  assert.equal(r.ok, false, "ремонт не имеет права домысливать содержимое строки");
});

test("оборванная строка в ```json-блоке — ошибка, а не выдумка", () => {
  const r = parseToolArgs('```json\n{"content": "незакрытая\n```');
  assert.equal(r.ok, false);
});

test("parseTextToolCalls находит вызов с маркером TOOL:", () => {
  const calls = parseTextToolCalls('Сейчас прочитаю файл:\nTOOL:{"name": "read_file", "arguments": {"path": "x.txt"}}');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "read_file");
  assert.deepEqual(calls[0].arguments, { path: "x.txt" });
});

test("parseTextToolCalls игнорирует JSON-примеры и цитаты в тексте", () => {
  assert.deepEqual(parseTextToolCalls('Вот данные: {"path": "x.txt"}'), []);
  assert.deepEqual(parseTextToolCalls('Пример вызова: {"name": "read_file", "arguments": {"path": "x.txt"}} — так не делай'), []);
  assert.deepEqual(parseTextToolCalls("```json\n{\"name\": \"write_file\", \"arguments\": {}}\n```"), []);
});

test("parseTextToolCalls: несколько маркерных строк и дедупликация", () => {
  const calls = parseTextToolCalls(
    'TOOL:{"name":"read_file","arguments":{"path":"a.txt"}}\n' +
      'TOOL:{"name":"read_file","arguments":{"path":"a.txt"}}\n' +
      'TOOL:{"name":"write_file","arguments":{"path":"b.txt","content":"x"}}',
  );
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c.name), ["read_file", "write_file"]);
});

test("parseTextToolCalls: битая маркерная строка игнорируется, не угадывается", () => {
  assert.deepEqual(parseTextToolCalls('TOOL:{сломанный json'), []);
  assert.deepEqual(parseTextToolCalls("TOOL:"), []);
});
test("textual TOOL examples inside fenced or indented Markdown are not commands",()=>{
  const example='TOOL:{"name":"write_file","arguments":{"path":"demo.txt","content":"example"}}';
  assert.deepEqual(parseTextToolCalls('```json\n'+example+'\n```'),[]);
  assert.deepEqual(parseTextToolCalls('~~~text\n'+example+'\n~~~'),[]);
  assert.deepEqual(parseTextToolCalls('    '+example),[]);
  assert.deepEqual(parseTextToolCalls('```\n'+example+'\n'),[]);
  const real='TOOL:{"name":"read_file","arguments":{"path":"real.txt"}}';
  assert.deepEqual(parseTextToolCalls('````\n```\n'+example+'\n````\n'+real),[{name:"read_file",arguments:{path:"real.txt"}}]);
});
