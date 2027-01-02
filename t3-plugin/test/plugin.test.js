import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCache, decode } from '../src/recent.js';

const config = { projectId: 'target', binary: '/reader', database: '/db' };
const scope = { type: 'project', projectId: config.projectId };
const request = { screenId: 'recent', parameters: {} };
const stamp = '2027-01-02T10:00:00Z';
const repositoryId = '1519334888';
const attempt = { repositoryId, headSha: 'a'.repeat(40), runId: '987', attempt: 2, revision: 3,
  terminal: true, failedJobs: 1, conclusion: 'failure', stamp, groupCount: 0 };
const data = { repo: 'BleedingDev/gh-mcp-blood', branch: 'main', repositoryId, lastEventAt: stamp, attempts: [attempt] };

test('rejects foreign, malformed and oversized snapshots', () => {
  for (const change of [{ repo: 'foreign' }, { branch: 'dev' }, { repositoryId: '1' },
    { attempts: Array(13).fill(attempt) }, ...[{ repositoryId: '1' }, { runId: '../' }, { headSha: 'bad' },
      { conclusion: 'injected text' }, { failedJobs: -1 }].map(fields => ({ attempts: [{ ...attempt, ...fields }] }))]) {
    assert.throws(() => decode(JSON.stringify({ ...data, ...change })));
  }
});

test('only a scoped screen refresh executes the fixed reader; concurrent reads share it', async () => {
  const calls = [];
  const cache = createCache(config, async (...args) => { calls.push(args); return { stdout: JSON.stringify(data) }; });
  const foreign = { ...scope, projectId: 'other' };
  await assert.rejects(cache.screen(foreign, request));
  await assert.rejects(cache.screen(scope, { ...request, parameters: { database: '/other' } }));
  assert.equal(calls.length, 0);
  const [view] = await Promise.all([cache.screen(scope, request), cache.screen(scope, request)]);
  assert.match(JSON.stringify(view), /failed without diagnostics · revision 3 · 1 failed job · 0 groups/);
  assert.match(JSON.stringify(view), /github.com\/BleedingDev\/gh-mcp-blood\/actions\/runs\/987\/attempts\/2/);
  assert.equal(view.sections[1].items[0].presentation.status, 'negative');
  assert.deepEqual(calls, [['/reader', ['recent', '/db'], { env: {}, timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 65536, shell: false, encoding: 'utf8' }]]);
});

test('empty differs from unavailable; errors invalidate old data and never expose stderr', async () => {
  const values = [JSON.stringify({ ...data, attempts: [], lastEventAt: null }), JSON.stringify(data)];
  const cache = createCache(config, async () => {
    if (!values.length) throw Error('private stderr');
    return { stdout: values.shift() };
  });
  const view = async () => JSON.stringify(await cache.screen(scope, request));
  assert.match(await view(), /No attempts/);
  await view();
  const failure = await view();
  assert.match(failure, /unavailable/);
  assert.doesNotMatch(failure, /private/);
});
