import { ref } from 'vue'
import { describe, expect, test } from 'vitest'
import { useWorkerComputed } from '../src/adapters/computed'
import { createWorkerPool } from '../src/adapters/pool'
import { useSharedWorker } from '../src/adapters/sharedWorker'
import { isTimeoutError } from '../src/errors'
import { useWorker } from '../src/useWorker'
import {
  createControllableTestWorker,
  createTestSharedWorker,
  createTestWorker,
  nextTick as tick,
  waitFor,
  type ControllableTestWorker,
  type FixtureModule,
} from './helpers'

type Num = FixtureModule<number, number>
type Box = FixtureModule<{ v: number }, { v: number }>
type Buf = FixtureModule<ArrayBuffer, number>
type VoidIn = FixtureModule<undefined, number>
type Big = FixtureModule<bigint, number>

describe('0.4.0 runtime', () => {
  test('retries with a transfer list fail before the buffer is detached', async () => {
    const { run } = useWorker<Buf>(
      () => createTestWorker((input: ArrayBuffer) => input.byteLength),
      {
        retries: 1,
      },
    )
    const bytes = new Uint8Array([1, 2, 3])
    await expect(run(bytes.buffer, { transfer: [bytes.buffer] })).rejects.toMatchObject({
      code: 'RETRIES_WITH_TRANSFER',
    })
    expect(bytes.byteLength).toBe(3)
  })

  test('the cache returns a clone, treats undefined as a hit, and accepts a custom key', async () => {
    let calls = 0
    const { run } = useWorker<Box>(
      () =>
        createTestWorker((input: { v: number }) => {
          calls++
          return { v: input.v }
        }),
      { cache: { cache: 'lru' } },
    )

    const first = await run({ v: 1 })
    first.v = 9
    const second = await run({ v: 1 })
    expect(second).toEqual({ v: 1 })
    expect(second).not.toBe(first)
    expect(calls).toBe(1)

    let undefCalls = 0
    const undef = useWorker<FixtureModule<number, undefined>>(
      () =>
        createTestWorker(() => {
          undefCalls++
          return undefined
        }),
      { cache: { cache: 'lru' } },
    )
    expect(await undef.run(1)).toBeUndefined()
    expect(await undef.run(1)).toBeUndefined()
    expect(undefCalls).toBe(1)

    let keyed = 0
    const custom = useWorker<Num>(
      () =>
        createTestWorker((input: number) => {
          keyed++
          return input
        }),
      { cache: { cache: 'lru', key: () => 'same' } },
    )
    expect(await custom.run(1)).toBe(1)
    expect(await custom.run(2)).toBe(1)
    expect(keyed).toBe(1)
  })

  test('a default cache key that cannot stringify still runs the handler', async () => {
    let calls = 0
    const { run } = useWorker<Big>(
      () =>
        createTestWorker((input: bigint) => {
          calls++
          return Number(input)
        }),
      { cache: { cache: 'lru' } },
    )
    expect(await run(1n)).toBe(1)
    expect(await run(1n)).toBe(1)
    expect(calls).toBe(2)
  })

  test('timeout rejects once, does not retry, and does not abort the caller signal', async () => {
    let calls = 0
    const { run } = useWorker<VoidIn>(
      () =>
        createTestWorker(async () => {
          calls++
          await new Promise((resolve) => setTimeout(resolve, 40))
          return 1
        }),
      { retries: 3 },
    )
    const caller = new AbortController()
    const error = await run(undefined, { timeout: 15, signal: caller.signal }).catch(
      (caught: unknown) => caught,
    )
    expect(isTimeoutError(error)).toBe(true)
    expect(error).toMatchObject({ code: 'TIMEOUT' })
    expect(calls).toBe(1)
    expect(caller.signal.aborted).toBe(false)
  })

  test('cancel() aborts a parallel run that has its own signal', async () => {
    const { run, cancel } = useWorker<Num>(
      () =>
        createTestWorker(async (input: number) => {
          await new Promise((resolve) => setTimeout(resolve, input))
          return input
        }),
      { concurrency: 'parallel' },
    )
    const caller = new AbortController()
    const pending = run(50, { signal: caller.signal })
    await tick()
    cancel()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(caller.signal.aborted).toBe(false)
  })

  test('hardCancelOnAbort does not terminate a worker that still has a live sibling', async () => {
    let terminateCount = 0
    const { run } = useWorker<Num>(
      () =>
        createTestWorker(
          async (input: number) => {
            await new Promise((resolve) => setTimeout(resolve, input))
            return input
          },
          { onTerminate: () => terminateCount++ },
        ),
      { hardCancelOnAbort: true, concurrency: 'parallel' },
    )
    const caller = new AbortController()
    const first = run(40, { signal: caller.signal })
    const second = run(15)
    await tick()
    caller.abort()
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    await expect(second).resolves.toBe(15)
    expect(terminateCount).toBe(0)
  })

  test('a retry drops chunks from the failed attempt', async () => {
    let attempt = 0
    const { run, chunks } = useWorker<VoidIn>(
      () =>
        createTestWorker(async (_input, ctx) => {
          attempt++
          ctx.reportChunk(attempt === 1 ? 'stale' : 'fresh')
          if (attempt === 1) throw new Error('again')
          return 1
        }),
      { retries: 1, streaming: true },
    )
    await expect(run(undefined)).resolves.toBe(1)
    expect(chunks?.value).toEqual(['fresh'])
  })

  test('streaming highWaterMark keeps the last N chunks', async () => {
    const { run, chunks } = useWorker<VoidIn>(
      () =>
        createTestWorker((_input, ctx) => {
          for (const chunk of ['a', 'b', 'c', 'd']) ctx.reportChunk(chunk)
          return 1
        }),
      { streaming: { highWaterMark: 2 } },
    )
    await run(undefined)
    expect(chunks?.value).toEqual(['c', 'd'])
  })

  test('reportChunk can transfer an ArrayBuffer', async () => {
    let detached = -1
    const { run, chunks } = useWorker<VoidIn>(
      () =>
        createTestWorker((_input, ctx) => {
          const buffer = new ArrayBuffer(8)
          ctx.reportChunk(buffer, [buffer])
          detached = buffer.byteLength
          return 1
        }),
      { streaming: true },
    )
    await run(undefined)
    expect(detached).toBe(0)
    expect(chunks?.value).toHaveLength(1)
    expect((chunks?.value[0] as ArrayBuffer).byteLength).toBe(8)
  })

  test('init runs before the handler, and ready warmup waits for it', async () => {
    const order: string[] = []
    const { run, warmup } = useWorker<VoidIn>(
      () =>
        createTestWorker(
          () => {
            order.push('run')
            return 1
          },
          {
            handlerOptions: {
              async init() {
                order.push('init')
                await new Promise((resolve) => setTimeout(resolve, 15))
              },
            },
          },
        ),
      { ready: true },
    )
    await warmup()
    expect(order).toEqual(['init'])
    await expect(run(undefined)).resolves.toBe(1)
    expect(order).toEqual(['init', 'run'])
  })

  test('a failed init rejects later runs', async () => {
    const { run } = useWorker<VoidIn>(
      () =>
        createTestWorker(() => 1, {
          handlerOptions: {
            init() {
              throw new Error('init-failed')
            },
          },
        }),
      { ready: true },
    )
    await expect(run(undefined)).rejects.toMatchObject({ message: 'init-failed' })
    await expect(run(undefined)).rejects.toMatchObject({ message: 'init-failed' })
  })

  test('messageerror rejects the pending run and terminates the worker', async () => {
    let terminated = 0
    const hanging = createTestWorker(() => new Promise<number>(() => {}), {
      onTerminate: () => terminated++,
    })
    const { run } = useWorker<VoidIn>(() => hanging)
    const pending = run(undefined)
    await tick()
    ;(hanging as unknown as { onmessageerror: () => void }).onmessageerror()
    await expect(pending).rejects.toThrow(/could not be deserialized/)
    expect(terminated).toBe(1)
  })

  test('a worker crash terminates that worker', async () => {
    const controllable = createControllableTestWorker(() => new Promise<number>(() => {}))
    const { run } = useWorker<VoidIn>(() => controllable.worker)
    const pending = run(undefined)
    await tick()
    controllable.crash('boom')
    await expect(pending).rejects.toMatchObject({ message: 'boom' })
    expect(controllable.terminated).toBe(true)
  })

  test('computed restart terminates the stale worker, and transfer detaches the buffer', async () => {
    const controllers: ControllableTestWorker[] = []
    const source = ref(200)
    const result = useWorkerComputed<Num>(
      () => {
        const controllable = createControllableTestWorker(async (input: number) => {
          await new Promise((resolve) => setTimeout(resolve, input))
          return input
        })
        controllers.push(controllable)
        return controllable.worker
      },
      () => source.value,
      { cancel: 'restart' },
    )
    await waitFor(() => result.isRunning)
    source.value = 5
    await waitFor(() => result.value === 5)
    expect(controllers[0]?.terminated).toBe(true)
    expect(controllers.length).toBeGreaterThanOrEqual(2)

    const buffer = new Uint8Array([1, 2, 3, 4]).buffer
    const bytes = ref(buffer)
    const moved = useWorkerComputed<Buf>(
      () => createTestWorker((input: ArrayBuffer) => input.byteLength),
      () => bytes.value,
      { transfer: (input) => [input] },
    )
    await waitFor(() => moved.value === 4)
    expect(buffer.byteLength).toBe(0)
  })

  test('a SharedWorker error rejects the pending run', async () => {
    let instance: SharedWorker | undefined
    const inner = createTestSharedWorker(() => new Promise<number>(() => {}))
    const { run } = useSharedWorker<VoidIn>(() => {
      instance = inner()
      return instance
    })
    const pending = run(undefined)
    await tick()
    instance?.onerror?.({ message: 'shared-boom' } as ErrorEvent)
    await expect(pending).rejects.toMatchObject({ message: 'shared-boom' })
  })
})

describe('0.4.0 pool', () => {
  test('map batches items into one message and keeps order', async () => {
    let runs = 0
    const pool = createWorkerPool<Num>(
      () => {
        const worker = createTestWorker((input: number) => input * 2)
        const post = worker.postMessage.bind(worker) as (
          message: { type?: string },
          transfer?: Transferable[],
        ) => void
        worker.postMessage = ((message: { type?: string }, transfer?: Transferable[]) => {
          if (message?.type === 'run') runs++
          post(message, transfer)
        }) as Worker['postMessage']
        return worker
      },
      { size: 1 },
    )
    await expect(pool.map([1, 2, 3, 4], { batchSize: 2 })).resolves.toEqual([2, 4, 6, 8])
    expect(runs).toBe(2)
  })

  test('onItemProgress reports each batched index', async () => {
    const seen: Array<[number, number]> = []
    const pool = createWorkerPool<Num>(() => createTestWorker((input: number) => input), {
      size: 1,
    })
    await pool.map([10, 20, 30, 40], {
      batchSize: 2,
      concurrency: 1,
      onItemProgress: (index, value) => seen.push([index, value]),
    })
    expect(seen).toEqual([
      [0, 0.5],
      [1, 1],
      [2, 0.5],
      [3, 1],
    ])
  })

  test('abortRestOnError rejects with the original item error', async () => {
    const pool = createWorkerPool<Num>(
      () =>
        createTestWorker(async (input: number) => {
          if (input === 1) throw new Error('bad-item')
          await new Promise((resolve) => setTimeout(resolve, 40))
          return input
        }),
      { size: 2 },
    )
    await expect(
      pool.map([1, 2, 3], { abortRestOnError: true, concurrency: 2 }),
    ).rejects.toMatchObject({
      message: 'bad-item',
    })
  })

  test('pool runs retry, cache, and time out', async () => {
    let calls = 0
    const pool = createWorkerPool<Num>(
      () =>
        createTestWorker((input: number) => {
          calls++
          if (calls === 1) throw new Error('once')
          return input
        }),
      { size: 1, retries: 1 },
    )
    await expect(pool.run(7)).resolves.toBe(7)
    expect(calls).toBe(2)

    let cached = 0
    const memo = createWorkerPool<Box>(
      () =>
        createTestWorker((input: { v: number }) => {
          cached++
          return { v: input.v }
        }),
      { size: 1, cache: { cache: 'lru' } },
    )
    const hit = await memo.run({ v: 4 })
    hit.v = 0
    expect(await memo.run({ v: 4 })).toEqual({ v: 4 })
    expect(cached).toBe(1)

    const slow = createWorkerPool<VoidIn>(
      () =>
        createTestWorker(async () => {
          await new Promise((resolve) => setTimeout(resolve, 40))
          return 1
        }),
      { size: 1, retries: 2 },
    )
    await expect(slow.run(undefined, { timeout: 15 })).rejects.toMatchObject({
      name: 'TimeoutError',
      code: 'TIMEOUT',
    })

    const bytes = new Uint8Array([9])
    const transferring = createWorkerPool<Buf>(
      () => createTestWorker((input: ArrayBuffer) => input.byteLength),
      { size: 1, retries: 1 },
    )
    await expect(
      transferring.run(bytes.buffer, { transfer: [bytes.buffer] }),
    ).rejects.toMatchObject({ code: 'RETRIES_WITH_TRANSFER' })
    expect(bytes.byteLength).toBe(1)
  })

  test('warmup with ready waits for init and does not run the handler', async () => {
    let inits = 0
    let runs = 0
    const pool = createWorkerPool<VoidIn>(
      () =>
        createTestWorker(
          () => {
            runs++
            return 1
          },
          {
            handlerOptions: {
              init() {
                inits++
              },
            },
          },
        ),
      { size: 2, ready: true },
    )
    await pool.warmup()
    expect(inits).toBe(2)
    expect(runs).toBe(0)
    await expect(pool.run(undefined)).resolves.toBe(1)
    expect(runs).toBe(1)
  })
})
