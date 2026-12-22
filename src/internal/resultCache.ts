const UNDEFINED_RESULT = Symbol('vue-worker-kit.cached-undefined')

export interface CacheHit {
  hit: true
  value: unknown
}

export interface CacheMiss {
  hit: false
}

/**
 * LRU of structured-cloneable results. `undefined` is stored as a sentinel so it is not
 * confused with a miss. Callers always receive a clone, so mutating a hit cannot poison
 * the next read. Values that `structuredClone` rejects are not stored.
 */
export function createResultCache(maxSize: number): {
  get(key: string): CacheHit | CacheMiss
  set(key: string, value: unknown): void
} {
  const entries = new Map<string, unknown>()

  function prune(): void {
    if (entries.size <= maxSize) return
    const keys = Array.from(entries.keys())
    for (let index = 0; index < keys.length - maxSize; index++) entries.delete(keys[index])
  }

  return {
    get(key) {
      if (!entries.has(key)) return { hit: false }
      const stored = entries.get(key)
      entries.delete(key)
      entries.set(key, stored)
      if (stored === UNDEFINED_RESULT) return { hit: true, value: undefined }
      return { hit: true, value: structuredClone(stored) }
    },
    set(key, value) {
      let stored: unknown
      if (value === undefined) {
        stored = UNDEFINED_RESULT
      } else {
        try {
          stored = structuredClone(value)
        } catch {
          return
        }
      }
      entries.delete(key)
      entries.set(key, stored)
      prune()
    },
  }
}

/** Default cache key. Returns `undefined` when the input cannot be serialized (BigInt, cycles). */
export function defaultCacheKey(input: unknown, op: string | undefined): string | undefined {
  try {
    return op === undefined ? JSON.stringify(input) : JSON.stringify([op, input])
  } catch {
    return undefined
  }
}
