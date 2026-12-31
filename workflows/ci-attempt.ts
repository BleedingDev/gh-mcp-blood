// Loaded by T3 Code, not by Bun. Only IDs and revisions cross this boundary.
const update = Schema.Struct({
  revision: Schema.Number,
  terminal: Schema.Boolean,
});
T3.workflow(
  "ci-attempt",
  {
    version: 1,
    payload: Schema.Struct({ key: Schema.String, reference: Schema.String }),
    returns: Schema.Number,
  },
  ({ key, reference }) =>
    Effect.gen(function* () {
      yield* T3.title(`CI ${reference}`);
      const receipt = T3.store.entry(`ci:${key}`, Schema.Number);
      let revision = 0;
      for (let n = 1; ; n++) {
        const next = yield* T3.wait(`change-${n}`, {
          channel: key,
          returns: update,
        });
        if (Option.isNone(next)) return revision;
        if (next.value.revision <= revision) continue;
        revision = next.value.revision;
        yield* T3.step(
          `apply-${revision}`,
          { returns: Schema.Number },
          Effect.as(receipt.set(revision), revision),
        );
        if (next.value.terminal) return revision;
      }
    }),
);
