import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
for (const file of readdirSync(dir).filter(name => name.endsWith('.jsonl'))) {
  const events = readFileSync(join(dir,file),'utf8').trim().split('\n').map(JSON.parse);
  const ofType = type => events.filter(e => e.type === type);
  const usage = ofType('usage');
  const calls = ofType('tool_call');
  const results = ofType('tool_result');
  const pages = results.filter(e => e.ok && e.result.startsWith('Источник: '));
  const failedCommands = results.filter(e => e.name === 'run_shell' && e.ok && /код выхода: (?!0\b)|команда убита по таймауту/.test(e.result));
  const final = events.at(-1);
  const urls = [...new Set(final.answer?.match(/https?:\/\/[^\s)\]]+/g))];
  console.log(file, {
    seconds: final.ms/1000, steps: ofType('step').length, calls: calls.length,
    toolFailures: results.filter(e=>!e.ok).length, failedCommands:failedCommands.length, parseErrors: ofType('tool_parse_error').length,
    peakPrompt: Math.max(0,...usage.map(e=>e.promptTokens??0)),
    generated:usage.reduce((n,e)=>n+(e.completionTokens??0),0),
    opened:pages.length, uniquePages:new Set(pages.map(e=>e.result.split(/[\n#]/)[0])).size, cited:urls.length,
    citedOpened:urls.filter(url=>pages.some(e=>e.result.startsWith('Источник: '+url+'\n'))).length,
    error:final.error, answerLength:final.answer?.length,
  });
  for(const e of calls){
    const result=results.find(r=>r.id===e.id);
    console.log(e.name,e.arguments.slice(0,135),failedCommands.includes(result)?'command failed':result?.ok?'ok':result?.result.slice(0,140));
  }
}
