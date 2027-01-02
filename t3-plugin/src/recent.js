import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const repo = 'BleedingDev/gh-mcp-blood';
const repositoryId = '1519334888';
const count = n => Number.isSafeInteger(n) && n >= 0;
const timestamp = s => typeof s === 'string' && /^\d{4}-\d\d-\d\dT[0-9:.+-]+Z?$/.test(s) && Number.isFinite(Date.parse(s));
const shaPattern = /^[0-9a-f]{40}$/;

export function decode(raw) {
  const data = JSON.parse(raw);
  if (data.repo !== repo || data.branch !== 'main' || data.repositoryId !== repositoryId ||
      !Array.isArray(data.attempts) || data.attempts.length > 12 ||
      data.lastEventAt !== (data.attempts[0]?.stamp ?? null)) throw Error('Invalid CI source');
  return data.attempts.map(({ repositoryId: id, runId, attempt, headSha, revision, failedJobs, terminal, conclusion, stamp, groupCount }) => {
    if (id !== repositoryId || typeof runId !== 'string' || !/^[1-9]\d{0,19}$/.test(runId) ||
        typeof headSha !== 'string' || !shaPattern.test(headSha) || !timestamp(stamp) ||
        ![attempt, revision, failedJobs, groupCount].every(count) || !attempt || typeof terminal !== 'boolean' ||
        !(conclusion === null || (typeof conclusion === 'string' && /^[a-z_]{1,32}$/.test(conclusion)))) throw Error('Invalid attempt');
    const failed = failedJobs > 0 || ['failure', 'timed_out', 'startup_failure'].includes(conclusion);
    const status = failed ? (!groupCount ? 'failed without diagnostics' : terminal ? 'failed' : 'failing') :
      conclusion ?? (terminal ? 'completed' : 'in progress');
    const presentation = {
      icon: failed ? 'warning' : conclusion === 'success' ? 'check' : 'activity',
      status: failed ? 'negative' : conclusion === 'success' ? 'positive' : terminal ? 'neutral' : 'active',
      badge: status, detail: stamp,
      metrics: [{ label: 'Revision', value: String(revision) }, { label: 'Failed jobs', value: String(failedJobs) },
        { label: 'Groups', value: String(groupCount) }],
    };
    const url = `https://github.com/${repo}/actions/runs/${runId}/attempts/${attempt}`;
    return { runId, attempt, stamp, url, presentation,
      text: `${headSha.slice(0, 12)} · ${status} · revision ${revision} · ${failedJobs} failed job${failedJobs === 1 ? '' : 's'} · ${groupCount} group${groupCount === 1 ? '' : 's'}` };
  });
}

export function createCache({ projectId, binary, database }, execute = run) {
  let rows = null;
  let pending;
  const owns = scope => scope.projectId === projectId;
  async function refresh() {
    try {
      const { stdout } = await execute(binary, ['recent', database], {
        env: {}, timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 65536, shell: false, encoding: 'utf8',
      });
      rows = decode(stdout);
    } catch { rows = null; }
  }
  return {
    owns,
    async screen(scope, request) {
      if (!owns(scope) || scope.type !== 'project' || request.screenId !== 'recent' || Object.keys(request.parameters).length) throw Error('Unavailable');
      pending ??= refresh().finally(() => { pending = undefined; });
      await pending;
      return { title: `${repo} · main`, sections: [
        { items: [...(rows?.length ? [{ kind: 'text', tone: 'muted', text: `Last recorded event: ${rows[0].stamp}` }] : []), { kind: 'submit', label: 'Refresh CI' }] },
        ...(rows?.length ? rows.map(row => ({ title: `Run ${row.runId} · attempt ${row.attempt}`, items: [
          { kind: 'text', text: row.text, presentation: row.presentation }, { kind: 'text', text: row.url, tone: 'muted' },
        ] })) : [{ items: [{ kind: 'text', text: rows ? 'No attempts recorded.' : 'CI unavailable. Check the local reader and database.' }] }]),
      ] };
    },
  };
}
