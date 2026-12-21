import { toAbortError } from '../errors'
import { WorkerHandlerError } from './handlerError'
import {
  createProgressThrottle,
  serializeError,
  type MainToWorkerMessage,
  type MessagePortLike,
  type PortCountMessage,
  type SharedWorkerScopeLike,
  type WorkerScopeLike,
} from '../protocol'

export interface WorkerContext {
  readonly signal: AbortSignal
  reportProgress(value: number): void
  /**
   * Marks one or more `Transferable`s (e.g. an `ArrayBuffer`) to be sent back with the result
   * via zero-copy transfer instead of structured-clone copying — the mirror of `RunOptions.transfer`
   * on the way in. Safe to call more than once; every transferable passed across all calls is
   * included. The objects don't need to be part of the returned value itself.
   */
  transfer(...transferables: Transferable[]): void
  /**
   * Sends a chunk for streaming mode. Pass `transfer` to move ArrayBuffers instead of cloning
   * them; those objects must not be used again on the worker side afterwards.
   */
  reportChunk(chunk: unknown, transfer?: Transferable[]): void
  throwIfAborted(): void
  yield(): Promise<void>
}

/** Context handed to `init`. There is no request yet, so progress and chunks are not available. */
export interface WorkerInitContext {
  readonly signal: AbortSignal
  throwIfAborted(): void
  yield(): Promise<void>
}

export interface WorkerHandlerOptions {
  /** Runs once when the worker starts, before any `run` message is handled. */
  init?: (ctx: WorkerInitContext) => unknown
}

/**
 * Phantom-typed marker returned by `defineWorkerHandler()`. `__input`/`__output` never exist
 * at runtime — they only give `useWorker<typeof import('./x.worker')>()` something to read
 * `In`/`Out` off of via a conditional type, without a manual generic on either side.
 */
export interface WorkerHandlerModule<In = unknown, Out = unknown> {
  readonly __input?: In
  readonly __output?: Out
}

export type WorkerHandlerFn<In, Out> = (input: In, ctx: WorkerContext) => Out | Promise<Out>

export type WorkerOperationMap = {
  readonly [name: string]: (input: never, ctx: WorkerContext) => unknown
}

export interface WorkerOperationsModule<Ops extends WorkerOperationMap = WorkerOperationMap> {
  readonly __operations?: Ops
}

export { WorkerHandlerError, type WorkerHandlerErrorOptions } from './handlerError'

type Dispatcher = (op: string | undefined, input: unknown, ctx: WorkerContext) => unknown

function createDispatcher(
  handler: WorkerHandlerFn<unknown, unknown> | WorkerOperationMap,
): Dispatcher {
  if (typeof handler === 'function') {
    return (op, input, ctx) => {
      if (op !== undefined) {
        throw new WorkerHandlerError(
          `Unknown operation "${op}": this worker defines a single handler.`,
          {
            code: 'UNKNOWN_OPERATION',
            details: { operation: op, available: [] },
          },
        )
      }
      return handler(input, ctx)
    }
  }
  return (op, input, ctx) => {
    const operation =
      op !== undefined && Object.prototype.hasOwnProperty.call(handler, op)
        ? handler[op]
        : undefined
    if (typeof operation !== 'function') {
      throw new WorkerHandlerError(
        op === undefined
          ? 'This worker defines named operations: call one by name.'
          : `Unknown operation "${op}".`,
        {
          code: 'UNKNOWN_OPERATION',
          details: { operation: op ?? null, available: Object.keys(handler) },
        },
      )
    }
    return (operation as (input: unknown, ctx: WorkerContext) => unknown)(input, ctx)
  }
}

function yieldToEventLoop(): Promise<void> {
  if (typeof MessageChannel !== 'undefined') {
    return new Promise((resolve) => {
      const channel = new MessageChannel()
      channel.port1.onmessage = () => {
        channel.port1.close()
        channel.port2.close()
        resolve()
      }
      channel.port2.postMessage(null)
    })
  }
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function isDedicatedWorkerScope(): boolean {
  return (
    typeof DedicatedWorkerGlobalScope !== 'undefined' &&
    typeof self !== 'undefined' &&
    self instanceof DedicatedWorkerGlobalScope
  )
}

function isSharedWorkerScope(): boolean {
  return (
    typeof SharedWorkerGlobalScope !== 'undefined' &&
    typeof self !== 'undefined' &&
    self instanceof SharedWorkerGlobalScope
  )
}

export interface WorkerProtocolHandle {
  /** Aborts every currently in-flight `run` request's `ctx.signal` on this scope/port. */
  abortAll(reason?: unknown): void
}

/**
 * Wires the `run`/`cancel` protocol onto a worker-global-like scope. Split out from
 * `defineWorkerHandler` so tests can drive it against a fake scope directly, instead of
 * needing a real `WorkerGlobalScope` (which only exists inside an actual worker thread).
 */
export function attachWorkerProtocol<In, Out>(
  handler: WorkerHandlerFn<In, Out> | WorkerOperationMap,
  scope: WorkerScopeLike = self as unknown as WorkerScopeLike,
  options: WorkerHandlerOptions = {},
): WorkerProtocolHandle {
  const controllers = new Map<number, AbortController>()
  const initController = new AbortController()
  const dispatch = createDispatcher(
    handler as WorkerHandlerFn<unknown, unknown> | WorkerOperationMap,
  )
  let initFailed: ReturnType<typeof serializeError> | undefined

  const initGate = Promise.resolve().then(async () => {
    if (!options.init) return
    const ctx: WorkerInitContext = {
      signal: initController.signal,
      throwIfAborted() {
        if (initController.signal.aborted) throw toAbortError(initController.signal.reason)
      },
      async yield() {
        await yieldToEventLoop()
        if (initController.signal.aborted) throw toAbortError(initController.signal.reason)
      },
    }
    await options.init(ctx)
  })

  if (options.init) {
    initGate.then(
      () => {
        scope.postMessage({ type: 'ready' })
      },
      (err) => {
        initFailed = serializeError(err)
        scope.postMessage({ type: 'ready', error: initFailed })
      },
    )
  }

  function handleMessage(event: MessageEvent<MainToWorkerMessage>): void {
    const msg = event.data

    if (msg.type === 'cancel') {
      controllers.get(msg.id)?.abort(msg.reason)
      return
    }

    // Anything other than 'run' (e.g. a shared-worker 'disconnect', or a future message type
    // this build doesn't know about yet) must be ignored here, not misread as a run request —
    // it would otherwise invoke the handler with `input: undefined` under a bogus `id`.
    if (msg.type !== 'run') return

    if (initFailed) {
      scope.postMessage({ type: 'error', id: msg.id, error: initFailed })
      return
    }

    const controller = new AbortController()
    controllers.set(msg.id, controller)
    const outgoingTransfer: Transferable[] = []

    const ctx: WorkerContext = {
      signal: controller.signal,
      reportProgress: createProgressThrottle((value) => {
        scope.postMessage({ type: 'progress', id: msg.id, value })
      }),
      transfer(...transferables) {
        outgoingTransfer.push(...transferables)
      },
      reportChunk(chunk, transfer) {
        scope.postMessage({ type: 'chunk', id: msg.id, chunk }, transfer?.length ? transfer : [])
      },
      throwIfAborted() {
        if (controller.signal.aborted) throw toAbortError(controller.signal.reason)
      },
      async yield() {
        await yieldToEventLoop()
        ctx.throwIfAborted()
      },
    }

    Promise.resolve()
      .then(async () => {
        if (!msg.batch) return dispatch(msg.op, msg.input, ctx)
        if (!Array.isArray(msg.input)) {
          throw new WorkerHandlerError('A batched run expects an array input.', {
            code: 'BAD_BATCH',
          })
        }
        const outputs: unknown[] = []
        for (let index = 0; index < msg.input.length; index++) {
          ctx.throwIfAborted()
          outputs.push(await dispatch(msg.op, msg.input[index], ctx))
          scope.postMessage({
            type: 'progress',
            id: msg.id,
            value: (index + 1) / msg.input.length,
            item: index,
          })
        }
        return outputs
      })
      .then((output) => {
        controllers.delete(msg.id)
        // Unthrottled, unlike ctx.reportProgress — a handler that only reports progress at
        // periodic checkpoints (e.g. every 5%) would otherwise leave the main thread's
        // `progress` stuck below 1 forever, since the checkpoint closest to the end can land
        // inside the throttle window of the previous one and simply get dropped.
        scope.postMessage({ type: 'progress', id: msg.id, value: 1 })
        scope.postMessage({ type: 'result', id: msg.id, output }, outgoingTransfer)
      })
      .catch((err) => {
        controllers.delete(msg.id)
        scope.postMessage({ type: 'error', id: msg.id, error: serializeError(err) })
      })
  }

  scope.onmessage = (event: MessageEvent<MainToWorkerMessage>) => {
    void initGate.then(
      () => handleMessage(event),
      () => handleMessage(event),
    )
  }

  return {
    abortAll(reason) {
      initController.abort(reason)
      for (const controller of controllers.values()) controller.abort(reason)
    },
  }
}

/**
 * Wires the same `run`/`cancel` protocol onto a `SharedWorkerGlobalScope`. A shared worker
 * never receives messages on `self.onmessage` — the platform only fires `self.onconnect` once
 * per connecting tab, handing over a dedicated `MessagePort` for that tab. Each port gets its
 * own `attachWorkerProtocol()` instance (its own `controllers` map, its own request-id space)
 * so cancelling a task from one tab can never touch another tab's in-flight request.
 *
 * `portCount` is broadcast to every connected port on connect and on a cooperative `disconnect`
 * message (see `DisconnectMessage` in protocol.ts) — there is no platform-level notification
 * when a tab's port goes away without sending one (e.g. a crashed/force-closed tab), so a count
 * that only ever grew would be a lie; the count is simply not decremented for those. A cooperative
 * `disconnect` also aborts that port's own in-flight `run` requests (via `WorkerProtocolHandle`),
 * so the handler stops as soon as it next checks `ctx.signal` instead of running to completion
 * for a client that already rejected the promise and closed its port.
 */
export function attachSharedWorkerProtocol<In, Out>(
  handler: WorkerHandlerFn<In, Out> | WorkerOperationMap,
  scope: SharedWorkerScopeLike = self as unknown as SharedWorkerScopeLike,
  options: WorkerHandlerOptions = {},
): void {
  const ports = new Set<MessagePortLike>()

  function broadcastPortCount(): void {
    const message: PortCountMessage = { type: 'portCount', count: ports.size }
    for (const port of ports) port.postMessage(message)
  }

  scope.onconnect = (event) => {
    const port = event.ports[0]
    ports.add(port)
    broadcastPortCount()

    const portScope: WorkerScopeLike = {
      postMessage: (message, transfer) => port.postMessage(message, transfer),
      onmessage: null,
    }
    const protocol = attachWorkerProtocol(handler, portScope, options)

    port.onmessage = (messageEvent: MessageEvent<MainToWorkerMessage>) => {
      if (messageEvent.data.type === 'disconnect') {
        // Abort whatever this tab still had in flight *before* dropping the port — otherwise
        // the handler keeps running for a client that will never see the result, and (for a
        // handler that checks ctx.signal cooperatively) never stops on its own.
        protocol.abortAll(new Error('SharedWorker port disconnected'))
        ports.delete(port)
        port.close()
        broadcastPortCount()
        return
      }
      portScope.onmessage?.(messageEvent)
    }
    port.start()
  }
}

/**
 * Declares the worker-side handler for a `.worker.ts` file. Only actually starts a message
 * loop when evaluated inside a real dedicated- or shared-worker global scope — importing the
 * file anywhere else (e.g. accidentally from the main bundle) is inert. The same handler works
 * for both `new Worker(...)` (via `useWorker`/`createWorkerPool`) and `new SharedWorker(...)`
 * (via `useSharedWorker`) without the file itself needing to know which one it's running under.
 */
export function defineWorkerHandler<In, Out>(
  handler: WorkerHandlerFn<In, Out>,
  options?: WorkerHandlerOptions,
): WorkerHandlerModule<In, Out> {
  if (isSharedWorkerScope()) {
    attachSharedWorkerProtocol(handler, undefined, options)
  } else if (isDedicatedWorkerScope()) {
    attachWorkerProtocol(handler, undefined, options)
  }
  return {} as WorkerHandlerModule<In, Out>
}

export function defineWorkerOperations<const Ops extends WorkerOperationMap>(
  operations: Ops,
  options?: WorkerHandlerOptions,
): WorkerOperationsModule<Ops> {
  if (isSharedWorkerScope()) {
    attachSharedWorkerProtocol(operations, undefined, options)
  } else if (isDedicatedWorkerScope()) {
    attachWorkerProtocol(operations, undefined, options)
  }
  return {} as WorkerOperationsModule<Ops>
}
