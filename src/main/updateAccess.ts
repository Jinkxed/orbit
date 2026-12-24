export interface UpdateAccess<T> {
  ready: Promise<T | undefined>
  current(): T | undefined
}

/** Creates the update readiness promise before clients register. Snapshot reads never wait on startup. */
export function createUpdateAccess<T>(
  startup: Promise<unknown>,
  load: (() => Promise<T | undefined>) | undefined,
  onError: (error: unknown) => void,
): UpdateAccess<T> {
  let current: T | undefined
  const ready = load
    ? startup.then(async () => {
      try {
        current = await load()
      } catch (error) {
        onError(error)
      }
      return current
    }, () => undefined)
    : Promise.resolve(undefined)
  return { ready, current: () => current }
}
