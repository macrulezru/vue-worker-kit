import { getCurrentScope, onScopeDispose, reactive, readonly, shallowRef, watch } from 'vue'
import type { WorkerError } from '../errors'
import { useWorker, type UseWorkerOptions, type UseWorkerReturn } from '../useWorker'
import type { WorkerModuleInput, WorkerModuleOutput } from '../types'

export interface UseWorkerComputedOptions<In = unknown> {
  /** Milliseconds to wait after the source stops changing before firing the worker. Default `0`. */
  debounce?: number
  worker?: UseWorkerOptions
  immediate?: boolean
  /**
   * `cooperative` (default) only aborts `ctx.signal`. A synchronous handler keeps the CPU
   * until it yields. `restart` terminates that worker before the next run, so the stale
   * computation actually stops.
   */
  cancel?: 'cooperative' | 'restart'
  /** Zero-copy list for the value `source()` just produced. */
  transfer?: (input: In) => Transferable[]
}

export interface WorkerComputedResult<Out> {
  readonly value: Out | undefined
  readonly isRunning: boolean
  readonly error: WorkerError | null
  readonly refresh: () => void
}

/**
 * A `computed()` that recalculates inside a worker whenever its reactive source changes,
 * discarding stale/superseded results by generation number rather than by cancelling the
 * worker outright — see the module doc in the README for the race-condition mechanics.
 */
export function useWorkerComputed<TModule>(
  factory: () => Worker,
  source: () => WorkerModuleInput<TModule>,
  options: UseWorkerComputedOptions<WorkerModuleInput<TModule>> = {},
): WorkerComputedResult<WorkerModuleOutput<TModule>> {
  const debounceMs = options.debounce ?? 0
  const immediate = options.immediate ?? true
  const cancelMode = options.cancel ?? 'cooperative'
  const { run, isRunning, error, terminate } = useWorker<TModule>(
    factory,
    options.worker,
  ) as unknown as UseWorkerReturn<WorkerModuleInput<TModule>, WorkerModuleOutput<TModule>>

  const value = shallowRef<WorkerModuleOutput<TModule> | undefined>(undefined)

  let generation = 0
  let debounceTimer: ReturnType<typeof setTimeout> | undefined
  let previousController: AbortController | null = null

  function fire(input: WorkerModuleInput<TModule>): void {
    debounceTimer = undefined
    previousController?.abort() // cooperative — only sets ctx.signal, doesn't force-terminate
    // Kill the previous worker before posting the next run, so terminate() cannot
    // dispose the request we are about to send.
    if (cancelMode === 'restart') terminate()
    const controller = new AbortController()
    previousController = controller
    const myGeneration = ++generation

    run(input, {
      signal: controller.signal,
      transfer: options.transfer?.(input),
    }).then(
      (result) => {
        if (myGeneration !== generation) return // superseded by a newer run — drop silently
        value.value = result
      },
      () => {
        // Failure already surfaced via `error`; aborted/stale runs are expected, not logged.
      },
    )
  }

  function schedule(input: WorkerModuleInput<TModule>): void {
    if (debounceTimer !== undefined) clearTimeout(debounceTimer)
    if (debounceMs > 0) {
      debounceTimer = setTimeout(() => fire(input), debounceMs)
    } else {
      fire(input)
    }
  }

  const stopWatch = watch(source, schedule, { immediate })

  function refresh(): void {
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer)
      debounceTimer = undefined
    }
    fire(source())
  }

  if (getCurrentScope()) {
    onScopeDispose(() => {
      stopWatch()
      if (debounceTimer !== undefined) clearTimeout(debounceTimer)
      previousController?.abort()
    })
  }

  // readonly() — not just the type annotation — so `result.value = x` actually throws a dev-mode
  // warning and is a no-op, instead of silently succeeding against the plain reactive() wrapper
  // the type signature already claimed (but didn't enforce) was readonly.
  return readonly(reactive({ value, isRunning, error, refresh })) as WorkerComputedResult<
    WorkerModuleOutput<TModule>
  >
}
