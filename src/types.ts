import type {
  WorkerHandlerModule,
  WorkerOperationMap,
  WorkerOperationsModule,
} from './worker/defineWorkerHandler'

export type UnwrapMode = 'shallow' | 'deep'

export type WorkerConcurrency = 'parallel' | 'latest' | 'serial'

export interface RunOptions {
  transfer?: Transferable[]
  signal?: AbortSignal
  /** Per-run progress reporting — see `WorkerContext.reportProgress`. Called in addition to the
   *  shared `progress` ref of `useWorker()`/`useSharedWorker()`, and as the only channel for pool tasks.
   *  `item` is set for a batched run and is the index inside that batch. */
  onProgress?: (value: number, item?: number) => void
  /** Per-run streamed chunks — see `WorkerContext.reportChunk`. Called in addition to the shared
   *  `chunks` ref (which is gated by the `streaming` option), and as the only channel for pool tasks. */
  onChunk?: (chunk: unknown) => void
  unwrap?: UnwrapMode
  op?: string
  hardCancelOnAbort?: boolean
  affinity?: string | number
  /** Abort the run after this many milliseconds. Not retried. */
  timeout?: number
  /**
   * Treat `input` as an array and run the handler once per element inside one message.
   * `pool.map({ batchSize })` sets this. A hand-written `run()` can too.
   */
  batch?: boolean
}

export interface WorkerMapOptions<T = unknown> {
  /** Number of concurrent tasks. Defaults to pool size. */
  concurrency?: number
  /** Global abort signal for all items. */
  signal?: AbortSignal
  /** Per-item transfer list function for zero-copy transfers. */
  transfer?: (item: T) => Transferable[]
  /** Per-task progress reporting, shared across every item — see `RunOptions.onProgress`. */
  onProgress?: (value: number) => void
  /** Per-task streamed chunks, shared across every item — see `RunOptions.onChunk`. */
  onChunk?: (chunk: unknown) => void
  hardCancelOnAbort?: boolean
  unwrap?: UnwrapMode
  /** Pack this many items into one worker message. Default `1` (one message per item). */
  batchSize?: number
  /** After the first item rejects, abort every other item still queued or running. */
  abortRestOnError?: boolean
  /** Progress for one item. `index` is the position in the `map()` input array. */
  onItemProgress?: (index: number, value: number) => void
  /** Applied to every item, same meaning as `RunOptions.timeout`. */
  timeout?: number
}

export interface UseWorkerCacheOptions {
  /** Enable LRU cache for results. */
  cache?: 'lru'
  /** Maximum cache size. Default `50`. */
  maxCacheSize?: number
  /**
   * Cache key. Default is `JSON.stringify` of the input (and the operation name).
   * Return a stable string. When the default serializer throws, the result is not cached
   * and the run still proceeds.
   */
  key?: (input: unknown, op?: string) => string
}

export interface RetryStrategyOptions {
  /** Number of retries. Default `0`. */
  retries?: number
  /** Delay function for exponential backoff. Default: immediate retry. */
  retryDelay?: (attempt: number) => number
}

export interface StreamingOptions {
  /**
   * Enable streaming mode with chunked results.
   * `highWaterMark` keeps only the last N chunks (a ring). Omit it to keep every chunk.
   */
  streaming?: boolean | { highWaterMark?: number }
}

export interface UnwrapOptions {
  unwrap?: UnwrapMode
}

export interface ConcurrencyOptions {
  concurrency?: WorkerConcurrency
}

/**
 * Extracts the handler's input type from `typeof import('./x.worker')` — the module
 * namespace type, whose `default` export is the `WorkerHandlerModule<In, Out>` returned by
 * `defineWorkerHandler()`. Type-only: nothing here runs, so no worker code reaches the
 * main bundle just because its type is referenced.
 */
export type WorkerModuleInput<T> = T extends { default: WorkerHandlerModule<infer In, unknown> }
  ? In
  : never

export type WorkerModuleOutput<T> = T extends { default: WorkerHandlerModule<unknown, infer Out> }
  ? Out
  : never

export type WorkerModuleOperations<T> = T extends { default: WorkerOperationsModule<infer Ops> }
  ? Ops
  : never

export type WorkerOperationName<T> = Extract<keyof WorkerModuleOperations<T>, string>

export type WorkerOperationInput<T, K extends WorkerOperationName<T>> = Parameters<
  WorkerModuleOperations<T>[K]
>[0]

export type WorkerOperationOutput<T, K extends WorkerOperationName<T>> = Awaited<
  ReturnType<WorkerModuleOperations<T>[K]>
>

export type OperationInput<Ops extends WorkerOperationMap, K extends keyof Ops> = Parameters<
  Ops[K]
>[0]

export type OperationOutput<Ops extends WorkerOperationMap, K extends keyof Ops> = Awaited<
  ReturnType<Ops[K]>
>

export interface WorkerOperationsCaller<Ops extends WorkerOperationMap> {
  call<K extends Extract<keyof Ops, string>>(
    name: K,
    input: OperationInput<Ops, K>,
    options?: RunOptions,
  ): Promise<OperationOutput<Ops, K>>
}

export type IsOperationsModule<T> = [WorkerModuleOperations<T>] extends [never] ? false : true

/** Default cache key. Throws on values `JSON.stringify` cannot handle (BigInt, cycles). */
export function createCacheKey(input: unknown, op?: string): string {
  return op === undefined ? JSON.stringify(input) : JSON.stringify([op, input])
}
