# Copy reliability and performance verification

These scripts reproduce the backup-copy incident described in the task and
check the required guarantees against the local `lib/` implementation.

## Functional acceptance

```sh
node task-verify/acceptance.cjs
```

The harness checks:

- six concurrent `copy()` calls to the same missing destination all resolve;
- repeated six-way waves against an existing destination remain successful;
- 3001 source entries (3000 regular files plus one dangling symlink) all land;
- the dangling link remains a symlink instead of being silently counted out;
- source mode `0600` is preserved on files and nested files;
- dangling links still produce `ENOENT` with `dereference: true`;
- default copying preserves symlinks, while `dereference: true` copies targets.

Run the 3000-iteration stability loop as part of acceptance:

```sh
FSE_STRESS_ITERATIONS=3000 node task-verify/acceptance.cjs
```

## Scale benchmark

```sh
node --expose-gc task-verify/bench.cjs --strict
```

The default fixture has 3000 files of 1 MiB plus one dangling symlink. It is
created under `/tmp/fse-extra-copy-bench` and reused on later runs. Useful
overrides:

```sh
FSE_BENCH_ROOT=/tmp/fse-copy-bench \
FSE_BENCH_ROUNDS=3 \
FSE_PERF_LIMIT_MS=1250 \
FSE_MEM_LIMIT_MB=150 \
node --expose-gc task-verify/bench.cjs --strict
```

The strict budget uses the best round: at most `1250ms` (the requested
`1200ms` plus the accepted `50ms` slack) and peak RSS at most `150MB`.
Representative final-result run on this shared 16-CPU container: best round
about `879ms`, peak RSS about `75MB`, with all 3001 entries and mode `0600`
verified. Absolute timings vary when other parallel jobs run broad searches
or coverage suites; the harness keeps the best round and reports every round.

The Mocha regression test is in
`lib/copy/__tests__/copy-concurrent-reliability.test.js` and covers the same
race, count, permission, and bounded-pool invariants without the multi-gigabyte
benchmark fixture.
