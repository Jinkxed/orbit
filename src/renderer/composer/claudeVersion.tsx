import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'

interface ClaudeVersionState {
  /** The installed Claude Code version; null until read, or when it does not read. */
  version: string | null
  /** Reads it again (the model picker as it opens, the Fast toggle as it is reached for: an update shows without a restart). */
  refresh(): void
}

/** Outside the app shell no version is known: Fast is then offered, and a run that asks hears from the CLI. */
const ClaudeVersion = createContext<ClaudeVersionState>({ version: null, refresh: () => {} })

/**
 * Holds the installed Claude Code version for the whole window, read once on mount and again on refresh(). Reads can
 * land out of order (a cold `claude --version` beside a warm one): only the latest one asked for is kept.
 */
export function ClaudeVersionProvider({ read, children }: { read: () => Promise<string | null>; children: ReactNode }) {
  const [version, setVersion] = useState<string | null>(null)
  const latest = useRef(0)
  const refresh = useCallback(() => {
    const ask = ++latest.current
    read()
      .catch(() => null)
      .then((v) => {
        if (ask === latest.current) setVersion(v)
      })
  }, [read])
  useEffect(() => {
    refresh()
    // A read that lands after unmount is dropped.
    return () => {
      latest.current++
    }
  }, [refresh])
  const value = useMemo(() => ({ version, refresh }), [version, refresh])
  return <ClaudeVersion.Provider value={value}>{children}</ClaudeVersion.Provider>
}

export const useClaudeVersion = (): ClaudeVersionState => useContext(ClaudeVersion)
