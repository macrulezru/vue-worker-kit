# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.0] - 2026-12-22

### Added

- `RunOptions.timeout` (also `WorkerMapOptions.timeout` and pool runs). The run rejects with a `WorkerError` named `TimeoutError` and `code: 'TIMEOUT'` (`isTimeoutError()`, `createTimeoutError()`). The caller's `AbortSignal` is left alone, and a timeout is not retried.
- `defineWorkerHandler(handler, { init })` and the same option on `defineWorkerOperations()`. `init` runs once before any `run`; the worker posts `{ type: 'ready' }` or `{ type: 'ready', error }`. `ready: true` on `useWorker()`, `useSharedWorker()` and the pool makes `warmup()` / `run()` wait for that message. On a `SharedWorker`, `init` runs once per connected port.
- `ctx.reportChunk(chunk, transfer)` moves transferable objects with the chunk. `streaming: { highWaterMark }` keeps only the last N chunks; `streaming: true` stays unbounded.
- `useWorkerComputed` options `cancel: 'cooperative' | 'restart'` (default `'cooperative'`) and `transfer(input)`. `'restart'` aborts the previous controller and terminates that worker before the next `run()`.
- Pool `map()`: `batchSize` (default `1`) posts one `batch` message for several items and keeps result order; `onItemProgress(index, value)`; `abortRestOnError` aborts the rest after the first item failure and rejects with that failure.
- Pool parity with a single worker: `retries`, `retryDelay`, `cache`, `timeout`, `ready`. `warmup()` creates one slot per frame and, when `ready` is set, resolves after every slot's `init`.
- Cache: `cache.key(input, op)`. A stored `undefined` is a hit. `createResultCache` is internal; `createCacheKey()` is unchanged.

### Changed

- The default pool size is `Math.max(1, navigator.hardwareConcurrency - 1)`. One logical core stays with the UI. The SSR fallback is still `4`.
- `retries` together with a non-empty `transfer` list fails immediately with `WorkerError` `code: 'RETRIES_WITH_TRANSFER'`, before anything is posted. A detached buffer cannot be sent again.
- The result cache stores and returns `structuredClone` copies. Mutating a hit does not change the next read. Values that cannot be cloned are not stored; the run's own return value is still delivered.
- The default cache key no longer fails the run when `JSON.stringify` throws (`BigInt`, a cycle). That call skips the cache. A custom `key` that throws still rejects the run.
- `cancel()` in `parallel` mode also aborts a run that was started with its own `AbortSignal`. The caller's signal is not aborted.
- `hardCancelOnAbort` terminates the worker only when no other non-aborted run is still using it, so one parallel abort does not dispose its siblings. `latest` still terminates the superseded run: that abort happens before the next run is posted.
- `unwrap: 'deep'` returns the same object when the tree contains no Vue proxy. A nested proxy is still copied, including through a cycle.
- `useWorker()` `idleTimeout` stays `30000`. Pass `false` for a stateful worker that must stay alive. The pool default remains `false`.

### Fixed

- A `SharedWorker` `error` event rejects pending runs on that tab and drops the dead client, so the next `run()` connects again.
- `messageerror` (a message that could not be deserialized) rejects pending runs with `Worker message could not be deserialized` and, for `useWorker()`, terminates the crashed worker.
- `useWorker()` crash handling terminates the worker thread after dropping the client, without replacing the crash error.
- `progress` and `chunks` reset at the start of each retry attempt.

## [0.3.1] - 2026-10-21

### Fixed

- `chunks` is also notified in a hidden tab: when `document.visibilityState` is not `'visible'` the batched notification is scheduled by a 50 ms timer instead of `requestAnimationFrame`, which does not fire in a background tab. A visible tab keeps `requestAnimationFrame`; the final notification when a run settles is unchanged.

### Changed (behaviour fix)

- After `pool.terminate()`, `run()`, `call()` and `map()` reject with `WorkerError('Worker pool terminated', { code: 'POOL_TERMINATED' })` instead of silently creating new workers, so a pool of a disposed component cannot keep working as a zombie. Tasks that were waiting or running at the moment of `terminate()` reject with the same error (they used to reject with an `AbortError`). `warmup()` still does nothing after `terminate()`. A single `useWorker().terminate()` is unchanged: the next `run()` creates a new worker.

### Added

- `pool.restart()` re-opens a terminated pool.
- `npm run test:browser`: a Playwright run (Chromium, Firefox, WebKit) of the new `demo/cancel-yield.html` stand; also a non-blocking `browser` job in CI.
- Tests: `chunks` in a hidden tab, `terminate()`/`restart()` of a pool, `affinity` rules, and a documentation drift check (`tests/docs.drift.test.ts`: every public export must be mentioned in the AI reference; set `VWK_AI_REFERENCE` when the reference is not at the default path, skipped with a warning in CI when the file is missing).

### Docs

- `affinity` rules written down: the binding is not moved when a task is forced onto another slot; it is released when the slot disappears (`idleTimeout`, crash, `hardCancelOnAbort`, `terminate()`) and binds again to the slot that takes the next task; `'strict'` waits for its slot and never creates extra ones.
- README, site and AI reference synchronised with the code: concurrency modes, cooperative and hard cancellation, typed operations, errors with data, `unwrap`, `terminate()` of a single worker versus a pool, "which one to use" table, and `RunOptions.hardCancelOnAbort`/`affinity` noted as pool-only.
- New README section "How often to call `yield()`".

### Verified

- `ctx.yield()` cancellation in real browsers (Playwright, 100 attempts, random cancel delay): with about 4 ms of work between `yield()` calls the loop stops after at most 2 further `yield()` calls in Chromium, Firefox and WebKit, 100 of 100, and always with an `AbortError`. Several runs repeated the result. The implementation was not changed: a `MessageChannel` yield costs about 20 µs in Chromium and Firefox and 0.3–0.4 ms in WebKit (under the 1 ms limit). Yielding every ~0.3 ms makes the number of calls grow (Firefox up to 8, WebKit up to 4) because delivering the cancel message takes longer than one yield; a `setTimeout(0)` round was measured and rejected as it costs about 5 ms per `yield()` in Chromium. Recommendation: call `yield()` every few milliseconds of work.
- Bundle size: +273 B raw, +111 B gzip over 0.3.0 (ESM, all entries).

## [0.3.0] - 2026-10-21

### Fixed

- `chunks` of `useWorker()` / `useSharedWorker()` is now reactive: every push is followed by a `triggerRef`, coalesced into one microtask/frame, so a watcher or template sees the stream as it arrives.
- A worker pool recovers from a crashed worker: the dead slot is removed and terminated, `busyCount` / `stats` stay correct, and the queue goes on with freshly created slots.

### Added

- Pool: queued tasks can be cancelled (the promise rejects at once, `queued` drops) and `hardCancelOnAbort` (pool option, `RunOptions`, `WorkerMapOptions`; the call wins) terminates the slot of the cancelled task. A `map()` with a shared signal ends every busy slot.
- `ctx.yield()` and `ctx.throwIfAborted()` for cooperative cancellation in long loops.
- `run(input, { onProgress, onChunk })` on `useWorker()` / `useSharedWorker()`, next to the shared refs. `onChunk` without `streaming` neither warns nor fills `chunks`.
- `concurrency: 'parallel' | 'latest' | 'serial'`. `latest` supersedes older runs with an `AbortError` whose `reason` is `WORKER_SUPERSEDED` (`isSupersededError()`); `serial` queues runs and `cancel()` drops the queue.
- `defineWorkerOperations()` and `call(name, input, options)` with inferred types, `UNKNOWN_OPERATION`, `WorkerModuleOperations` / `WorkerOperationInput` / `WorkerOperationOutput`; the cache key includes the operation.
- `WorkerHandlerError` with `code` / `details` / `cause` (up to 3 levels); not cloneable details become a string with `detailsDropped: true`.
- `unwrap: 'shallow' | 'deep'` and, in dev, a `DataCloneError` hint naming the path to the first reactive proxy.
- `useWorkerComputed()`: `worker`, `immediate` options and `refresh()`.
- Pool `idleTimeout` and `RunOptions.affinity` with pool `affinityMode: 'prefer' | 'strict'`.
- Tests on real `worker_threads` for cooperative cancel, `hardCancelOnAbort`, `latest` and pool `map`.

## [0.2.0] - 2026-08-19

### Added

- `useSharedWorker()` (`/shared`) — reuses a single `SharedWorker` across every tab/window of the same origin that connects to it. The exact same `defineWorkerHandler()` module works for both `new Worker(...)` and `new SharedWorker(...)`; `attachSharedWorkerProtocol()` wires the worker side onto `self.onconnect`/per-tab `MessagePort`, isolating each tab's request-id space and cancellation state from every other tab's. `connect()`/`disconnect()` manage this tab's own connection explicitly; `disconnect()` never terminates the worker for other still-connected tabs. `portCount` reports how many tabs the worker has seen connect — best-effort, since a `MessagePort` has no platform-level "the other end went away" signal, so it only decrements on a cooperative `disconnect()`, not a crashed/force-closed tab. Not supported in Safari iOS / Chrome Android (no `SharedWorker` constructor there); throws `WorkerUnavailableError` in that case.
- `useWorker()` / `useSharedWorker()`: `cache: { cache: 'lru', maxCacheSize }` — memoizes results by `JSON.stringify(input)` (also exported standalone as `createCacheKey()`), and `retryDelay(attempt)` for backoff between automatic retries.
- `useWorker()` / `useSharedWorker()`: `streaming: true` + `ctx.reportChunk(chunk)` — a worker handler can push intermediate results into a reactive `chunks: ShallowRef<unknown[]>` before its final return, for progressive/streaming consumers.
- `useWorker()` / `createWorkerPool()`: `warmup(): Promise<void>` — pre-creates the worker(s) without running a task, to avoid cold-start latency on the first real call.
- `pool.map(items, options?)`: `signal?: AbortSignal` (cancels every still-running item) and `transfer?: (item) => Transferable[]` (per-item zero-copy transfer), alongside the existing `concurrency?`.
- `createWorkerActivityMonitor()`/`<WorkerActivityPanel>` now also accept a `useSharedWorker()` instance, not just a pool or a single `useWorker()`.
- CI (GitHub Actions): typecheck, test, lint, and build run on every push/PR, for both the package and `demo/`, on Node 20.19 and Node 22.13.
- Demo (`demo/`) gained a `useSharedWorker()` section — open a second tab from inside the demo and watch `portCount` and a `workerInstanceId` (generated once by the worker itself, not per tab) sync live, concrete proof both tabs share one worker instance. README now links to the demo with setup instructions, and shows a CI status badge — neither existed before.
- `attachWorkerProtocol()` (`/worker`) now returns a `WorkerProtocolHandle` (`{ abortAll(reason?) }`) instead of `void`, so a caller wiring its own scope/port can abort every in-flight `run` request on it — used by `attachSharedWorkerProtocol()`'s own `disconnect` handling (see Fixed).

### Changed

- **`engines.node` raised from `>=18` to `^20.19.0 || ^22.13.0 || >=24.0.0`**, to match reality rather than assert something untrue: `eslint@10`, `vite@8`, `vue-tsc@3`, `vitest@4`, `happy-dom@20`, and `tinybench@6` all independently dropped Node 18 (EOL since April 2025) — verified by actually running `npm ci` under Node 18 and reading every `EBADENGINE` warning, not assumed. This only affects contributors building the package from source; the published `dist/` is plain browser/Vue JS with no Node-version dependency of its own.

### Fixed

- **Found while adding a message type to the worker protocol**: `attachWorkerProtocol`'s message handler treated anything that wasn't `'cancel'` as a `'run'` request, `id`/`input` included — a forward-compatibility hazard for any future message type (and would have made a naive `useSharedWorker` teardown message silently run the handler with `undefined` input). Now explicitly ignores anything that isn't `'run'` or `'cancel'`.
- **Found while wiring the package's own barrel file**: `createCacheKey` (a plain function) was re-exported via `export type { createCacheKey }` — TypeScript type-checked that without complaint and even emitted it into `dist/index.d.ts`, but a type-only export is erased at build time, so `dist/index.mjs`/`.cjs` silently shipped without it: a runtime `TypeError` for anyone who imported and called it, despite a clean `tsc --noEmit`. Regression-tested by importing the whole `src/index.ts` barrel and asserting every documented runtime export is actually callable, not just type-checkable.
- **Found in code review**: a cooperative `disconnect()` on `useSharedWorker()` closed that tab's port without aborting whatever `run()` it still had in flight on the worker side — the handler kept computing for a client that had already rejected the promise and would never see the result. `attachSharedWorkerProtocol()` now calls the new `WorkerProtocolHandle.abortAll()` before closing the port, so a handler checking `ctx.signal` cooperatively stops as soon as it next looks.

## [0.1.3] - 2026-07-20

### Fixed

- README's issues link pointed at the wrong repo (`vue-virtual-scroller-kit`, copy-paste leftover) instead of `vue-worker-kit`.

## [0.1.2] - 2026-07-19

### Added

- README: License, Author, and "Support the project" sections.

## [0.1.1] - 2026-07-19

### Changed

- README: added the header banner image.

### Removed

- README's "Not in v1 (roadmap)" section, which had named `SharedWorker`, `OffscreenCanvas` helpers, and a worker-side reactive store as deliberately deferred. (`useSharedWorker()` shipped in [0.2.0](#020---2026-08-19); the other two remain out of scope.)

## [0.1.0] - 2026-07-19

### Added

- `defineWorkerHandler()` (`/worker`) — declares a worker's handler function; wires the `run`/`cancel` message protocol automatically and only actually starts the message loop inside a real `WorkerGlobalScope`, so importing the file anywhere else (e.g. accidentally into the main bundle) is inert
- `useWorker<typeof import('./x.worker')>()` — input/output types inferred straight from the worker file via `typeof import(...)` (type-only, erased at compile time — the worker's code never reaches the main bundle just because its type is referenced), no manual generics on either side
  - `run(input, { transfer?, signal? }) => Promise<Output>`, `isRunning`, `progress`, `error`, `cancel()`
  - `idleTimeout` (default `30000`, `false` to disable) — worker self-terminates when idle, next `run()` transparently recreates it
  - `retries` (default `0`) — automatic retry on rejection, never applied to cancellations
  - `hardCancelOnAbort` — terminate & recreate the worker immediately on abort instead of waiting for cooperative `ctx.signal` handling
  - Automatic `terminate()` via `onScopeDispose` when called inside an active effect scope
- `createWorkerPool()` / `useWorkerPool()` (`/pool`) — a pool of lazily-created workers for many small independent tasks
  - `pool.run(input, options?)`, `pool.map(items, { concurrency? })` (bounded parallelism, results in input order), `pool.stats` (`{ busy, idle, queued }`, reactive), `pool.terminate()`
  - `size` defaults to `navigator.hardwareConcurrency` (the browser's real logical core/thread count on the machine actually running the app, not a value picked at development time), falling back to `4` where `navigator` is unavailable (SSR)
- `useWorkerComputed()` (`/computed`) — a `computed()` that recalculates inside a worker whenever its reactive source changes; `debounce` option; stale results from a superseded run are discarded by generation number rather than by forcefully killing the worker
- `ctx: WorkerContext` inside the handler — `signal` (cooperative cancellation), `reportProgress(value)` (throttled to ~20 msgs/sec, but always followed by an unthrottled final `1` right before the result, so `progress` reliably reaches 100% even if the handler only reports at periodic checkpoints), `transfer(...transferables)` (send part of the result back zero-copy instead of structured-clone copying)
- `WorkerError` (`.workerStack` from inside the worker, `.cause` a synthetic error created at the `run()` call site, so both ends of a failure show up together), `WorkerUnavailableError` (thrown, never wrapped or retried, instead of a raw `ReferenceError` when `run()` is called somewhere with no global `Worker`, typically SSR), `DataCloneError`-named `WorkerError` for structured-clone failures
- Reactive inputs (a `ref`/`reactive` value passed straight from a component) are automatically unwrapped via `toRaw()` before being posted — a live Proxy isn't structured-cloneable in any JS engine, and this is exactly the shape `useWorkerComputed`'s `source()` getter naturally produces
- `/devtools` — `createWorkerActivityMonitor()` + `<WorkerActivityPanel>`, a dependency-free (no `@vue/devtools-api`) debug panel showing busy/idle/queued counts, average task time, and recent errors, driven by an internal activity-bus subscription (no polling)
- SSR-safe: `Worker` is never constructed until `run()` is actually called; `<ClientOnly>` usage documented for Nuxt
- Zero runtime dependencies beyond `vue` (peer, `^3.4.0`); core (`useWorker` + its shared internal chunk) ~2.3 kB gzip; `pool`/`computed`/`devtools`/`worker` are each their own chunk, not pulled in unless imported
- Interactive demo (`demo/`) — `useWorker` vs. main-thread comparison (with a "longest UI freeze" metric and a live main-thread-responsiveness indicator, not a completion-time comparison — a single worker isn't faster, only non-blocking), transferables, a real parallel-speedup comparison via `createWorkerPool` (prime counting, sequential vs. pool, with a live per-worker "lanes" busy indicator), `useWorkerComputed`, error handling

### Fixed

- **Found before this ever shipped, while writing tests**: `run()` wrapped _any_ non-abort rejection — including `WorkerUnavailableError` — into a generic `WorkerError`, so the documented SSR-detection type never actually reached calling code as itself. Now propagates unwrapped and unretried, the same way `AbortError` does.
- **Found before this ever shipped, via a real bug hit while building the demo**: `pool.terminate()` reset `busyCount` synchronously, but already-dispatched tasks settling afterward (via the client's own async rejection) decremented it a second time, driving it negative. Guarded with a `terminated` flag that suppresses the redundant bookkeeping without swallowing the task's own rejection.
