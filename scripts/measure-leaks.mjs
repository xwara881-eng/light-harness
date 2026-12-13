#!/usr/bin/env node
// Проверка отсутствия утечек памяти при длительных сессиях (решение
// владельца 2026-12-12: 64 МБ — baseline Node.js, не жёсткий предел;
// измерять дополнительное потребление Harness и контролировать утечки).
//
// Методика: прогоняем длинную сессию на mock-провайдере (без сети и модели):
// много агентных ходов с tool-calls, стримингом и компактизацией истории.
// Периодически замеряем RSS/heap процесса и число слушателей/таймеров.
// Критерий: рост после «прогрева» (первые ходы) не линеен и не бесконечен.

import { Agent } from "../src/agent/loop.ts";
import { createMockProvider, textResponse, toolCallResponse } from "../src/llm/mock.ts";
import { builtinTools } from "../src/tools/registry.ts";
import { performance } from "node:perf_hooks";
import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const TURNS = 200; // число агентных ходов «длинной сессии»
const SAMPLE_EVERY = 20; // замер каждые N ходов
const HISTORY_CAP = 40; // ограничиваем историю в агенте, имитируя компактизацию

function mb(bytes) {
  return (bytes / 1024 / 1024).toFixed(1);
}

function sample(label) {
  const mem = process.memoryUsage();
  const listeners = {
    sigint: process.listenerCount("SIGINT"),
    resize: process.stdout.listenerCount?.("resize") ?? 0,
  };
  const activeResources = process.getActiveResourcesInfo
    ? process.getActiveResourcesInfo().length
    : -1;
  return {
    label,
    rss: mem.rss,
    heapUsed: mem.heapUsed,
    external: mem.external,
    ...listeners,
    activeResources,
  };
}

function formatSample(s) {
  return `${s.label.padEnd(14)} RSS=${mb(s.rss)} MB  heap=${mb(s.heapUsed)} MB  ext=${mb(s.external)} MB  listeners=${s.sigint}/${s.resize}  resources=${s.activeResources}`;
}

async function main() {
  console.log("=== Проверка утечек: длинная сессия (mock-провайдер) ===");
  console.log(`Ходов: ${TURNS}, замер каждые ${SAMPLE_EVERY}, Node ${process.version}\n`);

  // Скриптованные ответы: чередуем текст и tool-calls, как в реальной сессии
  const responses = [];
  for (let i = 0; i < TURNS; i++) {
    if (i % 3 === 0) {
      responses.push(toolCallResponse("read_file", { path: "nonexistent.txt" }, `call_${i}`));
    } else if (i % 3 === 1) {
      responses.push(textResponse(`Ответ ${i}: всё выполнено.`));
    } else {
      responses.push(textResponse(`Ответ ${i}: завершаю задачу.`));
    }
  }
  // После исчерпания очереди mock отдаёт «(mock: конец скрипта)» — тоже текст.

  const provider = createMockProvider(responses);
  const tools = builtinTools();

  let eventCount = 0;
  const agent = new Agent(provider, tools, {
    maxSteps: 6,
    contextTokens: 2048, // включаем компактизацию истории
    onEvent: () => {
      eventCount++;
    },
  });

  const samples = [];
  const start = performance.now();
  samples.push(sample("start"));

  for (let i = 0; i < TURNS; i++) {
    await agent.send(`Ход ${i}: проверь файл и ответь.`);
    // Имитация компактизации: обрезаем историю, как это делает context.ts
    if (agent.history.length > HISTORY_CAP) {
      const system = agent.history[0];
      agent.history = [system, ...agent.history.slice(-Math.floor(HISTORY_CAP / 2))];
    }
    if ((i + 1) % SAMPLE_EVERY === 0) {
      // Даём event loop разгрузиться перед замером
      await new Promise((r) => setTimeout(r, 10));
      if (global.gc) global.gc(); // только при запуске с --expose-gc
      samples.push(sample(`turn ${i + 1}`));
    }
  }

  const elapsed = performance.now() - start;
  samples.push(sample("final"));

  for (const s of samples) console.log(formatSample(s));

  // Анализ: сравниваем первый замер после прогрева и финальный
  const warmup = samples[1]; // после первых SAMPLE_EVERY ходов
  const final = samples[samples.length - 1];
  const rssGrowth = final.rss - warmup.rss;
  const heapGrowth = final.heapUsed - warmup.heapUsed;

  console.log("\n=== Выводы ===");
  console.log(`Время прогона: ${(elapsed / 1000).toFixed(1)} с, событий агента: ${eventCount}`);
  console.log(`RSS: прогрев=${mb(warmup.rss)} MB → финал=${mb(final.rss)} MB (рост ${mb(rssGrowth)} MB за ${TURNS - SAMPLE_EVERY} ходов)`);
  console.log(`Heap: прогрев=${mb(warmup.heapUsed)} MB → финал=${mb(final.heapUsed)} MB (рост ${mb(heapGrowth)} MB)`);
  console.log(`Слушатели SIGINT: ${final.sigint}, resize: ${final.resize} (ожидаемо 0/0 в чистом ядре)`);

  // Простой критерий: рост heap после прогрева не должен превышать ~1 МБ на 10 ходов
  const turnsAfterWarmup = TURNS - SAMPLE_EVERY;
  const heapPer10MB = ((heapGrowth / turnsAfterWarmup) * 10) / 1024 / 1024;
  const leakSuspected = heapPer10MB > 1;
  console.log(`Heap-рост на 10 ходов: ${heapPer10MB.toFixed(3)} MB — ${leakSuspected ? "ПОДОЗРЕНИЕ НА УТЕЧКУ" : "в пределах нормы"}`);

  // Сохраняем отчёт
  const reportDir = path.join(import.meta.dirname, "..", "reports");
  mkdirSync(reportDir, { recursive: true });
  const report = {
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    turns: TURNS,
    sampleEvery: SAMPLE_EVERY,
    elapsedMs: elapsed,
    eventCount,
    samples,
    verdict: leakSuspected ? "suspected-leak" : "ok",
    heapGrowthPer10TurnsMB: heapPer10MB,
  };
  const reportPath = path.join(reportDir, "leak-check.json");
  writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
  console.log(`\nОтчёт: ${reportPath}`);

  process.exitCode = leakSuspected ? 1 : 0;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});