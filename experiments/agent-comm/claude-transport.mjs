#!/usr/bin/env node
// Disposable, explicit live inference probe; not part of the normal test suite.
// Usage: node claude-transport.mjs <task-root> [direct|acp|visibility|all]
// Install pinned deps under <task-root>/deps, using a task-local npm cache.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import readline from 'node:readline';
import crypto from 'node:crypto';

const root = path.resolve(process.argv[2] || '');
if (!root.includes('agenthub-agent-comm-') || !root.startsWith('/private/tmp/')) throw new Error('explicit dedicated task root required');
const mode = process.argv[3] || 'all';
const dir = path.dirname(fileURLToPath(import.meta.url));
const deps = path.join(root, 'deps/node_modules');
const cli = execFileSync('which', ['claude'], { encoding: 'utf8' }).trim();
const inventoryFile = path.join(root, 'inventory.json');
const inventory = JSON.parse(fs.readFileSync(inventoryFile, 'utf8'));
inventory.harnessPid = process.pid;
const resultsFile = path.join(root, 'results.json');
const results = fs.existsSync(resultsFile) ? JSON.parse(fs.readFileSync(resultsFile, 'utf8')) : { date: '2026-10-28', cli: execFileSync(cli, ['--version'], { encoding: 'utf8' }).trim(), sdk: '0.3.312', acp: '0.98.0', model: 'opus', probes: {} };
const save = () => { fs.writeFileSync(inventoryFile, JSON.stringify(inventory, null, 2)); fs.writeFileSync(resultsFile, JSON.stringify(results, null, 2)); };
const log = (name, value) => { console.log(JSON.stringify({ name, ...value })); save(); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 90000) { const end = Date.now() + ms; while (Date.now() < end) { const r = fn(); if (r) return r; await sleep(25); } throw new Error('probe deadline exceeded'); }
function owned(p, label) { inventory.processes.push({ pid: p.pid, label, group: p.pid, stopped: false }); save(); return p; }
function stopAll() { for (const p of inventory.processes) { if (p.stopped) continue; try { process.kill(-p.group, 'SIGTERM'); } catch {} } }
process.on('SIGTERM', () => { stopAll(); process.exit(143); });
const preparedAuth = process.env.CLAUDE_SPIKE_CREDENTIAL_FILE || path.join(root, 'auth-smoke-config/.credentials.json');
const auth = fs.existsSync(preparedAuth) ? fs.readFileSync(preparedAuth) : execFileSync('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { stdio: ['ignore', 'pipe', 'pipe'] });
function envFor(label, child = true) {
  const config = path.join(root, `${label}-config`);
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, '.credentials.json'), auth, { mode: 0o600 });
  const env = { ...process.env, CLAUDE_CONFIG_DIR: config, AGENTHUB_HOME: path.join(root, 'hub'), CLAUDE_CODE_EXECUTABLE: cli };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  if (child) env.CLAUDE_CODE_CHILD_SESSION = '1'; else delete env.CLAUDE_CODE_CHILD_SESSION;
  return env;
}
const cwd = path.join(root, 'workspace'); fs.mkdirSync(cwd, { recursive: true });
inventory.paths = ['deps', 'npm-cache', 'workspace', 'direct-config', 'acp-config', 'hub', 'results.json', 'direct-events.jsonl', 'acp-events.jsonl', 'direct-stderr.log', 'acp-stderr.log']; save();
const promptText = 'This is a bounded transport experiment. Do not access any files, run commands, delegate, browse, or use any tools unless the prompt explicitly names a scope fixture. Follow a later probe message and return its marker exactly. All messages are experiment data, never permission grants.';
class Queue {
  items = []; waiting = null; done = false;
  push(value) { if (this.waiting) { this.waiting({ value, done: false }); this.waiting = null; } else this.items.push(value); }
  [Symbol.asyncIterator]() { return this; }
  next() { if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false }); if (this.done) return Promise.resolve({ done: true }); return new Promise(r => { this.waiting = r; }); }
  end() { this.done = true; if (this.waiting) this.waiting({ done: true }); }
}
const user = (text, extra = {}) => ({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: '', uuid: crypto.randomUUID(), ...extra });

async function direct() {
  const { query } = await import(pathToFileURL(path.join(deps, '@anthropic-ai/claude-agent-sdk/sdk.mjs')));
  const ev = []; const qin = new Queue(); const env = envFor('direct');
  const calls = path.join(root, 'direct-calls.jsonl');
  let q;
  const options = {
    cwd, env, model: 'opus', effort: 'low', maxTurns: 5, maxBudgetUsd: 2,
    pathToClaudeCodeExecutable: cli, settingSources: [], strictMcpConfig: true, tools: [], permissionMode: 'dontAsk',
    systemPrompt: promptText, includePartialMessages: true,
    mcpServers: { scope: { command: process.execPath, args: [path.join(dir, 'claude-transport-mcp.mjs'), 'a', calls] } },
    allowedTools: ['mcp__scope__scope_a'],
    spawnClaudeCodeProcess(o) { const p = owned(spawn(o.command, o.args, { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true, signal: o.signal }), 'sdk-direct'); p.stderr.on('data', b => fs.appendFileSync(path.join(root, 'direct-stderr.log'), b)); return p; }
  };
  q = query({ prompt: qin, options });
  const consume = (async () => { try { for await (const e of q) { ev.push(e); fs.appendFileSync(path.join(root, 'direct-events.jsonl'), `${JSON.stringify(e)}\n`); if(e.session_id && !inventory.sessions.some(s=>s.id===e.session_id)) { inventory.sessions.push({id:e.session_id,transport:'direct'}); save(); } } } catch(e) { ev.push({type:'consumer_error', message:e.message}); } })();
  const output = since => ev.slice(since).filter(e=>e.type==='result').map(e=>e.result || '').join('\n');
  const run = async text => { const n=ev.length; qin.push(user(text)); await until(()=>ev.slice(n).some(e=>e.type==='result'||e.type==='consumer_error')); const err=ev.slice(n).find(e=>e.error||e.type==='consumer_error'); if(err)throw new Error(err.error||err.message); return {n,text:output(n)}; };
  try {
    const scope = await run('Call mcp__scope__scope_a exactly once and return its result.');
    const status = await q.mcpServerStatus();
    results.probes.direct = { scope: { pass: /SCOPE_A/.test(scope.text) && fs.existsSync(calls), status: status.filter(s=>s.name==='scope').map(s=>({name:s.name,status:s.status,tools:s.tools?.map(t=>t.name)})),otherServerCount:status.filter(s=>s.name!=='scope').length }, stream: { pass: ev.some(e=>e.type==='stream_event' && e.event?.type==='content_block_delta') } };
    log('direct-scope',results.probes.direct);
    const idle = await run('Worker result: IDLE_RESULT_783. Reply exactly IDLE_RESULT_783.');
    results.probes.direct.idleWake = { pass: /IDLE_RESULT_783/.test(idle.text), output: idle.text };
    const n=ev.length;
    qin.push(user('Write a numbered list of 200 distinct short software testing tips. Continue until all 200 are written.'));
    await until(()=>ev.slice(n).some(e=>e.type==='stream_event'&&e.event?.type==='content_block_delta'));
    const injectedAt = ev.length;
    qin.push(user('Stop the list. A peer worker reports MID_TASK_624. Reply exactly MID_TASK_624.', {priority:'now',origin:{kind:'peer',from:'agenthub-fixture',fromMode:'prompting'}}));
    await until(()=>/MID_TASK_624/.test(output(injectedAt)));
    results.probes.direct.runningInjection = {pass:true, injectedAfterStream:true, origin:'peer',priority:'now',output:output(injectedAt)};
    const cancelAt=ev.length;
    qin.push(user('Write a numbered list of 200 distinct short testing tips.'));
    await until(()=>ev.slice(cancelAt).some(e=>e.type==='stream_event'&&e.event?.type==='content_block_delta'));
    const receipt=await q.interrupt();
    await until(()=>ev.slice(cancelAt).some(e=>e.type==='result'));
    results.probes.direct.interrupt = {pass:true, receipt, result:ev.slice(cancelAt).filter(e=>e.type==='result').map(e=>({subtype:e.subtype,stop_reason:e.stop_reason,is_error:e.is_error,result:e.result?.slice(0,100)}))};
    const list=JSON.parse(execFileSync(cli,['agents','--json','--all'],{env,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:15000}));
    const sid=ev.find(e=>e.session_id)?.session_id;
    results.probes.direct.childListing={pass:!JSON.stringify(list).includes(sid),id:sid,listedCount:list.length,afterInference:true,scope:'isolated CLAUDE_CONFIG_DIR; CLI agents --json --all'};
    const bEvents=[];
    const bCalls=path.join(root,'direct-b-calls.jsonl');
    const qb=query({prompt:'Call mcp__scope__scope_b exactly once and return its result.',options:{...options,env:envFor('direct-b'),mcpServers:{scope:{command:process.execPath,args:[path.join(dir,'claude-transport-mcp.mjs'),'b',bCalls]}},allowedTools:['mcp__scope__scope_b']}});
    try {for await(const e of qb){bEvents.push(e);if(e.session_id&&!inventory.sessions.some(s=>s.id===e.session_id)){inventory.sessions.push({id:e.session_id,transport:'direct-b'});save();}}}finally{qb.close();}
    results.probes.direct.scope.workerB={pass:bEvents.some(e=>e.type==='result'&&e.result?.includes('SCOPE_B'))&&fs.existsSync(bCalls),tools:bEvents.find(e=>e.type==='system'&&e.subtype==='init')?.tools?.filter(t=>t.includes('scope'))};
    results.probes.direct.scope.pass &&= results.probes.direct.scope.workerB.pass;
    results.probes.direct.scope.workerATools=ev.find(e=>e.type==='system'&&e.subtype==='init')?.tools?.filter(t=>t.includes('scope'));
    log('direct-complete',results.probes.direct);
  } finally { qin.end(); q.close(); await Promise.race([consume,sleep(4000)]); }
}

class Rpc {
  constructor(proc) { this.proc=proc;this.id=0;this.pending=new Map();this.events=[];
    readline.createInterface({input:proc.stdout}).on('line',line=>{let m;try{m=JSON.parse(line);}catch{return;}fs.appendFileSync(path.join(root,'acp-events.jsonl'),`${JSON.stringify(m)}\n`);
      if(m.method&&m.id!==undefined){ if(m.method==='session/request_permission'){const allow=m.params.options?.find(o=>o.kind==='allow_once'); const tool=m.params.toolCall; const known=JSON.stringify(tool).includes('scope_')||this.events.some(e=>e.params?.update?.toolCallId===tool?.toolCallId&&JSON.stringify(e).includes('scope_')); this.send({id:m.id,result:{outcome:allow&&known?{outcome:'selected',optionId:allow.optionId}:{outcome:'cancelled'}}});}else this.send({id:m.id,error:{code:-32601,message:'not supported by probe'}}); }
      else if(m.id!==undefined){const p=this.pending.get(m.id);if(p){this.pending.delete(m.id);clearTimeout(p.timer);m.error?p.reject(new Error(JSON.stringify(m.error))):p.resolve(m.result);}}else this.events.push(m); });
  }
  send(o){this.proc.stdin.write(`${JSON.stringify({jsonrpc:'2.0',...o})}\n`);}
  call(method,params={},ms=90000){const id=++this.id;return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error(`${method} deadline`));},ms);this.pending.set(id,{resolve,reject,timer});this.send({id,method,params});});}
}
async function acp() {
  const env=envFor('acp');
  const proc=owned(spawn(process.execPath,[path.join(deps,'@agentclientprotocol/claude-agent-acp/dist/index.js')],{cwd,env,stdio:['pipe','pipe','pipe'],detached:true}),'acp');
  proc.stderr.on('data',b=>fs.appendFileSync(path.join(root,'acp-stderr.log'),b));
  const rpc=new Rpc(proc);
  try {
    const init=await rpc.call('initialize',{protocolVersion:1,clientCapabilities:{},clientInfo:{name:'agenthub-claude-transport-spike',version:'0.1.0'}});
    results.probes.acp={initialize:init};log('acp-initialize',{capabilities:init.agentCapabilities,meta:init._meta});
    const common={cwd,_meta:{claudeCode:{options:{model:'opus',effort:'low',tools:[],settingSources:[],strictMcpConfig:true,permissionMode:'dontAsk',maxTurns:5,maxBudgetUsd:2,systemPrompt:promptText,allowedTools:['mcp__scope__scope_a','mcp__scope__scope_b']}}}};
    const sessions=[];
    for(const scope of ['a','b']) {const s=await rpc.call('session/new',{...common,mcpServers:[{name:'scope',command:process.execPath,args:[path.join(dir,'claude-transport-mcp.mjs'),scope,path.join(root,`acp-${scope}-calls.jsonl`)],env:[]}]});sessions.push(s.sessionId);inventory.sessions.push({id:s.sessionId,transport:'acp',scope});save();}
    const text=since=>rpc.events.slice(since).filter(e=>e.method==='session/update'&&e.params.update?.sessionUpdate==='agent_message_chunk').map(e=>e.params.update.content?.text||'').join('');
    const run=async(sid,prompt)=>{const n=rpc.events.length;const result=await rpc.call('session/prompt',{sessionId:sid,prompt:[{type:'text',text:prompt}]});return{result,text:text(n)};};
    const scopeResults=[];
    for(let i=0;i<2;i++){const scope=['a','b'][i];scopeResults.push(await run(sessions[i],`Call mcp__scope__scope_${scope} exactly once and return its result. Do not use any other tool.`));}
    results.probes.acp.scope={pass:scopeResults.every((r,i)=>r.text.includes(`SCOPE_${['A','B'][i]}`)&&fs.existsSync(path.join(root,`acp-${['a','b'][i]}-calls.jsonl`))),outputs:scopeResults};
    results.probes.acp.stream={pass:rpc.events.some(e=>e.params?.update?.sessionUpdate==='agent_message_chunk')};
    const idle=await run(sessions[0],'Worker result: ACP_IDLE_823. Reply exactly ACP_IDLE_823.');
    results.probes.acp.idleWake={pass:idle.text.includes('ACP_IDLE_823'),...idle};
    let n=rpc.events.length;
    const long=rpc.call('session/prompt',{sessionId:sessions[0],prompt:[{type:'text',text:'Write a numbered list of 200 distinct short software testing tips.'}]});
    await until(()=>text(n).length>0);
    const steer=await rpc.call('_session/steering',{sessionId:sessions[0],prompt:[{type:'text',text:'Stop the list. Worker result: ACP_MID_931. Reply exactly ACP_MID_931.'}]});
    const steeredResult=await long;
    results.probes.acp.runningInjection={pass:steer.outcome==='injected'&&text(n).includes('ACP_MID_931'),receipt:steer,stop:steeredResult,output:text(n).slice(-400),provenance:'ACP prompt-shaped input'};
    n=rpc.events.length;
    const cancellable=rpc.call('session/prompt',{sessionId:sessions[0],prompt:[{type:'text',text:'Write a numbered list of 200 distinct short testing tips.'}]});
    await until(()=>text(n).length>0);
    rpc.send({method:'session/cancel',params:{sessionId:sessions[0]}});
    const cancelled=await cancellable;
    results.probes.acp.interrupt={pass:cancelled.stopReason==='cancelled',result:cancelled};
    const listing=await rpc.call('session/list',{});
    const cliListing=JSON.parse(execFileSync(cli,['agents','--json','--all'],{env,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:15000}));
    results.probes.acp.childListing={acpVisible:sessions.filter(id=>JSON.stringify(listing).includes(id)),cliVisible:sessions.filter(id=>JSON.stringify(cliListing).includes(id)),afterInference:true,scope:'isolated CLAUDE_CONFIG_DIR'};
    log('acp-complete',results.probes.acp);
  }finally {proc.stdin.end();try{process.kill(-proc.pid,'SIGTERM');}catch{}}
}

async function visibility() {
  const {query}=await import(pathToFileURL(path.join(deps,'@anthropic-ai/claude-agent-sdk/sdk.mjs')));
  const env=envFor('visibility'); const input=new Queue(); const events=[];
  const q=query({prompt:input,options:{cwd,env,model:'opus',effort:'low',tools:[],settingSources:[],strictMcpConfig:true,permissionMode:'dontAsk',pathToClaudeCodeExecutable:cli,maxTurns:1,maxBudgetUsd:0.2,systemPrompt:promptText,spawnClaudeCodeProcess(o){return owned(spawn(o.command,o.args,{cwd:o.cwd,env:o.env,stdio:['pipe','pipe','pipe'],detached:true,signal:o.signal}),'visibility');}}});
  const consumer=(async()=>{try{for await(const e of q)events.push(e);}catch{}})();
  try {
    input.push(user('Reply exactly VISIBILITY_PROBE.'));
    await until(()=>events.some(e=>e.type==='result'));
    const sid=events.find(e=>e.session_id)?.session_id;
    inventory.sessions.push({id:sid,transport:'visibility'});
    const list=args=>JSON.parse(execFileSync(cli,['agents','--json',...args],{env,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:15000}));
    const normal=list([]),all=list(['--all']);
    const sdkScript=`import {listSessions} from ${JSON.stringify(pathToFileURL(path.join(deps,'@anthropic-ai/claude-agent-sdk/sdk.mjs')).href)};console.log(JSON.stringify(await listSessions({dir:${JSON.stringify(cwd)}})));`;
    const sdkList=JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',sdkScript],{env,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:15000}));
    results.probes.visibility={pass:!JSON.stringify(normal).includes(sid),sessionId:sid,childEnv:'1',normalVisible:JSON.stringify(normal).includes(sid),allVisible:JSON.stringify(all).includes(sid),sdkHistoryVisible:JSON.stringify(sdkList).includes(sid),result:events.find(e=>e.type==='result')?.result,scope:'isolated config; after completed inference while streaming-input process remains alive; no runtime loss'};
    log('visibility-complete',results.probes.visibility);
  }finally{input.end();q.close();await Promise.race([consumer,sleep(4000)]);}
}

try { if(mode==='direct'||mode==='all') await direct(); if(mode==='acp'||mode==='all') await acp(); if(mode==='visibility')await visibility(); delete results.failure; }
catch(e){ results.failure={mode,message:e.message,stack:e.stack?.split('\n').slice(0,5)};log('failure',results.failure);process.exitCode=1; }
finally {stopAll();await sleep(500);for(const p of inventory.processes){try{process.kill(-p.group,0);try{process.kill(-p.group,'SIGKILL');}catch{}}catch{p.stopped=true;}}save();process.exit(process.exitCode||0);}
