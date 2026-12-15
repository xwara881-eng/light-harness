import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { Jobs } from "../src/ui/jobs.ts";

async function waitFor(read: () => string, pattern: RegExp): Promise<string> {
  const deadline = Date.now() + 5000;
  let output = read();
  while (!pattern.test(output) && Date.now() < deadline) {
    await delay(25);
    output = read();
  }
  assert.match(output, pattern);
  return output;
}

test("/jobs collects both streams and the exit code in the chosen workspace", async (t) => {
  const jobs = new Jobs();
  t.after(() => jobs.close());
  const cwd = realpathSync(tmpdir());
  const command = `"${process.execPath}" -e "console.log(process.cwd());console.error('stderr-marker');process.exitCode=7"`;
  assert.match(jobs.command(`start ${command}`, cwd), /#1 · выполняется/);
  const log = await waitFor(() => jobs.command("log 1", cwd), /ошибка · код 7/);
  assert.ok(log.toLowerCase().includes(cwd.toLowerCase()));
  assert.match(log, /stderr-marker/);
  assert.match(jobs.command("", cwd), /код 7/);
});

test("/jobs stops a running command and closes active jobs on exit", async (t) => {
  const jobs = new Jobs();
  t.after(() => jobs.close());
  const cwd = tmpdir();
  const command = `"${process.execPath}" -e "console.log('ready-marker');setTimeout(()=>{},30000)"`;
  jobs.command(`start ${command}`, cwd);
  await waitFor(() => jobs.command("log 1", cwd), /ready-marker/);
  assert.match(jobs.command("stop #1", cwd), /останавливается/);
  await waitFor(() => jobs.command("log 1", cwd), /остановлена/);
  jobs.command(`start ${command}`, cwd);
  await waitFor(() => jobs.command("log 2", cwd), /ready-marker/);
  await jobs.close();
  assert.match(jobs.command("log 2", cwd), /остановлена/);
});
