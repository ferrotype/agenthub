import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { startHub } from '../helpers.mjs';

const available = fs.existsSync(chromium.executablePath());
test('browser: brainstorm requires positive integer rounds and immediately recovers after correction', { skip: !available }, async t => {
  const h = await startHub();
  t.after(async () => { await h.stop(); fs.rmSync(h.tmp, { recursive: true, force: true }); });
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  for (const sid of ['c', 'a', 'b']) await h.hook('claude', sid, 'SessionStart');
  const page = await browser.newPage();
  await page.goto(h.base + '/#/runs');
  await page.getByRole('button', { name: 'Start a run', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('.flowpick').filter({ has: page.locator('input[value="brainstorm"]') }).click();
  for (const [role, sid] of [['coordinator', 'c'], ['worker1', 'a'], ['worker2', 'b']]) {
    await dialog.locator(`#rm-${role}-existing`).check({ force: true });
    await dialog.locator(`#rb-${role}`).selectOption(`claude:${sid}`);
  }
  await dialog.locator('#rp-task').fill('Compare cache strategies');
  assert.equal(await dialog.locator('#rp-rounds').getAttribute('min'), '1');
  for (const value of ['0', '-1', '1.5']) {
    await dialog.locator('#rp-rounds').fill(value);
    await dialog.getByText('Rounds must be a positive integer.', { exact: true }).waitFor();
    assert.equal(await dialog.getByRole('button', { name: 'Start run', exact: true }).isDisabled(), true);
    await dialog.locator('#rp-rounds').fill('1');
    await page.waitForFunction(() => document.querySelector('[role=dialog] button[type=submit]')?.disabled === false);
  }
  await dialog.getByRole('button', { name: 'Start run', exact: true }).click();
  await page.waitForURL(/#\/runs\/[a-f0-9]+$/);
  const run = (await h.api(`/api/runs/${page.url().split('/').at(-1)}`)).body;
  assert.equal(run.params.rounds, 1); assert.equal(run.flowId, 'brainstorm');
});

test('browser: configure independent workers, compare their results, inspect usage, and choose an option', {skip:!available}, async t => {
  const h = await startHub();
  t.after(async()=>{await h.stop();fs.rmSync(h.tmp,{recursive:true,force:true});});
  const browser = await chromium.launch({headless:true});
  t.after(()=>browser.close());
  for(const sid of ['c','a','b']) { fs.writeFileSync(path.join(h.tmp,sid+'.jsonl'),''); await h.hook('claude',sid,'SessionStart',{model:'fixture-model', transcript_path:path.join(h.tmp,sid+'.jsonl')}); }
  const page=await browser.newPage({viewport:{width:1440,height:1050},colorScheme:'light'});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(h.base+'/#/runs');
  await page.getByRole('button',{name:'Start a run',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await dialog.locator('.flowpick').filter({has:page.locator('input[value="parallel-research"]')}).click();
  await dialog.locator('#worker-count').fill('3');
  await page.waitForFunction(()=>document.querySelectorAll('.role-setup').length===4);
  assert.equal(await dialog.locator('textarea[id^=instructions-]').count(),3);
  await dialog.locator('#instructions-worker1').fill('Measure latency');
  await dialog.locator('#worker-count').fill('2');
  await page.waitForFunction(()=>document.querySelectorAll('.role-setup').length===3);
  assert.equal(await dialog.locator('#instructions-worker1').inputValue(),'Measure latency');
  await dialog.locator('#instructions-worker2').fill('Minimize memory');
  for(const [role,sid] of [['coordinator','c'],['worker1','a'],['worker2','b']]) {
    await dialog.locator(`#rm-${role}-existing`).check({force:true});
    await dialog.locator(`#rb-${role}`).selectOption(`claude:${sid}`);
  }
  await dialog.locator('#rp-task').fill('Demo fixture: compare two search approaches');
  await page.waitForFunction(()=>!document.querySelector('[role=dialog] button[type=submit]')?.disabled);
  if(process.env.AGENTHUB_PARALLEL_EVIDENCE){fs.mkdirSync(process.env.AGENTHUB_PARALLEL_EVIDENCE,{recursive:true});await page.screenshot({path:path.join(process.env.AGENTHUB_PARALLEL_EVIDENCE,'setup.png'),fullPage:true});}
  await dialog.getByRole('button',{name:'Start run',exact:true}).click();
  await page.waitForURL(/#\/runs\/[a-f0-9]+$/);
  const id=page.url().split('/').at(-1);
  let message = 0;
  const turn=async(sid,text)=>{
    const file=path.join(h.tmp,sid+'.jsonl');
    await h.hook('claude',sid,'UserPromptSubmit',{prompt:'go',transcript_path:file});
    fs.appendFileSync(file,JSON.stringify({type:'assistant',sessionId:sid,timestamp:new Date().toISOString(),message:{id:'fixture-'+(++message),model:'fixture-model',usage:{input_tokens:20,cache_read_input_tokens:50,cache_creation_input_tokens:10,output_tokens:3}}})+'\n');
    await h.hook('claude',sid,'Stop',{last_assistant_message:text,transcript_path:file});
    await h.api('/api/sessions/claude:'+sid+'/usage');
  };
  await turn('c','Compare latency and memory with the same dataset.');
  const workersReady=await h.until(s=>['a','b'].every(sid=>s.sessions.some(x=>x.id===`claude:${sid}` && x.pendingCount>0)));
  assert.ok(['a','b'].every(sid=>workersReady.sessions.some(x=>x.id===`claude:${sid}` && x.pendingCount>0)));
  await turn('a','Indexed lookup\n\nFast repeated queries; additional memory for the index.');
  await turn('b','Linear scan\n\nConstant auxiliary memory; slower repeated queries.');
  await h.until(s=>s.runs.find(r=>r.id===id)?.step==='compare');
  await turn('c','## Comparison\n\n| Option | Strength | Tradeoff |\n|---|---|---|\n| Option 1 | Fast lookup | Index memory |\n| Option 2 | Low memory | Slower queries |\n\nRecommend Option 1 when query latency matters.');
  await page.getByRole('button',{name:'Choose Option 2',exact:true}).waitFor();
  assert.equal(await page.locator('.comparison-option').count(),2);
  assert.match(await page.locator('.comparison-panel').innerText(),/Coordinator comparison/);
  assert.equal((await h.api(`/api/runs/${id}/usage`)).body.total,332);
  await page.reload();
  await page.getByRole('tab',{name:'Usage',exact:true}).click();
  await page.locator('.run-usage').waitFor();
  assert.match(await page.locator('#run-tabpanel').innerText(),/Session lifetime \(excludes subagents\)/);
  assert.match(await page.locator('#run-tabpanel').innerText(),/83 tokens/);
  await page.waitForFunction(()=>!document.querySelector('[data-act=toast-close]'),{},{timeout:15000});
  assert.equal(await page.getByRole('button',{name:'Swap',exact:true}).count(),0);
  if(process.env.AGENTHUB_PARALLEL_EVIDENCE)await page.screenshot({path:path.join(process.env.AGENTHUB_PARALLEL_EVIDENCE,'comparison.png'),fullPage:true});
  await page.setViewportSize({width:390,height:900});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true,'comparison fits a narrow viewport');
  await page.getByRole('button',{name:'Choose Option 2',exact:true}).click();
  await h.until(s=>s.runs.find(r=>r.id===id)?.status==='done');
  assert.equal((await h.api(`/api/runs/${id}`)).body.comparison.selected,'worker2');
  assert.deepEqual(errors,[]);
});
