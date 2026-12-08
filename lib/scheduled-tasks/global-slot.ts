/**
 * One typed slot on globalThis.
 *
 * The scheduler, its event hub and the run index are all held on globalThis
 * because they are started from `instrumentation-node.ts` and read from route
 * handlers in separate module graphs; a module-level variable would be one per
 * module graph (and would not survive Next.js hot reload). Centralising the
 * cast here keeps it in one place instead of three.
 */
export function globalSlot<T>(_key: symbol): Record<symbol, T | undefined> {
  return globalThis as unknown as Record<symbol, T | undefined>;
}
