import { act, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ClaudeVersionProvider, useClaudeVersion } from '../../src/renderer/composer/claudeVersion'

function Shown() {
  const { version, refresh } = useClaudeVersion()
  return (
    <button type="button" onClick={refresh}>
      {version ?? 'unknown'}
    </button>
  )
}

describe('ClaudeVersionProvider', () => {
  it('keeps the latest read asked for, even when an older one lands after it', async () => {
    const resolvers: ((v: string) => void)[] = []
    const read = () => new Promise<string | null>((r) => resolvers.push(r))
    render(
      <ClaudeVersionProvider read={read}>
        <Shown />
      </ClaudeVersionProvider>,
    )
    expect(screen.getByRole('button')).toHaveTextContent('unknown')
    act(() => screen.getByRole('button').click()) // a second read, after an update
    await act(async () => resolvers[1]!('2.1.321'))
    await act(async () => resolvers[0]!('2.1.319')) // the slow first read lands last
    expect(screen.getByRole('button')).toHaveTextContent('2.1.321')
  })

  it('a read that fails leaves the version unknown', async () => {
    render(
      <ClaudeVersionProvider read={() => Promise.reject(new Error('no claude'))}>
        <Shown />
      </ClaudeVersionProvider>,
    )
    await act(async () => {})
    expect(screen.getByRole('button')).toHaveTextContent('unknown')
  })
})
