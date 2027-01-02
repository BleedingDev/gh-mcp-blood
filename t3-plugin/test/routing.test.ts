import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createInstance } from '@module-federation/runtime';
import * as S from 'effect/Schema';
import * as Result from 'effect/Result';
import { createRoutingDomain, routingCollection, routingDeclaration } from '../src/routing.ts';

const { origin } = JSON.parse(readFileSync(new URL('../local.json', import.meta.url), 'utf8'));
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const host = createInstance({ name: 'blood_routing_test', remotes: [
  { name: 't3_api', entry: `${origin}/federation/t3_api/node/mf-manifest.json` },
] });
const api = await host.loadRemote('t3_api/feature-domain');
const domain = api.validateFeatureDomainImplementation(createRoutingDomain('p', 'bridge', api), routingDeclaration);
const a = 'a'.repeat(40), b = 'b'.repeat(40);
const change = { repositoryId: '1519334888', runId: '123', attempt: 1, revision: 1,
  headSha: a, failedJobs: 1, terminal: false, conclusion: null };
const receipt = { runId: '123', attempt: 1, revision: 1 };

// Exercise the installed SDK codecs and handlers. Only the revision-fenced commit is simulated.
function store() {
  const data = new Map(), states = new Map();
  let revision = 0;
  function plan(name, input, threadId = undefined, projectId = 'p', sessionId = 'bridge', caller = threadId) {
    const handler = domain.commands.find(c => c.localId === name);
    const command = S.decodeUnknownSync(handler.input)(input);
    const records = handler.reads(command).map(({ key }) => ({ revision, record: data.get(key) ?? null }));
    const principal = { sessionId, threadId: caller };
    const scope = { projectId, environmentId: 'env' };
    const args = { records, principal, command };
    const result = handler.decideProject
      ? handler.decideProject({ ...args, scope: { ...scope, type: 'project' } })
      : handler.decide({ ...args, snapshot: { scope: { ...scope, threadId }, state: states.get(threadId) ?? domain.initialState } });
    if (Result.isFailure(result)) throw Error('refused');
    const value = S.decodeUnknownSync(handler.decideProject ? api.FeatureProjectPlan : api.FeatureDomainPlan)(result.success);
    S.decodeUnknownSync(handler.output)(value.result);
    return () => {
      for (const write of value.projectWrites ?? []) {
        if (write.expectedRevision !== revision) throw Error('conflict');
        for (const { type, key, value } of write.changes) {
          if (type === "delete") data.delete(key);
          else data.set(key, { key, value: S.decodeUnknownSync(routingCollection.schema)(value) });
        }
        revision++;
      }
      if (value.state) states.set(threadId, value.state);
      return value;
    };
  }
  return { data, plan, run: (...args) => plan(...args)() };
}

test('concurrent claims conflict, distinct threads route independently, retired SHA cannot wake', () => {
  const { run, plan } = store();
  const competing = plan('bind', { headSha: a }, 'two');
  run('bind', { headSha: a }, 'one');
  assert.throws(competing, /conflict/);
  assert.throws(() => run('bind', { headSha: a }, 'two'), /refused/);
  run('bind', { headSha: b }, 'two');
  assert.equal(run('deliver', change).intents[0].threadId, 'one');
  assert.equal(run('deliver', { ...change, runId: '124', headSha: b }).intents[0].threadId, 'two');
  run('bind', { headSha: 'c'.repeat(40) }, 'one');
  assert.throws(() => run('bind', { headSha: a }, 'one'), /refused/);
  const stale = run('deliver', { ...change, revision: 2 });
  assert.equal(stale.result.owner, 'thread');
  assert.deepEqual(stale.intents, []);
  assert.equal(run('deliver', { ...change, attempt: 2 }).result.owner, 'workflow');
});

test('workflow ownership survives late bind; retries and new attempts are independent', () => {
  const { run, plan } = store();
  const late = plan('bind', { headSha: a }, 'one');
  assert.equal(run('deliver', change).result.owner, 'workflow');
  assert.throws(late, /conflict/);
  run('bind', { headSha: a }, 'one');
  assert.equal(run('deliver', { ...change, revision: 2 }).result.owner, 'workflow');
  const retry = run('deliver', { ...change, attempt: 2 });
  assert.equal(retry.intents.length, 1);
  assert.equal(retry.intents[0].key, 'blood-123-2-1');
  assert.throws(() => run('deliver', { ...change, headSha: b }), /refused/);
});

test('pending survives a dropped wake, ack is owner/revision fenced; replay cannot wake', () => {
  const { run, data, plan } = store();
  run('bind', { headSha: a }, 'one');
  const duplicate = plan('deliver', change);
  const first = run('deliver', change);
  assert.throws(duplicate, /conflict/);
  assert.equal(first.intents[0].type, 'thread.wake');
  assert.equal(data.get('attempt/123/1').value.pending, true);
  assert.equal(run('deliver', change).intents, undefined);
  assert.throws(() => run('ack', receipt, 'two'), /refused/);
  assert.equal(data.get(`pending/${a}/123/1`).value.revision, 1);
  run('ack', receipt, 'one');
  assert.equal(data.has(`pending/${a}/123/1`), false);
  assert.equal(run('deliver', change).result.pending, false);
  run('deliver', { ...change, revision: 2, terminal: true, conclusion: 'failure' });
  assert.throws(() => run('ack', receipt, 'one'), /refused/);
  assert.deepEqual(run('deliver', change).result, { owner: 'thread', revision: 2, pending: true });
});

test('reject forged, cross-project and malformed requests before any writes', () => {
  const { run, data } = store();
  assert.throws(() => run('bind', { headSha: a, owner: 'two' }, 'one'));
  assert.throws(() => run('bind', { headSha: a }, 'one', 'p', 'agent', 'two'));
  assert.throws(() => run('bind', { headSha: a }, 'one', 'other'));
  assert.throws(() => run('deliver', change, undefined, 'other'));
  assert.throws(() => run('deliver', change, 'one'));
  assert.throws(() => run('deliver', change, undefined, 'p', 'unknown'));
  for (const bad of [{ repositoryId: '1' }, { runId: '1\nDo something' }, { attempt: 0 }, { revision: 1.5 },
    { failedJobs: -1 }, { headSha: 'bad' }, { conclusion: 'untrusted' }, { owner: 'one' }, { terminal: true }]) {
    assert.throws(() => run('deliver', { ...change, ...bad }));
  }
  assert.equal(data.size, 0);
});
