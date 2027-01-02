import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { createInstance } from '@module-federation/runtime';
import { pluginModuleFederation } from '@module-federation/rsbuild-plugin';
import { release } from './src/release.js';

const { origin, projectId, binary, database, bridgeSessionId = '' } = JSON.parse(readFileSync('local.json', 'utf8'));
if (typeof bridgeSessionId !== 'string' || bridgeSessionId.length > 128) throw Error('Invalid bridge session ID');
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) || !/^(?:mcp:)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(projectId) || !isAbsolute(binary) || !isAbsolute(database)) throw Error('Invalid local.json');
const host = createInstance({ name: 'blood_build', remotes: [{ name: 't3_api', entry: `${origin}/federation/t3_api/node/mf-manifest.json` }] });
const { federation, release: api } = await host.loadRemote('t3_api/build');
if (api.hostApiVersion !== release.hostApiVersion || api.effectVersion !== '4.2.0') throw Error('Incompatible T3 SDK');
mkdirSync('dist', { recursive: true });
// A rotated session pin must not reuse the previous trusted release identity.
const config = { projectId, binary, database, bridgeSessionId };
const releaseId = `${release.releaseId}-${createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0, 16)}`;
const variant = {
  platform: process.platform, architecture: process.arch, files: 'local',
  ...(process.platform === 'linux' && { libc: process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'musl' }),
  release: { ...release, releaseId, tools: bridgeSessionId ? release.tools : undefined, effectVersion: api.effectVersion, reactVersion: api.reactVersion },
};
writeFileSync('dist/feature.json', JSON.stringify({ variants: [variant] }, null, 2));
const remote = federation({ name: 'bleedingdev_blood_ci_node', target: 'node', resolve: createRequire(import.meta.url).resolve, exposes: { './feature': './src/server.js' } });
export default {
  source: { entry: {}, define: { __BLOOD_CONFIG__: JSON.stringify({ ...config, releaseId }) } },
  lib: [{ id: 'node', format: 'mf', dts: false,
    output: { target: 'node', minify: true, assetPrefix: 'auto', autoExternal: false, distPath: { root: 'dist/local/node' } },
    tools: { rspack: { externalsType: 'commonjs', optimization: { moduleIds: 'natural', chunkIds: 'natural' } } },
    plugins: [pluginModuleFederation(remote, { environment: 'node', target: 'node' })],
  }],
};
