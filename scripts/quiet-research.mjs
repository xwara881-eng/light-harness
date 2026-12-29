import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Agent } from '../src/agent/loop.ts';
import { createOpenAICompatProvider } from '../src/llm/openai.ts';
import { createWebSearchTool } from '../src/tools/web.ts';

const [server, model] = process.argv.slice(2);
if (!server || !model) throw new Error('Usage: node scripts/quiet-research.mjs llama-server model.gguf');
const url = 'https://www.irena.org/-/media/Files/IRENA/Agency/Publication/2025/Jul/IRENA_TEC_RPGC_in_2024_2025.pdf';
const web = createWebSearchTool();
const args = {url, focus:'LCOE 0.6% onshore wind 3% solar PV'};
const result = await web.execute(args, {cwd:process.cwd()});
const child = spawn(server, ['-m',model,'--alias','quiet','--host','127.0.0.1','--port','18947',
  '-ngl','0','-t','1','-tb','1','--threads-http','1','--poll','0','--prio','-1','-np','1',
  '--no-warmup','--reasoning','off','-c','4096'], {windowsHide:true, stdio:['ignore','pipe','pipe']});
const exit = once(child,'exit');
const signal = AbortSignal.timeout(240000);
try {
  await new Promise((resolve,reject)=>{
    let logs='';
    const check=data=>{
      logs=(logs+data).slice(-2048);
      if (/server is listening|listening on http/i.test(logs)) resolve();
    };
    child.stdout.on('data',check);
    child.stderr.on('data',check);
    exit.then(()=>reject(new Error(logs)),reject);
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  });
  const provider = createOpenAICompatProvider({baseUrl:'http://127.0.0.1:18947/v1',model:'quiet',stream:false,maxTokens:160});
  const agent = new Agent(provider,[web],{mode:'chat-plus',contextTokens:4096,signal,confirm:async()=>false});
  const answer = await agent.send('How did global LCOE change for solar PV and onshore wind in 2024 vs 2023? Give both published percentages, direction, page and URL in one sentence.',[],[
    {type:'tool_call',id:'1',name:'web_search',arguments:JSON.stringify(args)},
    {type:'tool_result',id:'1',name:'web_search',result,ok:true},
  ]);
  console.log(answer);
} finally {
  child.kill();
  await exit;
}
