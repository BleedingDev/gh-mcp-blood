import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';

// A real native SSE source + durable bridge, with a loopback T3 receipt endpoint.
// A lost first response must replay exactly the same command, not start a workflow.
test('native bridge resumes uncertain delivery without changing owner', { timeout: 15000 }, async t => {
  const binary = resolve(process.env.BLOOD_BIN);
  const cwd = mkdtempSync(`${tmpdir()}/blood-ci-`);
  mkdirSync(`${cwd}/.local`);
  const received = [];
  const mcp = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { params } = JSON.parse(body);
    assert.equal(req.url, '/mcp');
    assert.equal(req.headers.authorization, 'Bearer t3-test');
    assert.equal(params.name, 't3_p_bleedingdev__blood-ci_deliver');
    const { projectId, commandId, input } = params.arguments;
    assert.equal(projectId, 'pilot');
    assert.equal(commandId, `blood:1:123:1:${input.revision}`);
    received.push(params.arguments);
    if (received.length === 1) return res.destroy();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { isError: false, structuredContent: {
      commandId, value: { owner: 'thread', revision: input.revision, pending: true },
    } } }));
  });
  const children = [];
  t.after(() => {
    for (const child of children) if (child.exitCode === null) child.kill();
    mcp.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  mcp.listen(0, '127.0.0.1');
  await once(mcp, 'listening');
  function start(mode, env) {
    const child = spawn(binary, [mode], { cwd, env: { PATH: cwd, GH_MCP_BLOOD_TOKEN: 'source-test', ...env } });
    children.push(child);
    return child;
  }
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const sourcePort = String(reservation.address().port);
  reservation.close();
  await once(reservation, 'close');
  const source = start('playground', { PORT: sourcePort });
  const [line] = await once(createInterface({ input: source.stderr }), 'line');
  const port = line.match(/127\.0\.0\.1:(\d+)/)?.[1];
  assert.ok(port, line);
  function bridge() {
    const child = start('bridge', { PORT: port, T3_WORKFLOW: 'unused', T3_BLOOD_PROJECT: 'pilot',
      T3_BLOOD_PORT: String(mcp.address().port), T3_BLOOD_TOKEN: 't3-test' });
    return { child, lines: createInterface({ input: child.stdout })[Symbol.asyncIterator]() };
  }
  const first = bridge();
  assert.match((await first.lines.next()).value, /Subscribed/);
  const exit = once(first.child, 'exit');
  source.stdin.write('\n');
  assert.notEqual((await exit)[0], 0);
  const second = bridge();
  assert.match((await second.lines.next()).value, /Subscribed/);
  assert.deepEqual(received[1], received[0]);
  source.stdin.write('\n');
  assert.equal(JSON.parse((await second.lines.next()).value).failedJobs, 2);
  source.stdin.write('done\n');
  assert.equal(JSON.parse((await second.lines.next()).value).terminal, true);
  assert.deepEqual(received.map(x => x.input.revision), [1, 1, 2, 3]);
});
