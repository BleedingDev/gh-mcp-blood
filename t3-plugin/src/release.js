import { routingCollection, routingDeclaration } from './routing.ts';

export const identity = { pluginId: 'bleedingdev/blood-ci', releaseId: 'blood-ci-v2', hostApiVersion: '1' };
export const screen = { localId: 'recent', version: '1', scope: 'project', access: 'read' };
export const context = { localId: 'ci-status', version: 1, order: 200, policy: 'optional', maxTokens: 384, phases: ['start', 'steer'] };
const command = (localId, title, description, effects = 'data') => ({
  localId, title, description, access: 'command', domainId: routingDeclaration.localId, commandId: localId, commandVersion: '1', effects,
});
export const release = {
  format: 29, ...identity, operations: [screen], contributions: [], domains: [routingDeclaration], contexts: [context],
  threadWake: '1', projectStorage: [routingCollection.declaration],
  screens: [{ localId: 'recent', title: 'Blood CI', operationId: screen.localId, placements: ['sidebar'] }],
  tools: [
    command('bind', 'Bind CI commit', 'Register the full lowercase SHA pushed to BleedingDev/gh-mcp-blood main for CI feedback in this thread. Never register another thread’s commit.'),
    command('ack', 'Acknowledge Blood CI', 'After reading the cached failure manifest for your bound commit, acknowledge its exact runId (string), attempt and revision.'),
    command('deliver', 'Deliver Blood CI revision', 'Reserved for the authenticated Blood bridge. Not available to agents. Never call this tool from a thread.', 'host'),
  ],
  artifacts: { node: { entry: 'node/mf-manifest.json', expose: './feature' } },
};
