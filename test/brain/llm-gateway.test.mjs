import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { LLM } from '../../server/brain/llm.mjs';

test('AI gateway selects Haiku and obtains a fresh helper key for each request', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agenthub-gateway-'));
  try {
    const marker = path.join(dir, 'calls');
    const helper = path.join(dir, 'login.mjs');
    await writeFile(helper, `#!/usr/bin/env node\nimport fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(marker)}, 'x');\nconsole.log('test-key');\n`, { mode: 0o700 });
    const options = {
      modelSpec: 'anthropic-gateway/claude-haiku-5-5,openai-gateway/gpt-6.1-sol',
      authFile: path.join(dir, 'auth.json'),
      gatewayLogin: helper,
      anthropicGatewayUrl: 'http://127.0.0.1:1/anthropic',
      openaiGatewayUrl: 'http://127.0.0.1:1/openai/v1',
    };
    const llm = await new LLM(options).init();
    assert.equal(llm.enabled, true);
    assert.equal(llm.modelSpec, 'anthropic-gateway/claude-haiku-5-5');
    assert.equal(llm.model.baseUrl, options.anthropicGatewayUrl);
    await llm.models.getAuth(llm.model);
    assert.equal((await readFile(marker, 'utf8')).length, 2);

    const fallback = await new LLM({ ...options, anthropicGatewayUrl: null }).init();
    assert.equal(fallback.enabled, true);
    assert.equal(fallback.modelSpec, 'openai-gateway/gpt-6.1-sol');
    assert.equal(fallback.model.baseUrl, options.openaiGatewayUrl);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
