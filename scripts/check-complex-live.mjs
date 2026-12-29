import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const cwd=resolve(process.argv[2]);
const { total, summarize }=await import(pathToFileURL(join(cwd,'ledger.mjs')));
const dir=mkdtempSync(join(tmpdir(),'ledger-check-'));
const row={id:'1',tag:'еда',cents:50};
const rows=[row,{...row,id:'2',cents:-70},{...row,tag:'other',cents:99}];
const expected={total:-20,byTag:{еда:-20}};
const json=value=>JSON.parse(JSON.stringify(value));
const cli=(data)=>{
  const file=join(dir,'мои записи.json');
  writeFileSync(file,data);
  return spawnSync(process.execPath,['cli.mjs',file],{cwd,encoding:'utf8',timeout:5000});
};
const checks={
  legacy:()=>assert.equal(total([{cents:8},{cents:-3}]),5),
  empty:()=>assert.deepEqual(json(summarize([])),{total:0,byTag:{}}),
  groups:()=>assert.deepEqual(json(summarize(structuredClone(rows))),expected),
  special:()=>assert.deepEqual(json(summarize([{...row,tag:'__proto__'}])),{total:50,byTag:{['__proto__']:50}}),
  zero:()=>assert.deepEqual(json(summarize([{...row,cents:0}])),{total:0,byTag:{еда:0}}),
  duplicate:()=>assert.throws(()=>summarize([row,{...row,cents:0.25}]),TypeError),
  invalidStrings:()=>{for(const key of ['id','tag'])for(const v of ['', ' \t', 4])assert.throws(()=>summarize([{...row,[key]:v}]),TypeError)},
  invalidAmounts:()=>{for(const cents of [2**53,NaN,1.5,'4'])assert.throws(()=>summarize([{...row,cents}]),TypeError)},
  cli:()=>{const r=cli(JSON.stringify(rows));assert.equal(r.status,0);assert.equal(r.stdout.trim().split('\n').length,1);assert.deepEqual(JSON.parse(r.stdout),expected)},
  errors:()=>{for(const data of ['{','{}','[null]']){const r=cli(data);assert.equal(r.status,2);assert.equal(r.stdout,'');assert.ok(r.stderr.trim())}},
};
try {
  for(const [name,check] of Object.entries(checks)){
    try {check();console.log('PASS',name)}catch(e){console.log('FAIL',name,e.message);process.exitCode=1}
  }
} finally {rmSync(dir,{recursive:true,force:true})}
