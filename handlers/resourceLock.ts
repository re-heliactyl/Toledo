const resourceQueues = new Map<string, Promise<void>>();

/**
 * Runs `action` after every action already queued under `key` has settled.
 * Quota-affecting work (server creation, resize, boosts) must share
 * `user:<Toledo user id>`; when nesting, always take that key first.
 */
export function withResourceLock<T>(key: string, action: () => Promise<T>): Promise<T> {
  const previous = resourceQueues.get(key) ?? Promise.resolve();
  const result = previous.then(action);
  const settled = result.then(() => {}, () => {}).finally(() => {
    if (resourceQueues.get(key) === settled) resourceQueues.delete(key);
  });
  resourceQueues.set(key, settled);
  return result;
}
