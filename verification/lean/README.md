# Lean models

Formal models of stratasync's sync algorithms, written in Lean 4 with no
dependencies beyond core. Each module mirrors one subsystem, states the
invariants the TypeScript code relies on, and proves them. When a property
failed to hold, the module keeps a `bug_*` theorem that proves the
counterexample on the original model, alongside the fixed model and its
proof. Every counterexample has a matching vitest regression test.

```bash
# Install elan once: https://github.com/leanprover/elan
cd verification/lean
lake build
```

No module uses `sorry`, `axiom`, or `native_decide`. CI enforces it: the
`Lean proofs` job runs `scripts/check-lean-proofs.sh`, which builds the
models, fails if the build reports a declaration that uses `sorry`, and then
runs `lake env lean CheckAxioms.lean`. That file collects the axioms behind
every declaration in the `StrataSync` modules (what `#print axioms` shows)
and fails on anything other than `propext`, `Classical.choice` and
`Quot.sound`, so `sorryAx`, a declared `axiom` and the auxiliary axiom
`native_decide` adds are all caught.

| Module          | Code it models                                                                                                                                              | Main results                                                                                                                                                                                                                                                                                                                                                                             |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DeltaPipeline` | `client/src/sync/{delta-pipeline,cursor}.ts`, `core/src/sync/{sync-id,delta-applier}.ts`                                                                    | Sync-id comparison equals numeric order; deltas apply exactly once, in order, under any mix of sources; the cursor is monotone and crash-safe, and never passes the identity maps (a failed packet is redelivered); stale catch-up pages, stream restarts and re-bootstrap resumes never cross runs; updates, archives and unarchives never create stub rows for rows not stored locally |
| `Outbox`        | `client/src/outbox-manager.ts`, `storage-idb/src/stores/outbox.ts`                                                                                          | Deliveries are a prefix of the queue after transport failures; a failed send is always rescheduled, so one healthy retry delivers everything owed; no transaction is sent twice; server dedup applies each once; rollback uses the latest rebased original; replay follows batchIndex even if the clock steps back; a transaction is reported rejected iff the server never applies it   |
| `Rebase`        | `core/src/sync/rebase.ts`, `core/src/transaction/create.ts`, `client/src/{history-manager,identity-map}.ts`                                                 | Field merges commute; rollback after any number of packets restores the server row; undo/redo are inverses; identity-map LRU stays well-formed                                                                                                                                                                                                                                           |
| `Orchestrator`  | `client/src/sync-orchestrator.ts`, `client/src/sync/bootstrap-runner.ts`, `client/src/internal/{gate,async-queue}.ts`, `transport-graphql/src/websocket.ts` | Continuations from a cancelled run are inert; at most one live subscription and one live socket; gate and queue are FIFO with no lost wakeups or wedging                                                                                                                                                                                                                                 |
| `Server`        | `server/src/**`                                                                                                                                             | AsyncMutex exclusion and FIFO; subscribe/replay/live handoff delivers exactly C+1..n; publishes arriving out of order across processes are gap-filled so no committed id is skipped; concurrent duplicate submissions dedupe; stale cursors are detected even after retention empties the table; keyset pagination (including NULL cursor fields) never skips or repeats                 |

The models are hand-written abstractions, not extracted from the
TypeScript. They catch design-level races and ordering bugs; they do not
prove the TypeScript matches the model. Keep them in sync when the
algorithms they describe change.
