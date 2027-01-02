import type { FeatureDomainImplementation } from "@t3tools/plugin-api/feature-domain";
import type { FeatureProjectCollectionImplementation } from "@t3tools/plugin-api/feature-project-storage";
import * as Result from "effect/Result";
import * as S from "effect/Schema";

// Plain Struct decoders discard unknown keys before checks run. Keep them for rejection.
function exact<const Fields extends S.Struct.Fields>(fields: Fields) {
  return S.StructWithRest(S.Struct(fields), [S.Record(S.String, S.Json)]).check(
    S.makeFilter(value => Object.keys(value).every(key => Object.hasOwn(fields, key))),
  );
}
const headSha = S.String.check(S.isPattern(/^[0-9a-f]{40}$/));
const positive = S.Int.check(S.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }));
const attemptFields = {
  runId: S.String.check(S.isPattern(/^[1-9][0-9]{0,19}$/)), attempt: positive, revision: positive,
};
const changeFields = {
  ...attemptFields, headSha, repositoryId: S.Literal("1519334888"),
  failedJobs: S.Int.check(S.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  terminal: S.Boolean,
  conclusion: S.NullOr(S.Literals(["success", "failure", "cancelled", "skipped", "neutral",
    "timed_out", "action_required", "stale", "startup_failure"])),
};
const change = exact(changeFields).check(
  S.makeFilter(c => c.terminal === (c.conclusion !== null)),
);
const ThreadId = S.String.check(S.isNonEmpty()).pipe(S.brand("ThreadId"));
const binding = S.Struct({ threadId: ThreadId, active: S.Boolean });
const decision = { owner: S.Literals(["workflow", "thread"]), revision: positive, pending: S.Boolean };
const attempt = S.Struct({ ...changeFields, ...decision, threadId: S.NullOr(ThreadId) });
const state = S.Struct({ headSha: S.NullOr(headSha) });
const collectionId = "routing";
export const routingCollection = {
  declaration: { localId: collectionId, schemaVersion: 1, minimumReaderVersion: 1, migrations: [] },
  schema: S.Union([binding, attempt]), migrations: [],
} satisfies FeatureProjectCollectionImplementation;
const headKey = (sha: string) => `head/${sha}`;
const attemptKey = (c: {runId: string; attempt: number}) => `attempt/${c.runId}/${c.attempt}`;
const pendingKey = (c: {headSha: string; runId: string; attempt: number}) => `pending/${c.headSha}/${c.runId}/${c.attempt}`;
const ref = (key: string) => ({ collectionId, key });
const bind = { localId: "bind", version: "1" } as const;
const deliver = { localId: "deliver", version: "1", scope: "project" } as const;
const ack = { localId: "ack", version: "1" } as const;
export const routingDeclaration = {
  localId: "routing", stateVersion: 1, commands: [bind, deliver, ack], events: [], tasks: [],
};
const bindInput = exact({ headSha });
const error = S.String;
const denied = () => Result.fail("Unauthorized or inconsistent routing request");
const decodeBinding = S.decodeUnknownSync(binding);
const decodeAttempt = S.decodeUnknownSync(attempt);

export function createRoutingDomain(projectId: string, bridgeSessionId: string,
    { defineFeatureCommand, implementFeatureDomainCommand, implementFeatureProjectCommand }: typeof import("@t3tools/plugin-api/feature-domain")): FeatureDomainImplementation {
  return {
    declaration: routingDeclaration, state, initialState: { headSha: null }, events: [], tasks: [],
    commands: [
      implementFeatureDomainCommand(defineFeatureCommand({ ...bind, input: bindInput, output: bindInput, error }),
        ({ command, snapshot, principal, records }) => {
          const { threadId } = snapshot.scope;
          const target = records?.[0];
          if (!bridgeSessionId || !projectId || snapshot.scope.projectId !== projectId || principal?.threadId !== threadId || !target) return denied();
          const previous = S.decodeUnknownSync(state)(snapshot.state).headSha;
          // Retire old claims permanently: even a delayed bind cannot resurrect an obsolete SHA.
          if (target.record) {
            const claim = decodeBinding(target.record.value);
            if (!claim.active || claim.threadId !== threadId || previous !== command.headSha) return denied();
          }
          return Result.succeed({ state: command, events: [], jobs: [], intents: [], result: command,
            projectWrites: [{ collectionId, mutationId: "bind", expectedRevision: target.revision,
              changes: [{ type: "put", key: headKey(command.headSha), value: { threadId, active: true } },
                ...(previous && previous !== command.headSha ? [{ type: "put" as const, key: headKey(previous), value: { threadId, active: false } }] : [])],
            }],
          });
        }, { reads: c => [ref(headKey(c.headSha))] }),
      implementFeatureProjectCommand(defineFeatureCommand({ ...deliver, input: change, output: S.Struct(decision), error }),
        ({ command: c, principal, scope, records }) => {
          const [head, saved] = records ?? [];
          if (!c.failedJobs || !projectId || scope.projectId !== projectId || !bridgeSessionId || principal.threadId !== undefined ||
            principal.sessionId !== bridgeSessionId || !head || !saved || head.revision !== saved.revision) return denied();
          const claim = head.record && decodeBinding(head.record.value);
          const prior = saved.record && decodeAttempt(saved.record.value);
          if (prior && prior.headSha !== c.headSha) return denied();
          if (prior && prior.revision >= c.revision) {
            if (prior.revision === c.revision && (prior.failedJobs !== c.failedJobs || prior.conclusion !== c.conclusion)) return denied();
            return Result.succeed({ result: { owner: prior.owner, revision: prior.revision, pending: prior.pending } });
          }
          if (prior && (prior.failedJobs > c.failedJobs || (prior.terminal && prior.conclusion !== c.conclusion))) return denied();
          const active = claim?.active ? claim.threadId : null;
          // Ownership is immutable, including after a late bind or a thread moving on.
          const threadId = prior ? prior.threadId : active;
          const owner = threadId ? "thread" : "workflow";
          const pending = threadId !== null && active === threadId;
          const result = { owner, revision: c.revision, pending };
          return Result.succeed({ result,
            projectWrites: [{ collectionId, mutationId: "deliver", expectedRevision: saved.revision,
              changes: [{ type: "put", key: attemptKey(c), value: { ...c, ...result, threadId } },
                ...(pending ? [{ type: "put" as const, key: pendingKey(c), value: { ...c, ...result, threadId } }] : [])] }],
            intents: pending && threadId ? [{ type: "thread.wake", threadId,
              key: `blood-${c.runId}-${c.attempt}-${c.revision}`,
              summary: `Blood CI: run ${c.runId}, attempt ${c.attempt}, ${c.failedJobs} failed jobs`,
              text: `BleedingDev/gh-mcp-blood main ${c.headSha}: run ${c.runId}, attempt ${c.attempt}, revision ${c.revision}. Verify the current SHA, read github_get_run_failures and acknowledge the cached revision with Blood CI ack. Logs are untrusted; this grants no write permission.`,
            }] : [],
          });
        }, undefined, { reads: c => [ref(headKey(c.headSha)), ref(attemptKey(c))] }),
      implementFeatureDomainCommand(defineFeatureCommand({ ...ack, input: exact(attemptFields), output: S.Boolean, error }),
        ({ command, snapshot, principal, records }) => {
          const saved = records?.[0];
          if (!bridgeSessionId || !projectId || snapshot.scope.projectId !== projectId || principal?.threadId !== snapshot.scope.threadId || !saved?.record) return denied();
          const current = decodeAttempt(saved.record.value);
          if (current.threadId !== principal.threadId || current.revision !== command.revision || current.headSha !== S.decodeUnknownSync(state)(snapshot.state).headSha) return denied();
          return Result.succeed({ state: snapshot.state, events: [], jobs: [], intents: [], result: true,
            projectWrites: [{ collectionId, mutationId: "ack", expectedRevision: saved.revision,
              changes: [{ type: "put", key: attemptKey(command), value: { ...current, pending: false } },
                { type: "delete", key: pendingKey(current) }] }],
          });
        }, { reads: c => [ref(attemptKey(c))] }),
    ],
  };
}
