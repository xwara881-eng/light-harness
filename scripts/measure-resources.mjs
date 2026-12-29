#!/usr/bin/env node
// F02: замер RSS процесса, времени до первого вывода и idle RSS.
// Это не измеряет CPU и не включает inference-сервер/модель.

import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const MEASUREMENTS = 5;
const ROOT = fileURLToPath(new URL("..", import.meta.url));

function getProcessMemory(pid) {
  return new Promise((resolve, reject) => {
    const windows = process.platform === "win32";
    const child = windows
      ? spawn("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { stdio: ["ignore", "pipe", "ignore"] })
      : spawn("ps", ["-o", "rss=", "-p", String(pid)], { stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk.toString(); });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) return reject(new Error(`Не удалось получить RSS процесса ${pid}`));
      if (windows) {
        const match = output.match(/"([^\"]+)","(\d+)","[^\"]+","[^\"]+","([^\"]+)"/);
        const rss = match ? parseInt(match[3].replace(/[^\d]/g, ""), 10) : 0;
        return resolve({ rss: Number.isFinite(rss) ? rss : 0 });
      }
      const rss = parseInt(output.trim(), 10);
      resolve({ rss: Number.isFinite(rss) ? rss : 0 });
    });
  });
}

function launchHarness() {
  return spawn(process.execPath, ["src/cli.ts", "--plain"], {
    cwd: ROOT,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, HARNESS_PROVIDER: "mock", HARNESS_SAVE_SESSIONS: "0" },
  });
}

function waitForReady(child, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Harness не вывел стартовый текст за ${timeoutMs} мс`));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.stdout.once("data", () => {
      clearTimeout(timer);
      resolve(performance.now());
    });
  });
}

function waitForClose(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Harness не завершился за ${timeoutMs} мс`));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`Harness завершился: code=${code}, signal=${signal}`));
    });
  });
}

async function stopHarness(child, timeoutMs = 2000) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.stdin.end("/exit\n");
  await waitForClose(child, timeoutMs);
}

async function measureStartup() {
  console.log("=== Замер ресурсов Light Harness ===\n");
  console.log(`Node.js: ${process.version}`);
  console.log(`Platform: ${process.platform} ${process.arch}\n`);
  const startupTimes = [];
  const memorySamples = [];

  for (let i = 0; i < MEASUREMENTS; i++) {
    const started = performance.now();
    const child = launchHarness();
    try {
      const readyAt = await waitForReady(child);
      const startupMs = readyAt - started;
      const pid = child.pid;
      if (!pid) throw new Error("Не удалось получить PID процесса Harness");
      const memory = await getProcessMemory(pid);
      if (!memory.rss) throw new Error(`Не удалось измерить RSS процесса ${pid}`);
      startupTimes.push(startupMs);
      memorySamples.push(memory.rss);
      await stopHarness(child);
      console.log(`Прогон ${i + 1}: первый вывод=${startupMs.toFixed(0)}ms, RSS=${memory.rss} KB`);
    } catch (error) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      throw error;
    }
  }

  const average = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const result = {
    avgStartup: average(startupTimes),
    minStartup: Math.min(...startupTimes),
    maxStartup: Math.max(...startupTimes),
    avgMemory: average(memorySamples),
    minMemory: Math.min(...memorySamples),
    maxMemory: Math.max(...memorySamples),
  };
  console.log("\n=== Результаты ===");
  console.log(`Время до первого вывода (среднее): ${result.avgStartup.toFixed(0)} ms`);
  console.log(`RSS (среднее): ${(result.avgMemory / 1024).toFixed(1)} MB`);
  console.log(`RSS (мин/макс): ${(result.minMemory / 1024).toFixed(1)} / ${(result.maxMemory / 1024).toFixed(1)} MB`);
  return result;
}

async function measureIdleMemory() {
  console.log("\n=== Замер idle RSS (3 секунды) ===");
  const child = launchHarness();
  try {
    await waitForReady(child);
    const pid = child.pid;
    if (!pid) throw new Error("Не удалось получить PID процесса Harness");
    console.log(`PID: ${pid}`);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const memory = await getProcessMemory(pid);
    if (!memory.rss) throw new Error(`Не удалось измерить RSS процесса ${pid}`);
    console.log(`RSS после 3 секунд idle: ${(memory.rss / 1024).toFixed(1)} MB`);
    await stopHarness(child);
    return { idleMemory: memory.rss };
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    throw error;
  }
}

async function main() {
  const startup = await measureStartup();
  const idle = await measureIdleMemory();
  const targetKB = 50 * 1024;
  console.log("\n=== Выводы ===");
  console.log(`RSS Node.js (mock, idle): ~${(idle.idleMemory / 1024).toFixed(1)} MB`);
  console.log(`Время до первого вывода: ~${startup.avgStartup.toFixed(0)} ms`);
  console.log(`Целевой ориентир: ~50 MB; ${idle.idleMemory <= targetKB ? "в пределах ориентира" : "превышен"}.`);

  const report = {
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform} ${process.arch}`,
    measurements: MEASUREMENTS,
    metric: "time-to-first-output",
    startup: { avgMs: startup.avgStartup, minMs: startup.minStartup, maxMs: startup.maxStartup },
    memory: { avgKB: startup.avgMemory, minKB: startup.minMemory, maxKB: startup.maxMemory, idleKB: idle.idleMemory },
  };
  const reportPath = path.join(ROOT, "reports", "F02_resources.json");
  mkdirSync(path.dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(`Отчёт записан: ${reportPath}`);
  return report;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
