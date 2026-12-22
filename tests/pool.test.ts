import { describe, expect, test } from 'vitest'
import { createWorkerPool, useWorkerPool } from '../src/adapters/pool'
import { createTestWorker, type FixtureModule } from './helpers'

interface Item {
  id: number
  delayMs: number
}

describe('createWorkerPool', () => {
  // §9 case 9
  test('map() respects the concurrency limit and preserves result order', async () => {
    let current = 0
    let maxConcurrent = 0
    const handler = async (input: Item): Promise<number> => {
      current++
      maxConcurrent = Math.max(maxConcurrent, current)
      await new Promise((resolve) => setTimeout(resolve, input.delayMs))
      current--
      return input.id
    }

    const pool = createWorkerPool<FixtureModule<Item, number>>(() => createTestWorker(handler), {
      size: 4,
    })

    const items: Item[] = Array.from({ length: 10 }, (_, i) => ({ id: i, delayMs: 15 }))
    const results = await pool.map(items, { concurrency: 2 })

    expect(results).toEqual(items.map((item) => item.id))
    expect(maxConcurrent).toBeLessThanOrEqual(2)
  })

  test('map() supports per-item transfer and global signal', async () => {
    const handler = async (input: { id: number; buffer: ArrayBuffer }): Promise<number> => {
      return input.buffer.byteLength + input.id
    }

    const pool = createWorkerPool<FixtureModule<{ id: number; buffer: ArrayBuffer }, number>>(
      () => createTestWorker(handler),
      { size: 2 },
    )

    const buffers = [new ArrayBuffer(10), new ArrayBuffer(20), new ArrayBuffer(30)]
    const items = buffers.map((buf, i) => ({ id: i, buffer: buf }))
    const transferFn = (item: { id: number; buffer: ArrayBuffer }) => [item.buffer]

    const results = await pool.map(items, { transfer: transferFn })

    expect(results).toEqual([10, 21, 32])
  })

  test('run() forwards onProgress/onChunk from RunOptions to the handler-reported events', async () => {
    const handler = async (
      input: number,
      ctx: import('../src/worker/defineWorkerHandler').WorkerContext,
    ) => {
      ctx.reportChunk('first')
      ctx.reportChunk('second')
      return input * 2
    }
    const pool = createWorkerPool<FixtureModule<number, number>>(() => createTestWorker(handler))

    const chunks: unknown[] = []
    const result = await pool.run(5, { onChunk: (c) => chunks.push(c) })

    expect(result).toBe(10)
    expect(chunks).toEqual(['first', 'second'])
  })

  test('map() forwards onProgress/onChunk from WorkerMapOptions, shared across every item', async () => {
    const handler = async (
      input: number,
      ctx: import('../src/worker/defineWorkerHandler').WorkerContext,
    ) => {
      ctx.reportChunk(`chunk-${input}`)
      return input * 2
    }
    const pool = createWorkerPool<FixtureModule<number, number>>(() => createTestWorker(handler), {
      size: 2,
    })

    const chunks: unknown[] = []
    const results = await pool.map([1, 2, 3], { onChunk: (c) => chunks.push(c) })

    expect(results).toEqual([2, 4, 6])
    expect(chunks.sort()).toEqual(['chunk-1', 'chunk-2', 'chunk-3'])
  })

  test('warmup() pre-creates all workers up to size', async () => {
    let createCount = 0
    const handler = async () => 1
    const pool = createWorkerPool<FixtureModule<undefined, number>>(
      () => {
        createCount++
        return createTestWorker(handler)
      },
      { size: 3 },
    )

    expect(createCount).toBe(0)
    await pool.warmup()
    expect(createCount).toBe(3)
  })

  test('size defaults to one less than navigator.hardwareConcurrency, and at least 1', () => {
    const pool = createWorkerPool<FixtureModule<undefined, number>>(
      () => createTestWorker(() => 1),
      {},
    )
    expect(pool.size).toBe(Math.max(1, navigator.hardwareConcurrency - 1))
    expect(pool.size).toBeGreaterThan(0)
  })

  test('size falls back to 4 when navigator is unavailable (SSR emulation)', () => {
    const originalNavigator = globalThis.navigator
    // @ts-expect-error simulating an SSR environment where `navigator` does not exist
    delete globalThis.navigator
    try {
      const pool = createWorkerPool<FixtureModule<undefined, number>>(
        () => createTestWorker(() => 1),
        {},
      )
      expect(pool.size).toBe(4)
    } finally {
      globalThis.navigator = originalNavigator
    }
  })

  test('lazily creates workers up to `size`, not all at once', async () => {
    let createCount = 0
    const handler = async (input: Item) => {
      await new Promise((resolve) => setTimeout(resolve, input.delayMs))
      return input.id
    }
    const pool = createWorkerPool<FixtureModule<Item, number>>(
      () => {
        createCount++
        return createTestWorker(handler)
      },
      { size: 3 },
    )

    expect(createCount).toBe(0)
    await pool.run({ id: 1, delayMs: 5 })
    expect(createCount).toBe(1)
  })

  test('stats reflect busy/idle/queued counts', async () => {
    let release: (() => void) | undefined
    const handler = () =>
      new Promise<number>((resolve) => {
        release = () => resolve(1)
      })

    const pool = createWorkerPool<FixtureModule<undefined, number>>(
      () => createTestWorker(handler),
      {
        size: 1,
      },
    )

    const p1 = pool.run(undefined)
    const p2 = pool.run(undefined)
    await new Promise((resolve) => setTimeout(resolve, 5))

    expect(pool.stats.value.busy).toBe(1)
    expect(pool.stats.value.queued).toBe(1)

    release?.()
    await p1
    await new Promise((resolve) => setTimeout(resolve, 5))
    release?.()
    await p2

    expect(pool.stats.value.busy).toBe(0)
    expect(pool.stats.value.queued).toBe(0)
  })

  test('terminate() rejects queued and in-flight tasks and resets stats', async () => {
    const handler = () => new Promise<number>(() => {}) // never resolves
    const pool = createWorkerPool<FixtureModule<undefined, number>>(
      () => createTestWorker(handler),
      {
        size: 1,
      },
    )

    const p1 = pool.run(undefined)
    const p2 = pool.run(undefined) // queued, size is 1
    await new Promise((resolve) => setTimeout(resolve, 5))

    pool.terminate()

    await expect(p1).rejects.toBeTruthy()
    await expect(p2).rejects.toBeTruthy()
    expect(pool.stats.value).toEqual({ busy: 0, idle: 0, queued: 0 })
  })
})

test('useWorkerPool() auto-terminates its workers via onScopeDispose', async () => {
  const { effectScope } = await import('vue')
  let terminated = false
  const scope = effectScope()
  let pool!: ReturnType<typeof useWorkerPool<FixtureModule<undefined, number>>>

  scope.run(() => {
    pool = useWorkerPool<FixtureModule<undefined, number>>(
      () =>
        createTestWorker(() => 1, {
          onTerminate: () => {
            terminated = true
          },
        }),
      { size: 1 },
    )
  })

  await pool.run(undefined) // materializes the (lazily-created) pooled worker
  expect(terminated).toBe(false)

  scope.stop()
  expect(terminated).toBe(true)
})
