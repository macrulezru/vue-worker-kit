import { computed, getCurrentScope, onScopeDispose, ref } from 'vue'
import type { ComputedRef } from 'vue'
import {
  WorkerError,
  WorkerUnavailableError,
  createTimeoutError,
  isAbortError,
  isTimeoutError,
  toAbortError,
} from '../errors'
import { attachActivityBus, createActivityBus } from '../internal/activityBus'
import { createResultCache, defaultCacheKey } from '../internal/resultCache'
import { createWorkerClient, type WorkerClient } from '../internal/workerClient'
import type { WorkerLike } from '../protocol'
import type { WorkerOperationMap } from '../worker/defineWorkerHandler'
import type {
  RunOptions,
  RetryStrategyOptions,
  UnwrapMode,
  UnwrapOptions,
  UseWorkerCacheOptions,
  WorkerMapOptions,
  WorkerModuleInput,
  WorkerModuleOperations,
  WorkerModuleOutput,
  WorkerOperationsCaller,
} from '../types'

export type AffinityMode = 'prefer' | 'strict'

export interface WorkerPoolOptions extends UnwrapOptions, RetryStrategyOptions {
  /** Same LRU as `useWorker({ cache })`, shared by every slot. */
  cache?: UseWorkerCacheOptions
  /** Wait for each worker's `init` (`ready`) during `warmup()` and before a task is sent. */
  ready?: boolean
  /**
   * Number of workers to create, lazily, as tasks arrive. Defaults to
   * `navigator.hardwareConcurrency` — the browser's own report of available logical
   * cores/threads — so a pool made without an explicit `size` scales to whatever machine
   * it's actually running on, rather than a number picked at development time. Falls back to
   * `4` where `navigator` doesn't exist (SSR) or doesn't report it.
   */
  size?: number
  hardCancelOnAbort?: boolean
  idleTimeout?: number | false
  affinityMode?: AffinityMode
}

function defaultPoolSize(): number {
  if (typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number') {
    // Leave one logical core for the UI thread. A machine with a single core still gets one worker.
    return Math.max(1, navigator.hardwareConcurrency - 1)
  }
  return 4
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    // A frame only exists in a document. Node (and fake timers that install a bare
    // requestAnimationFrame) fall through to a 0ms timer, which tests can flush.
    if (typeof document !== 'undefined' && typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => resolve())
    } else {
      setTimeout(resolve, 0)
    }
  })
}

export interface WorkerPoolStats {
  busy: number
  idle: number
  queued: number
}

export interface WorkerPoolCommon {
  readonly stats: ComputedRef<WorkerPoolStats>
  readonly size: number
  terminate(): void
  restart(): void
  /** Pre-create all workers up to `size` without running any tasks. */
  warmup(): Promise<void>
}

export interface WorkerPool<In, Out> extends WorkerPoolCommon {
  run(input: In, options?: RunOptions): Promise<Out>
  map(items: In[], options?: WorkerMapOptions<In>): Promise<Out[]>
}

export interface WorkerPoolOperations<Ops extends WorkerOperationMap>
  extends WorkerPoolCommon, WorkerOperationsCaller<Ops> {}

export type WorkerPoolFor<TModule> = [WorkerModuleOperations<TModule>] extends [never]
  ? WorkerPool<WorkerModuleInput<TModule>, WorkerModuleOutput<TModule>>
  : WorkerPoolOperations<WorkerModuleOperations<TModule>>

interface QueuedTask {
  input: unknown
  transfer?: Transferable[]
  signal?: AbortSignal
  onProgress?: (value: number, item?: number) => void
  onChunk?: (chunk: unknown) => void
  op?: string
  unwrap: UnwrapMode
  batch?: boolean
  hardCancel: boolean
  affinity?: string | number
  detachQueuedAbort?: () => void
  cancelTimer?: () => void
  resolve(output: unknown): void
  reject(error: unknown): void
}

interface Slot {
  worker: WorkerLike
  client: WorkerClient
  busy: boolean
  dead: boolean
  idleTimer?: ReturnType<typeof setTimeout>
}

/**
 * A pool of lazily-created workers for many small, independent tasks (e.g. resizing
 * hundreds of images). `TModule` is `typeof import('./x.worker')`, same convention as
 * `useWorker`.
 */
export function createWorkerPool<TModule>(
  factory: () => Worker,
  options: WorkerPoolOptions = {},
): WorkerPoolFor<TModule> {
  const size = options.size ?? defaultPoolSize()
  const hardCancelDefault = options.hardCancelOnAbort ?? false
  const idleTimeout = options.idleTimeout ?? false
  const affinityMode = options.affinityMode ?? 'prefer'
  const defaultUnwrap = options.unwrap ?? 'shallow'
  const retries = options.retries ?? 0
  const retryDelay = options.retryDelay
  const cache =
    options.cache?.cache === 'lru' ? createResultCache(options.cache.maxCacheSize ?? 50) : null
  const cacheKeyFn = options.cache?.key
  const slots: Slot[] = []
  const queue: QueuedTask[] = []
  const affinitySlots = new Map<string | number, Slot>()
  const busyCount = ref(0)
  const queuedCount = ref(0)
  const slotCount = ref(0)
  const activityBus = createActivityBus()
  let terminated = false

  const stats = computed<WorkerPoolStats>(() => ({
    busy: busyCount.value,
    idle: slotCount.value - busyCount.value,
    queued: queuedCount.value,
  }))

  function clearSlotTimer(slot: Slot): void {
    if (slot.idleTimer !== undefined) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = undefined
    }
  }

  function scheduleSlotIdle(slot: Slot): void {
    clearSlotTimer(slot)
    if (idleTimeout === false || slot.dead || slot.busy) return
    slot.idleTimer = setTimeout(() => {
      slot.idleTimer = undefined
      if (!slot.busy) removeSlot(slot)
    }, idleTimeout)
  }

  function removeSlot(slot: Slot, reason?: Error): void {
    if (slot.dead) return
    slot.dead = true
    clearSlotTimer(slot)
    const index = slots.indexOf(slot)
    if (index >= 0) {
      slots.splice(index, 1)
      slotCount.value = slots.length
    }
    if (slot.busy) {
      slot.busy = false
      busyCount.value--
    }
    for (const [key, owner] of Array.from(affinitySlots)) {
      if (owner === slot) affinitySlots.delete(key)
    }
    slot.client.dispose(reason ?? toAbortError('Worker slot terminated'))
    slot.worker.terminate()
  }

  function createSlot(): Slot {
    if (typeof Worker === 'undefined') {
      throw new WorkerUnavailableError()
    }
    const worker = factory() as unknown as WorkerLike
    const slot = { worker, busy: false, dead: false } as Slot
    slot.client = createWorkerClient(worker, () => {
      removeSlot(slot)
      pump()
    })
    slots.push(slot)
    slotCount.value = slots.length
    return slot
  }

  function pickSlot(task: QueuedTask): Slot | undefined {
    const preferred = task.affinity !== undefined ? affinitySlots.get(task.affinity) : undefined
    if (preferred && !preferred.busy) return preferred
    if (preferred && affinityMode === 'strict') return undefined
    const free = slots.find((candidate) => !candidate.busy)
    if (free) return free
    if (slots.length >= size) return undefined
    return createSlot()
  }

  function pump(): void {
    let index = 0
    while (index < queue.length) {
      const task = queue[index]
      const slot = pickSlot(task)
      if (!slot) {
        index++
        continue
      }
      queue.splice(index, 1)
      queuedCount.value--
      task.detachQueuedAbort?.()
      dispatch(slot, task)
    }
  }

  function dispatch(slot: Slot, task: QueuedTask): void {
    clearSlotTimer(slot)
    slot.busy = true
    busyCount.value++
    if (task.affinity !== undefined && !affinitySlots.has(task.affinity)) {
      affinitySlots.set(task.affinity, slot)
    }

    const signal = task.signal

    const finish = (): void => {
      if (!slot.dead) {
        slot.busy = false
        busyCount.value--
        scheduleSlotIdle(slot)
      }
      pump()
    }

    if (signal?.aborted) {
      task.cancelTimer?.()
      task.reject(toAbortError(signal.reason))
      finish()
      return
    }

    const sendNow = (): void => {
      const startedAt = Date.now()
      activityBus.emit.taskStart()
      const { id, promise } = slot.client.send(
        task.input,
        task.transfer,
        task.onProgress,
        task.onChunk,
        {
          op: task.op,
          unwrap: task.unwrap,
          batch: task.batch,
        },
      )
      const onAbort = (): void => {
        slot.client.cancel(id, signal?.reason)
        task.reject(toAbortError(signal?.reason))
        if (task.hardCancel) removeSlot(slot)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (value) => {
          signal?.removeEventListener('abort', onAbort)
          task.cancelTimer?.()
          activityBus.emit.taskEnd(Date.now() - startedAt)
          task.resolve(value)
          finish()
        },
        (err) => {
          signal?.removeEventListener('abort', onAbort)
          task.cancelTimer?.()
          activityBus.emit.taskEnd(Date.now() - startedAt)
          if (!signal?.aborted) {
            const workerError = err as Error
            activityBus.emit.taskError({ name: workerError.name, message: workerError.message })
            task.reject(err)
          }
          finish()
        },
      )
    }

    if (!options.ready) {
      sendNow()
      return
    }
    void slot.client.whenReady().then(
      () => {
        if (slot.dead) return
        if (signal?.aborted) {
          task.cancelTimer?.()
          task.reject(toAbortError(signal.reason))
          finish()
          return
        }
        sendNow()
      },
      (err) => {
        task.cancelTimer?.()
        task.reject(err)
        finish()
      },
    )
  }

  function cacheKeyFor(input: unknown, op: string | undefined): string | undefined {
    if (!cache) return undefined
    if (cacheKeyFn) return cacheKeyFn(input, op)
    return defaultCacheKey(input, op)
  }

  function enqueue(input: unknown, runOptions: RunOptions = {}): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (terminated) {
        reject(createTerminatedError())
        return
      }
      if (retries > 0 && runOptions.transfer && runOptions.transfer.length > 0) {
        reject(
          new WorkerError(
            'retries cannot be combined with transfer: the buffer is detached on the first send, so a later attempt would post a detached buffer.',
            { code: 'RETRIES_WITH_TRANSFER' },
          ),
        )
        return
      }
      const userSignal = runOptions.signal
      if (userSignal?.aborted) {
        reject(toAbortError(userSignal.reason))
        return
      }
      let signal = userSignal
      let cancelTimer: (() => void) | undefined
      if (runOptions.timeout !== undefined) {
        const timeoutController = new AbortController()
        const ms = runOptions.timeout
        const timer = setTimeout(() => timeoutController.abort(createTimeoutError(ms)), ms)
        cancelTimer = () => clearTimeout(timer)
        if (userSignal) {
          userSignal.addEventListener('abort', () => timeoutController.abort(userSignal.reason), {
            once: true,
          })
        }
        signal = timeoutController.signal
      }
      const task: QueuedTask = {
        input,
        transfer: runOptions.transfer,
        signal,
        onProgress: runOptions.onProgress,
        onChunk: runOptions.onChunk,
        op: runOptions.op,
        unwrap: runOptions.unwrap ?? defaultUnwrap,
        batch: runOptions.batch,
        hardCancel: runOptions.hardCancelOnAbort ?? hardCancelDefault,
        affinity: runOptions.affinity,
        cancelTimer,
        resolve,
        reject,
      }
      if (signal) {
        const onQueuedAbort = (): void => {
          const index = queue.indexOf(task)
          if (index < 0) return
          queue.splice(index, 1)
          queuedCount.value--
          task.cancelTimer?.()
          reject(toAbortError(signal.reason))
        }
        signal.addEventListener('abort', onQueuedAbort, { once: true })
        task.detachQueuedAbort = () => signal.removeEventListener('abort', onQueuedAbort)
      }
      queue.push(task)
      queuedCount.value++
      pump()
    })
  }

  async function run(input: unknown, runOptions: RunOptions = {}): Promise<unknown> {
    const key = cacheKeyFor(input, runOptions.op)
    if (cache && key !== undefined) {
      const cached = cache.get(key)
      if (cached.hit) return cached.value
    }

    let attempt = 0
    for (;;) {
      try {
        const result = await enqueue(input, runOptions)
        if (cache && key !== undefined) cache.set(key, result)
        return result
      } catch (err) {
        if (
          isAbortError(err) ||
          isTimeoutError(err) ||
          err instanceof WorkerUnavailableError ||
          (err instanceof WorkerError &&
            (err.code === 'RETRIES_WITH_TRANSFER' || err.code === 'POOL_TERMINATED'))
        ) {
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
        throw err instanceof WorkerError ? err : new WorkerError(String(err))
      }
    }
  }

  function call(name: string, input: unknown, runOptions: RunOptions = {}): Promise<unknown> {
    return run(input, { ...runOptions, op: name })
  }

  async function map(items: unknown[], mapOptions: WorkerMapOptions = {}): Promise<unknown[]> {
    const batchSize = Math.max(1, mapOptions.batchSize ?? 1)
    const batches = Math.ceil(items.length / batchSize)
    const concurrency = Math.max(1, mapOptions.concurrency ?? size)
    const results: unknown[] = new Array(items.length)
    const rest = new AbortController()
    const globalSignal = mapOptions.signal
    if (globalSignal) {
      if (globalSignal.aborted) rest.abort(globalSignal.reason)
      else {
        globalSignal.addEventListener('abort', () => rest.abort(globalSignal.reason), {
          once: true,
        })
      }
    }
    let failed: unknown
    let nextIndex = 0
    const signal = mapOptions.abortRestOnError || globalSignal ? rest.signal : undefined

    async function worker(): Promise<void> {
      for (;;) {
        if (mapOptions.abortRestOnError && rest.signal.aborted) return
        const index = nextIndex
        nextIndex += batchSize
        if (index >= items.length) return
        const slice = items.slice(index, index + batchSize)
        try {
          if (batchSize === 1) {
            const item = slice[0]
            results[index] = await run(item, {
              transfer: mapOptions.transfer?.(item),
              signal,
              onProgress: (value) => {
                mapOptions.onProgress?.(value)
                mapOptions.onItemProgress?.(index, value)
              },
              onChunk: mapOptions.onChunk,
              hardCancelOnAbort: mapOptions.hardCancelOnAbort,
              unwrap: mapOptions.unwrap,
              timeout: mapOptions.timeout,
            })
          } else {
            const transfer = mapOptions.transfer
              ? slice.flatMap((item) => mapOptions.transfer!(item))
              : undefined
            const value = (await run(slice, {
              batch: true,
              transfer,
              signal,
              onProgress: (progressValue, item) => {
                mapOptions.onProgress?.(progressValue)
                if (item !== undefined) mapOptions.onItemProgress?.(index + item, progressValue)
              },
              onChunk: mapOptions.onChunk,
              hardCancelOnAbort: mapOptions.hardCancelOnAbort,
              unwrap: mapOptions.unwrap,
              timeout: mapOptions.timeout,
            })) as unknown[]
            for (let offset = 0; offset < slice.length; offset++) {
              results[index + offset] = value[offset]
            }
          }
        } catch (err) {
          if (mapOptions.abortRestOnError && failed === undefined) {
            failed = err
            if (!rest.signal.aborted) rest.abort(err)
          }
          throw err
        }
      }
    }

    const settled = await Promise.allSettled(
      Array.from(
        { length: Math.min(concurrency, Math.max(batches, items.length === 0 ? 0 : 1)) },
        () => worker(),
      ),
    )
    if (failed !== undefined) throw failed
    const rejected = settled.find((entry) => entry.status === 'rejected')
    if (rejected?.status === 'rejected') throw rejected.reason
    return results
  }

  async function warmup(): Promise<void> {
    if (terminated) return
    const pending: Promise<void>[] = []
    while (slots.length < size) {
      const slot = createSlot()
      scheduleSlotIdle(slot)
      if (options.ready) pending.push(slot.client.whenReady())
      if (slots.length < size) await nextFrame()
    }
    await Promise.all(pending)
  }

  function createTerminatedError(): WorkerError {
    return new WorkerError('Worker pool terminated', { code: 'POOL_TERMINATED' })
  }

  function restart(): void {
    terminated = false
  }

  function terminate(): void {
    terminated = true
    for (const slot of Array.from(slots)) removeSlot(slot, createTerminatedError())
    slots.length = 0
    slotCount.value = 0
    affinitySlots.clear()
    busyCount.value = 0
    for (const task of queue) {
      task.detachQueuedAbort?.()
      task.cancelTimer?.()
      task.reject(createTerminatedError())
    }
    queue.length = 0
    queuedCount.value = 0
  }

  return attachActivityBus(
    { run, call, map, stats, size, terminate, restart, warmup },
    activityBus,
  ) as unknown as WorkerPoolFor<TModule>
}

/** Same as `createWorkerPool`, but auto-terminates via `onScopeDispose` when used inside `setup()`. */
export function useWorkerPool<TModule>(
  factory: () => Worker,
  options: WorkerPoolOptions = {},
): WorkerPoolFor<TModule> {
  const pool = createWorkerPool<TModule>(factory, options)
  if (getCurrentScope()) {
    onScopeDispose(() => pool.terminate())
  }
  return pool
}
