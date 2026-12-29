#!/usr/bin/env node
// Кроссплатформенный launcher: llama-server + живые тесты харнесса.
//
//   node scripts/run-live.mjs --model <путь к GGUF> [--port 18080] [--ctx 4096]
//       [--gpu-layers 0] [--min-free-mb 2048] [--server <llama-server>]
//       [--ready-timeout 120]
//
// Шаги: проверка GGUF и свободной памяти → запуск llama-server → ожидание
// /health → живые тесты против поднятого сервера → остановка ТОЛЬКО своего
// сервера (чужие inference-серверы не трогаем).
//
// Модели не скачивает и не загружает куда-либо сверх llama-server; чужие
// inference-серверы не останавливает.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { freemem } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const GB = 1024 ** 3;

function parseArgs(argv) {
  const out = {
    model: "",
    port: 18080,
    ctx: 4096,
    gpuLayers: 0,
    minFreeMb: 2048,
    server: "",
    readyTimeout: 120,
    rc6: false,
    mmproj: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--model") out.model = next() ?? "";
    else if (a === "--port") out.port = Number(next());
    else if (a === "--ctx") out.ctx = Number(next());
    else if (a === "--gpu-layers") out.gpuLayers = Number(next());
    else if (a === "--min-free-mb") out.minFreeMb = Number(next());
    else if (a === "--server") out.server = next() ?? "";
    else if (a === "--ready-timeout") out.readyTimeout = Number(next());
    else if (a === "--rc6") out.rc6 = true;
    else if (a === "--mmproj") out.mmproj = next() ?? "";
    else {
      console.error(`Неизвестный аргумент: ${a}`);
      process.exit(2);
    }
  }
  return out;
}

function findServer(explicit) {
  if (explicit) return existsSync(explicit) ? explicit : null;
  if (process.env["LLAMA_SERVER"]) return process.env["LLAMA_SERVER"];
  const probe = spawnSync(process.platform === "win32" ? "where" : "which", ["llama-server"], {
    encoding: "utf8",
  });
  if (probe.status === 0) {
    const first = probe.stdout.split(/\r?\n/).find((l) => l.trim());
    if (first && existsSync(first.trim())) return first.trim();
  }
  return null;
}

/** Свободная VRAM в байтах через nvidia-smi; null, если утилиты нет. */
function vramFreeBytes() {
  const probe = spawnSync("nvidia-smi", ["--query-gpu=memory.free", "--format=csv,noheader,nounits"], {
    encoding: "utf8",
  });
  if (probe.status !== 0) return null;
  const mb = Number(probe.stdout.split(/\r?\n/)[0]?.trim());
  return Number.isFinite(mb) ? mb * 1024 * 1024 : null;
}

function checkMemory(args, modelSize) {
  const freeRam = freemem();
  const needRam = modelSize + args.minFreeMb * 1024 * 1024;
  console.log(
    `Память: модель ${(modelSize / GB).toFixed(2)} GB, свободная RAM ${(freeRam / GB).toFixed(2)} GB, ` +
      `требуется ≥ ${(needRam / GB).toFixed(2)} GB (model + min-free ${args.minFreeMb} MB)`,
  );
  if (args.gpuLayers <= 0) {
    // CPU-режим: веса живут в RAM.
    if (freeRam < needRam) {
      console.error("Недостаточно свободной RAM для CPU-инференса — прервано.");
      process.exit(3);
    }
    return;
  }
  const vram = vramFreeBytes();
  if (vram === null) {
    console.error("nvidia-smi недоступен, а запрошен GPU-оффлоад — прервано (безопаснее CPU).");
    process.exit(3);
  }
  console.log(`Свободная VRAM: ${(vram / GB).toFixed(2)} GB`);
  if (vram < modelSize * 0.5 || freeRam < 2 * GB) {
    console.error("Недостаточно VRAM/RAM для запрошенного Offload — прервано.");
    process.exit(3);
  }
}

async function waitForReady(port, timeoutSec) {
  const url = `http://127.0.0.1:${port}/health`;
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (resp.ok) return true;
    } catch {
      // сервер ещё поднимается
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === "win32") {
    // llama-server is launched directly and owns its inference threads.
    child.kill("SIGKILL");
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        /* уже мёртв */
      }
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.model) {
    console.error("Usage: node scripts/run-live.mjs --model <путь к GGUF> [опции]");
    process.exit(2);
  }
  if (!existsSync(args.model)) {
    console.error(`GGUF не найден: ${args.model}`);
    process.exit(2);
  }
  if (args.mmproj && !existsSync(args.mmproj)) {
    console.error(`Vision-проектор не найден: ${args.mmproj}`);
    process.exit(2);
  }
  const serverBin = findServer(args.server);
  if (!serverBin) {
    console.error(
      "llama-server не найден. Установите llama.cpp (CPU-сборка) или укажите --server <путь> / LLAMA_SERVER.",
    );
    process.exit(2);
  }
  const modelSize = statSync(args.model).size + (args.mmproj ? statSync(args.mmproj).size : 0);
  checkMemory(args, modelSize);

  const serverArgs = [
    "--model", args.model,
    "--host", "127.0.0.1",
    "--port", String(args.port),
    "--ctx-size", String(args.ctx),
    "-ngl", String(args.gpuLayers),
  ];
  const modelId = path.basename(args.model, path.extname(args.model));
  if (args.rc6) serverArgs.push("--alias", modelId, "--parallel", "1", "--reasoning", "off");
  if (args.mmproj) serverArgs.push("--mmproj", args.mmproj);
  console.log(`Запуск: ${serverBin} ${serverArgs.join(" ")}`);
  const server = spawn(serverBin, serverArgs, {
    cwd: ROOT,
    stdio: "inherit",
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  let serverStopped = false;
  const stopServer = () => {
    if (!serverStopped) {
      serverStopped = true;
      killTree(server);
    }
  };
  process.on("SIGINT", () => {
    stopServer();
    process.exit(130);
  });
  process.on("exit", stopServer);

  if (!(await waitForReady(args.port, args.readyTimeout))) {
    console.error(`llama-server не ответил на /health за ${args.readyTimeout} c — останавливаю его.`);
    stopServer();
    process.exit(3);
  }
  console.log(`llama-server готов: http://127.0.0.1:${args.port}`);

  const testArgs = args.rc6 ? ["--test", path.join(HERE, "rc6-live.ts")] : [path.join(HERE, "live.ts")];
  const test = spawn(process.execPath, testArgs, {
    cwd: ROOT,
    stdio: "inherit",
    env: {
      ...process.env,
      HARNESS_PROVIDER: "openai",
      HARNESS_BASE_URL: `http://127.0.0.1:${args.port}/v1`,
      HARNESS_MODEL: modelId,
      HARNESS_RC6_VISION: args.mmproj ? "1" : "0",
    },
  });
  const code = await new Promise((resolve) => test.on("exit", resolve));
  stopServer();
  console.log(`Живые тесты завершены с кодом ${code}; свой llama-server остановлен.`);
  process.exit(code ?? 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
