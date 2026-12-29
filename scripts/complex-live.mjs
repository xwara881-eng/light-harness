import { mkdirSync, writeFileSync, appendFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Agent } from '../src/agent/loop.ts';
import { modeTools } from '../src/tools/registry.ts';
import { createWebSearchTool, resolveWebSearchSettings } from '../src/tools/web.ts';
import { loadConfig, resolveSettings, applySettingsToEnv } from '../src/ui/config.ts';
import { resolveProviderFromEnv } from '../src/llm/resolve.ts';

const config = loadConfig(), settings = resolveSettings(config);
applySettingsToEnv(settings, process.env);
const {provider,counter,contextTokens,generationReserve} = await resolveProviderFromEnv();
const root = mkdtempSync(join(process.cwd(),'reports','complex-'));
console.log(root, settings.model,contextTokens);
const tasks = {
  climate: 'Сравни оценки потепления за 2024 год у Copernicus и WMO относительно 1850–1900. Найди числа, неопределённость, объясни расхождение и что это значит для цели Парижского соглашения.',
  build: 'Доработай Node ESM проект без зависимостей. Исправь total(rows) в ledger.mjs (сумма целых cents). Добавь export summarize(rows), возвращает {total,byTag}, byTag — объект сумм по tag. Учитывай только первое появление каждого id. До дедупликации проверяй каждую строку: id и tag непустые строки без одних пробелов, cents безопасное целое со знаком, иначе TypeError. Поддержи tag __proto__, пустой список и Unicode. Создай cli.mjs: node cli.mjs путь читает JSON массив, stdout одна строка JSON summarize, при ошибке exit 2, краткий stderr, пустой stdout. Напиши README.md с примером и минимум 4 теста в extra.test.mjs. Сначала изучи файлы и воспроизведи ошибку. Не меняй base.test.mjs. Для проверки разрешена только команда node --test. Запусти её и после правок. Кратко сообщи результат.',
  tech: 'Оцени переход проекта с Node.js 20 на 22 или 24 по состоянию на 1 июня 2026. Сведи в таблицу фазы поддержки, даты EOL и с какой версии каждой ветки можно запускать .ts без флагов. Разбери ограничения enum и tsconfig, предложи выбор для продакшена.',
  energy: 'По отчётам IRENA Renewable Power Generation Costs сравни мировой средневзвешенный LCOE новых utility-scale солнечных PV и наземных ветростанций за 2023 и 2024. Покажи USD/kWh, изменение в процентах, проверь пересмотр базы 2023 между отчётами и объясни, можно ли считать LCOE тарифом.'
};
for (const [id,task] of Object.entries(tasks)) {
  if(process.argv.length>2 && !process.argv.slice(2).includes(id)) continue;
  const build=id==='build', mode=build?'high':'chat-plus';
  const resume=build && process.env.LEDGER_RESUME;
  const cwd=build?resume||mkdtempSync(join(tmpdir(),'ledger-live-')):join(root,id);
  if(build) console.log('Build workspace',cwd);
  else mkdirSync(cwd);
  if(build && !resume){
    writeFileSync(join(cwd,'ledger.mjs'),'export function total(rows) { return rows.reduce((n,row)=>n-row.cents,0); }\n');
    writeFileSync(join(cwd,'base.test.mjs'),`import {test} from 'node:test';\nimport assert from 'node:assert/strict';\nimport {total} from './ledger.mjs';\ntest('legacy',()=>assert.equal(total([{cents:8},{cents:-3}]),5));\n`);
  }
  const prompt=task+(build?' Среда Windows, head отсутствует. Для run_shell передавай строго {"command":"node --test"}, без перенаправлений и конвейеров.':' Проведи глубокое веб-исследование. Открой минимум два первоисточника, дай прямые ссылки рядом с выводами, укажи пробелы, до 350 слов.')+(resume?' Продолжи прерванную работу с текущих файлов. Ошибка уже воспроизведена и исправлена. Проверь, что осталось, заверши и прогони тесты.':'');
  const start=Date.now(), log=e=>appendFileSync(join(root,id+'.jsonl'),JSON.stringify({ms:Date.now()-start,...e})+'\n');
  log({prompt,mode,model:settings.model,contextTokens,generationReserve});
  const web=createWebSearchTool({},()=>resolveWebSearchSettings(process.env,config.searchProvider));
  const agent=new Agent(provider,modeTools(mode,web),{mode,cwd,contextTokens,generationReserve,tokenCounter:counter,maxSteps:settings.maxSteps,signal:AbortSignal.timeout(1200000),
    confirm:async(name,raw)=>name==='run_shell'?JSON.parse(raw).command==='node --test':build?name!=='web_search':name==='web_search',
    onEvent:e=>{if(!['reasoning','text_delta'].includes(e.type))log(e)} });
  try {const answer=await agent.send(prompt);log({answer});writeFileSync(join(root,id+'.md'),answer)}catch(e){log({error:e.message})}
  console.log(id,Date.now()-start);
}
