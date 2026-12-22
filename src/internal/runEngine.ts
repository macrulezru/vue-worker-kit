import { computed, ref, shallowRef, triggerRef } from 'vue'
import type { ComputedRef, Ref, ShallowRef } from 'vue'
import {
  WORKER_SUPERSEDED,
  WorkerError,
  WorkerUnavailableError,
  createTimeoutError,
  isAbortError,
  isTimeoutError,
  toAbortError,
} from '../errors'
import type { ActivityBus } from './activityBus'
import { createResultCache, defaultCacheKey } from './resultCache'
import type { WorkerClient } from './workerClient'
import type {
  RunOptions,
  StreamingOptions,
  UnwrapMode,
  UseWorkerCacheOptions,
  WorkerConcurrency,
} from '../types'

export interface RunEngineOptions {
  getClient(): WorkerClient
  activityBus: ActivityBus
  concurrency?: WorkerConcurrency
  retries?: number
  retryDelay?: (attempt: number) => number
  cache?: UseWorkerCacheOptions
  streaming?: StreamingOptions['streaming']
  unwrap?: UnwrapMode
  hardCancel?: () => void
  onSettled?: () => void
  /** Awaited before each attempt. Used to wait for worker `init` when `ready` is set. */
  prepareClient?: () => Promise<void>
}

export interface RunEngine {
  run(input: unknown, runOptions?: RunOptions): Promise<unknown>
  cancel(): void
  activeCount: Ref<number>
  isRunning: ComputedRef<boolean>
  progress: ShallowRef<number>
  error: ShallowRef<WorkerError | null>
  chunks: ShallowRef<unknown[]> | undefined
}

interface RunHandle {
  controller: AbortController
  external: boolean
  detach(): void
}

interface SerialEntry {
  start(): Promise<unknown>
  resolve(value: unknown): void
  reject(reason: unknown): void
  started: boolean
  cleanup(): void
}

const HIDDEN_CHUNK_FLUSH_MS = 50

function readStreaming(streaming: RunEngineOptions['streaming']): {
  enabled: boolean
  highWaterMark?: number
} {
  if (streaming === true) return { enabled: true }
  if (streaming && typeof streaming === 'object') {
    return { enabled: true, highWaterMark: streaming.highWaterMark }
  }
  return { enabled: false }
}

export function createRunEngine(options: RunEngineOptions): RunEngine {
  const mode = options.concurrency ?? 'parallel'
  const retries = options.retries ?? 0
  const retryDelay = options.retryDelay
  const streamingConfig = readStreaming(options.streaming)
  const streaming = streamingConfig.enabled
  const highWaterMark = streamingConfig.highWaterMark
  const defaultUnwrap = options.unwrap ?? 'shallow'
  const cache =
    options.cache?.cache === 'lru' ? createResultCache(options.cache.maxCacheSize ?? 50) : null
  const cacheKeyFn = options.cache?.key

  const activeCount = ref(0)
  const isRunning = computed(() => activeCount.value > 0)
  const progress = shallowRef(0)
  const error = shallowRef<WorkerError | null>(null)
  const chunks = streaming ? shallowRef<unknown[]>([]) : undefined

  const handles = new Set<RunHandle>()
  const serialQueue: SerialEntry[] = []
  let serialActive = false
  let latestHandle: RunHandle | null = null
  let chunkFlushScheduled = false

  function flushChunks(): void {
    if (!chunkFlushScheduled || !chunks) return
    chunkFlushScheduled = false
    triggerRef(chunks)
  }

  function scheduleChunkFlush(): void {
    if (!chunks || chunkFlushScheduled) return
    chunkFlushScheduled = true
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
      setTimeout(flushChunks, HIDDEN_CHUNK_FLUSH_MS)
    } else if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(flushChunks)
    } else {
      queueMicrotask(flushChunks)
    }
  }

  function cacheKeyFor(input: unknown, op: string | undefined): string | undefined {
    if (!cache) return undefined
    if (cacheKeyFn) return cacheKeyFn(input, op)
    return defaultCacheKey(input, op)
  }

  function makeHandle(runOptions: RunOptions): RunHandle {
    const controller = new AbortController()
    const callerSignal = runOptions.signal
    let detach = (): void => {}
    if (callerSignal) {
      if (callerSignal.aborted) {
        controller.abort(callerSignal.reason)
      } else {
        const onAbort = (): void => controller.abort(callerSignal.reason)
        callerSignal.addEventListener('abort', onAbort, { once: true })
        detach = () => callerSignal.removeEventListener('abort', onAbort)
      }
    }
    const handle: RunHandle = {
      controller,
      external: callerSignal !== undefined,
      detach: () => detach(),
    }
    handles.add(handle)
    return handle
  }

  function releaseHandle(handle: RunHandle): void {
    handle.detach()
    handles.delete(handle)
  }

  function runOnce(
    handle: RunHandle,
    input: unknown,
    transfer: Transferable[] | undefined,
    signal: AbortSignal,
    onProgress: (value: number, item?: number) => void,
    onChunk: ((chunk: unknown) => void) | undefined,
    sendOptions: { op?: string; unwrap: UnwrapMode; batch?: boolean },
  ): Promise<unknown> {
    const activeClient = options.getClient()
    const { id, promise } = activeClient.send(input, transfer, onProgress, onChunk, sendOptions)

    if (signal.aborted) {
      activeClient.cancel(id, signal.reason)
      return Promise.reject(toAbortError(signal.reason))
    }

    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        activeClient.cancel(id, signal.reason)
        // Terminating the thread kills every request on it. Only do that when this run is
        // the last one still alive — a parallel sibling keeps the worker.
        let othersLive = false
        for (const candidate of handles) {
          if (candidate !== handle && !candidate.controller.signal.aborted) {
            othersLive = true
            break
          }
        }
        if (!othersLive) options.hardCancel?.()
        reject(toAbortError(signal.reason))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        (err) => {
          signal.removeEventListener('abort', onAbort)
          reject(err)
        },
      )
    })
  }

  async function execute(
    handle: RunHandle,
    input: unknown,
    runOptions: RunOptions,
    cacheKey: string | undefined,
  ): Promise<unknown> {
    const signal = handle.controller.signal
    if (mode !== 'parallel') latestHandle = handle
    const isCurrent = (): boolean => mode === 'parallel' || latestHandle === handle

    progress.value = 0
    error.value = null
    if (chunks) chunks.value = []
    const startedAt = Date.now()
    options.activityBus.emit.taskStart()

    const accumulate = streaming && chunks !== undefined
    const onProgress = (value: number, item?: number): void => {
      if (isCurrent()) progress.value = value
      runOptions.onProgress?.(value, item)
    }
    const onChunk =
      accumulate || runOptions.onChunk
        ? (chunk: unknown): void => {
            if (accumulate && chunks && isCurrent()) {
              chunks.value.push(chunk)
              if (
                highWaterMark !== undefined &&
                highWaterMark >= 0 &&
                chunks.value.length > highWaterMark
              ) {
                chunks.value.splice(0, chunks.value.length - highWaterMark)
              }
              scheduleChunkFlush()
            }
            runOptions.onChunk?.(chunk)
          }
        : undefined
    const sendOptions = {
      op: runOptions.op,
      unwrap: runOptions.unwrap ?? defaultUnwrap,
      batch: runOptions.batch,
    }

    try {
      let attempt = 0
      for (;;) {
        if (isCurrent()) {
          progress.value = 0
          if (chunks) chunks.value = []
        }
        try {
          if (options.prepareClient) await options.prepareClient()
          if (signal.aborted) throw toAbortError(signal.reason)
          const result = await runOnce(
            handle,
            input,
            runOptions.transfer,
            signal,
            onProgress,
            onChunk,
            sendOptions,
          )
          if (cacheKey !== undefined && cache) cache.set(cacheKey, result)
          return result
        } catch (err) {
          if (isAbortError(err) || isTimeoutError(err) || err instanceof WorkerUnavailableError) {
            if (isTimeoutError(err) && err instanceof WorkerError) error.value = err
            throw err
          }
          if (attempt < retries) {
            attempt++
            if (retryDelay) {
              const delay = retryDelay(attempt)
              await new Promise((resolve) => setTimeout(resolve, delay))
            }
            continue
          }
          const workerError = err instanceof WorkerError ? err : new WorkerError(String(err))
          error.value = workerError
          options.activityBus.emit.taskError({
            name: workerError.name,
            message: workerError.message,
          })
          throw workerError
        }
      }
    } finally {
      flushChunks()
      options.activityBus.emit.taskEnd(Date.now() - startedAt)
    }
  }

  function drainSerial(): void {
    if (serialActive) return
    const entry = serialQueue.shift()
    if (!entry) return
    serialActive = true
    entry.started = true
    entry.cleanup()
    entry
      .start()
      .then(entry.resolve, entry.reject)
      .finally(() => {
        serialActive = false
        drainSerial()
      })
  }

  function enqueueSerial(handle: RunHandle, start: () => Promise<unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const signal = handle.controller.signal
      if (signal.aborted) {
        reject(toAbortError(signal.reason))
        return
      }
      const entry: SerialEntry = { start, resolve, reject, started: false, cleanup: () => {} }
      const onQueuedAbort = (): void => {
        if (entry.started) return
        const index = serialQueue.indexOf(entry)
        if (index >= 0) serialQueue.splice(index, 1)
        reject(toAbortError(signal.reason))
      }
      signal.addEventListener('abort', onQueuedAbort, { once: true })
      entry.cleanup = () => signal.removeEventListener('abort', onQueuedAbort)
      serialQueue.push(entry)
      drainSerial()
    })
  }

  function supersedeAll(): void {
    for (const handle of Array.from(handles)) handle.controller.abort(WORKER_SUPERSEDED)
  }

  function runUnsafe(input: unknown, runOptions: RunOptions): Promise<unknown> {
    if (retries > 0 && runOptions.transfer && runOptions.transfer.length > 0) {
      throw new WorkerError(
        'retries cannot be combined with transfer: the buffer is detached on the first send, so a later attempt would post a detached buffer.',
        { code: 'RETRIES_WITH_TRANSFER' },
      )
    }

    if (mode === 'latest') supersedeAll()

    const cacheKey = cacheKeyFor(input, runOptions.op)
    if (cache && cacheKey !== undefined) {
      const cached = cache.get(cacheKey)
      if (cached.hit) return Promise.resolve(cached.value)
    }

    const handle = makeHandle(runOptions)
    let timeoutId: ReturnType<typeof setTimeout> | undefined
    if (runOptions.timeout !== undefined) {
      const ms = runOptions.timeout
      timeoutId = setTimeout(() => {
        if (!handle.controller.signal.aborted) handle.controller.abort(createTimeoutError(ms))
      }, ms)
    }
    activeCount.value++

    const settle = (): void => {
      if (timeoutId !== undefined) clearTimeout(timeoutId)
      releaseHandle(handle)
      if (latestHandle === handle) latestHandle = null
      activeCount.value--
      options.onSettled?.()
    }

    const start = (): Promise<unknown> => execute(handle, input, runOptions, cacheKey)
    const promise = mode === 'serial' ? enqueueSerial(handle, start) : start()
    return promise.finally(settle)
  }

  function run(input: unknown, runOptions: RunOptions = {}): Promise<unknown> {
    try {
      return runUnsafe(input, runOptions)
    } catch (err) {
      return Promise.reject(err)
    }
  }

  function cancel(): void {
    for (const handle of Array.from(handles)) handle.controller.abort()
  }

  return { run, cancel, activeCount, isRunning, progress, error, chunks }
}
