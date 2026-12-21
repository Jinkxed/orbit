import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { PendingCard } from '../../src/renderer/thread/PendingCard'
import type { PendingRequest } from '../../src/shared/types'

const okAnswer = () => Promise.resolve({ ok: true } as const)

const base = { id: 'p1', runId: 'r1', state: 'open' } as const

const codexCommand: PendingRequest = {
  ...base,
  providerRequestId: '3',
  kind: 'approval',
  prompt: {
    method: 'item/commandExecution/requestApproval',
    params: { command: 'rm -rf build && npm run bundle', cwd: '/Users/me/proj', reason: 'Needs to clear the build folder' },
  },
}

const claudeBash: PendingRequest = {
  ...base,
  providerRequestId: 'c1',
  kind: 'approval',
  prompt: {
    tool_name: 'Bash',
    input: { command: 'npm test' },
    sessionScope: 'Bash(npm test)',
  },
}

describe('PendingCard approval', () => {
  it('approval card shows the exact command or file path from prompt', () => {
    const { unmount } = render(<PendingCard folder={null} pending={codexCommand} onAnswer={okAnswer} />)
    expect(screen.getByText('rm -rf build && npm run bundle')).toBeInTheDocument()
    expect(screen.getByText('/Users/me/proj')).toBeInTheDocument()
    unmount()

    render(
      <PendingCard
        folder={null}
        pending={{ ...claudeBash, prompt: { tool_name: 'Write', input: { file_path: '/Users/me/proj/notes.md', content: 'x' } } }}
        onAnswer={okAnswer}
      />,
    )
    expect(screen.getByText('/Users/me/proj/notes.md')).toBeInTheDocument()
    expect(screen.getByText(/Write/)).toBeInTheDocument()
  })

  it('codex file change shows the paths the adapter attached', () => {
    render(
      <PendingCard
        folder={null}
        pending={{
          ...base,
          providerRequestId: '4',
          kind: 'approval',
          prompt: { method: 'item/fileChange/requestApproval', params: { reason: 'edit' }, paths: ['/a/one.ts', '/a/two.ts'] },
        }}
        onAnswer={okAnswer}
      />,
    )
    expect(screen.getByText('/a/one.ts')).toBeInTheDocument()
    expect(screen.getByText('/a/two.ts')).toBeInTheDocument()
  })

  it('shows shared scope once and locks every choice after a persistent grant', async () => {
    const answer = vi.fn().mockResolvedValue({ ok: true })
    const scope = 'Computer Use access to Editor, including other actions'
    const prompt = { connector: { connector: 'Computer Use', tool: 'get_app_state', sessionScope: scope }, always: { scope, generation: 'live' } }
    render(<PendingCard folder={null} pending={{ ...claudeBash, prompt }} onAnswer={answer} />)
    expect(screen.getByRole('button', { name: 'Allow for session' })).toHaveAccessibleDescription(/Computer Use access to Editor/)
    expect(screen.getAllByText(/Computer Use access to Editor/)).toHaveLength(1)
    const always = screen.getByRole('button', { name: 'Always allow' })
    expect(always).toHaveAccessibleDescription(/Computer Use access to Editor/)
    fireEvent.click(always)
    expect(answer).toHaveBeenCalledWith({ kind: 'approval', decision: 'acceptAlways', generation: 'live' })
    expect(await screen.findByText('Sent')).toBeInTheDocument()
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled()
  })

  it('Allow, Deny and the session scope map to the right decisions', () => {
    const onAnswer = vi.fn().mockResolvedValue({ ok: true })
    const { unmount } = render(<PendingCard folder={null} pending={claudeBash} onAnswer={onAnswer} />)
    expect(screen.getByText('For this session: Bash(npm test)')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Allow for session' }))
    expect(onAnswer).toHaveBeenCalledWith({ kind: 'approval', decision: 'acceptForSession' })
    unmount()

    const onDeny = vi.fn().mockResolvedValue({ ok: true })
    render(<PendingCard folder={null} pending={claudeBash} onAnswer={onDeny} />)
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
    expect(onDeny).toHaveBeenCalledWith({ kind: 'approval', decision: 'decline' })
  })

  it('codex command approvals name the command as the session scope', () => {
    render(<PendingCard folder={null} pending={codexCommand} onAnswer={okAnswer} />)
    expect(screen.getByText('For this session: rm -rf build && npm run bundle')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Allow for session' })).toBeInTheDocument()
  })

  it('hides the session button when Claude has no safe scope for the tool', () => {
    render(
      <PendingCard
        folder={null}
        pending={{ ...claudeBash, prompt: { tool_name: 'Task', input: {}, sessionScope: null } }}
        onAnswer={okAnswer}
      />,
    )
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /session/i })).toBeNull()
  })

  it('answer button disabled after first click', () => {
    const onAnswer = vi.fn().mockResolvedValue({ ok: true })
    render(<PendingCard folder={null} pending={claudeBash} onAnswer={onAnswer} />)
    const allow = screen.getByRole('button', { name: 'Allow once' })
    fireEvent.click(allow)
    fireEvent.click(allow)
    expect(onAnswer).toHaveBeenCalledTimes(1)
    for (const b of screen.getAllByRole('button')) expect(b).toBeDisabled()
  })

  it('is read only once the request is no longer open', () => {
    const onAnswer = vi.fn().mockResolvedValue({ ok: true })
    render(<PendingCard folder={null} pending={{ ...claudeBash, state: 'answered' }} onAnswer={onAnswer} />)
    for (const b of screen.getAllByRole('button')) expect(b).toBeDisabled()
  })

  it('contains no em dashes', () => {
    const { container } = render(<PendingCard folder={null} pending={claudeBash} onAnswer={okAnswer} />)
    expect(container.textContent).not.toContain(String.fromCharCode(0x2014))
  })
})

describe('PendingCard ChatGPT dot confirmation', () => {
  const confirmation = (acceptContent?: Record<string, unknown>): PendingRequest => ({
    ...base,
    providerRequestId: 'm4',
    kind: 'approval',
    prompt: {
      dot: {
        title: 'Send an email',
        message: 'Book the Harbor Room for Thursday.',
        details: [{ label: 'To', value: 'events@harbor.example' }],
        ...(acceptContent ? { acceptContent } : {}),
      },
    },
  })

  it('shows the title, message and rows, and answers Approve or Decline only, never for the session', () => {
    render(<PendingCard folder={null} pending={confirmation({ approved: true })} onAnswer={okAnswer} />)
    expect(screen.getByText('Send an email')).toBeInTheDocument()
    expect(screen.getByText('Book the Harbor Room for Thursday.')).toBeInTheDocument()
    expect(screen.getByText('To')).toBeInTheDocument()
    expect(screen.getByText('events@harbor.example')).toBeInTheDocument()
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Approve', 'Decline'])
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: /Allow|Deny|session/i })).toBeNull()
    expect(screen.queryByText('Answer this one in ChatGPT')).toBeNull()
  })

  it('Approve sends accept and Decline sends decline', async () => {
    const onApprove = vi.fn().mockResolvedValue({ ok: true })
    const { unmount } = render(<PendingCard folder={null} pending={confirmation({ approved: true })} onAnswer={onApprove} />)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(onApprove).toHaveBeenCalledWith({ kind: 'approval', decision: 'accept' })
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Sent'))
    unmount()

    const onDecline = vi.fn().mockResolvedValue({ ok: true })
    render(<PendingCard folder={null} pending={confirmation({ approved: true })} onAnswer={onDecline} />)
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }))
    expect(onDecline).toHaveBeenCalledWith({ kind: 'approval', decision: 'decline' })
  })

  it('without acceptContent, Approve is off and the card says to answer it in ChatGPT; Decline still answers', () => {
    const onAnswer = vi.fn().mockResolvedValue({ ok: true })
    render(<PendingCard folder={null} pending={confirmation()} onAnswer={onAnswer} />)
    expect(screen.getByText('Answer this one in ChatGPT')).toBeInTheDocument()
    const approve = screen.getByRole('button', { name: 'Approve' })
    expect(approve).toBeDisabled()
    fireEvent.click(approve)
    expect(onAnswer).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }))
    expect(onAnswer).toHaveBeenCalledWith({ kind: 'approval', decision: 'decline' })
  })

  it('the request that replaced one Chad answered says it changed, and is answered like any other', () => {
    const changed = confirmation({ approved: true })
    const prompt = changed.prompt as { dot: Record<string, unknown> }
    const onAnswer = vi.fn().mockResolvedValue({ ok: true })
    const next = { dot: { ...prompt.dot, fingerprint: 'fp-2', changed: true } }
    render(<PendingCard folder={null} pending={{ ...changed, prompt: next }} onAnswer={onAnswer} />)
    expect(screen.getByText('This confirmation changed; look at it again')).toBeInTheDocument()
    expect(screen.queryByText('fp-2')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(onAnswer).toHaveBeenCalledWith({ kind: 'approval', decision: 'accept' })
  })

  it('a click on a card whose confirmation changed since says Expired and locks: the change is another card', async () => {
    const onAnswer = vi.fn().mockResolvedValue({ ok: false, reason: 'expired' })
    render(<PendingCard folder={null} pending={confirmation({ approved: true })} onAnswer={onAnswer} />)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Expired'))
    expect(screen.getByRole('button', { name: 'Decline' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }))
    expect(onAnswer).toHaveBeenCalledTimes(1)
  })

  it("other providers' cards keep Allow, Deny and Allow for session", () => {
    render(<PendingCard folder={null} pending={claudeBash} onAnswer={okAnswer} />)
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Allow once', 'Allow for session', 'Deny'])
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull()
  })
})

describe('PendingCard question', () => {
  const claudeQuestion: PendingRequest = {
    ...base,
    providerRequestId: 'q1',
    kind: 'question',
    prompt: {
      tool_name: 'AskUserQuestion',
      input: {
        questions: [
          {
            question: 'Which color?',
            header: 'Color',
            multiSelect: false,
            options: [
              { label: 'Blue', description: 'Calm' },
              { label: 'Green', description: 'Fresh' },
            ],
          },
        ],
      },
    },
  }

  it('question card renders each option and submits the chosen one', () => {
    const onAnswer = vi.fn().mockResolvedValue({ ok: true })
    render(<PendingCard folder={null} pending={claudeQuestion} onAnswer={onAnswer} />)
    expect(screen.getByText('Which color?')).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Blue' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Green' })).toBeInTheDocument()
    const submit = screen.getByRole('button', { name: 'Send answer' })
    expect(submit).toBeDisabled()
    fireEvent.click(screen.getByRole('radio', { name: 'Green' }))
    fireEvent.click(submit)
    expect(onAnswer).toHaveBeenCalledWith({ kind: 'question', answers: { 'Which color?': 'Green' } })
    expect(screen.getByRole('button', { name: 'Send answer' })).toBeDisabled()
  })

  it('codex questions key answers by question id', () => {
    const onAnswer = vi.fn().mockResolvedValue({ ok: true })
    render(
      <PendingCard
        folder={null}
        pending={{
          ...base,
          providerRequestId: '9',
          kind: 'question',
          prompt: {
            method: 'item/tool/requestUserInput',
            params: {
              questions: [
                { id: 'color', header: 'Color', question: 'Pick one', isOther: false, isSecret: false, options: [{ label: 'Red', description: '' }, { label: 'Green', description: '' }] },
              ],
            },
          },
        }}
        onAnswer={onAnswer}
      />,
    )
    fireEvent.click(screen.getByRole('radio', { name: 'Green' }))
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(onAnswer).toHaveBeenCalledWith({ kind: 'question', answers: { color: 'Green' } })
  })

  it('multi select joins the chosen labels', () => {
    const onAnswer = vi.fn().mockResolvedValue({ ok: true })
    const prompt = claudeQuestion.prompt as { input: { questions: Record<string, unknown>[] } }
    render(
      <PendingCard
        folder={null}
        pending={{ ...claudeQuestion, prompt: { ...prompt, input: { questions: [{ ...prompt.input.questions[0], multiSelect: true }] } } }}
        onAnswer={onAnswer}
      />,
    )
    fireEvent.click(screen.getByRole('checkbox', { name: 'Blue' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Green' }))
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(onAnswer).toHaveBeenCalledWith({ kind: 'question', answers: { 'Which color?': 'Blue, Green' } })
  })
})

describe('PendingCard grant scope', () => {
  const card = (prompt: unknown) =>
    render(<PendingCard folder={null} pending={{ ...base, providerRequestId: 'x', kind: 'approval', prompt } as PendingRequest} onAnswer={okAnswer} />)

  it('permissions approval lists the network and file system grants', () => {
    card({
      method: 'item/permissions/requestApproval',
      params: { cwd: '/w', reason: 'needs more', permissions: { network: { enabled: true }, fileSystem: { read: ['/r/one'], write: ['/w/two'] } } },
    })
    expect(screen.getByRole('button', { name: 'Allow for this turn' })).toBeEnabled()
    // Words describing a grant are text; the paths they cover are code, exactly as given.
    expect(screen.getByText('Network access').closest('pre')).toBeNull()
    expect(screen.getByText('Read').closest('pre')).toBeNull()
    expect(screen.getByText('/r/one').tagName).toBe('PRE')
    expect(screen.getByText('Write').closest('pre')).toBeNull()
    expect(screen.getByText('/w/two').tagName).toBe('PRE')
  })

  it('a command and file paths are set as code blocks', () => {
    const { unmount } = render(<PendingCard folder={null} pending={codexCommand} onAnswer={okAnswer} />)
    expect(screen.getByText('rm -rf build && npm run bundle').tagName).toBe('PRE')
    unmount()
    card({ method: 'item/fileChange/requestApproval', params: {}, paths: ['/Users/me/a.ts', '/Users/me/a.ts'] })
    // The same path twice still shows twice.
    expect(screen.getAllByText('/Users/me/a.ts').map((el) => el.tagName)).toEqual(['PRE', 'PRE'])
  })

  it('file change with grantRoot shows the root next to the paths and as the session scope', () => {
    card({ method: 'item/fileChange/requestApproval', params: { grantRoot: '/Users/me' }, paths: ['/Users/me/a.ts'] })
    expect(screen.getByText('/Users/me/a.ts').tagName).toBe('PRE')
    expect(screen.getByText('Writes under').closest('pre')).toBeNull()
    expect(screen.getByText('/Users/me').tagName).toBe('PRE')
    expect(screen.getByText('For this session: Writes under /Users/me')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Allow for session' })).toBeInTheDocument()
  })

  it('file change without grantRoot uses the plain session label', () => {
    card({ method: 'item/fileChange/requestApproval', params: {}, paths: ['/a'] })
    expect(screen.getByText('For this session: These file changes')).toBeInTheDocument()
  })
})

describe('PendingCard answer outcomes', () => {
  it('stays locked while the answer is in flight', async () => {
    let resolve!: (r: { ok: true }) => void
    const onAnswer = vi.fn(() => new Promise<{ ok: true }>((r) => (resolve = r)))
    render(<PendingCard folder={null} pending={claudeBash} onAnswer={onAnswer} />)
    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }))
    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }))
    expect(onAnswer).toHaveBeenCalledTimes(1)
    resolve({ ok: true })
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Sent'))
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeDisabled()
  })

  it.each([
    ['already_answered', 'Already answered'],
    ['expired', 'Expired'],
  ] as const)('%s keeps the card locked and says so', async (reason, text) => {
    render(<PendingCard folder={null} pending={claudeBash} onAnswer={() => Promise.resolve({ ok: false, reason })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(text))
    for (const b of screen.getAllByRole('button')) expect(b).toBeDisabled()
  })

  it('a thrown error unlocks the card and offers a retry', async () => {
    const onAnswer = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue({ ok: true })
    render(<PendingCard folder={null} pending={claudeBash} onAnswer={onAnswer} />)
    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Could not send. Try again.'))
    const allow = screen.getByRole('button', { name: 'Allow once' })
    expect(allow).toBeEnabled()
    fireEvent.click(allow)
    await waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(2))
  })
})

describe('PendingCard keeps agent text as written', () => {
  it('question and approval titles render verbatim, without the title-case type style', () => {
    const { unmount } = render(
      <PendingCard
        folder={null}
        pending={{
          ...base,
          providerRequestId: 'q9',
          kind: 'question',
          prompt: {
            tool_name: 'AskUserQuestion',
            input: { questions: [{ question: 'Which change should the pushback lead with?', options: [{ label: 'Cap' }] }] },
          },
        }}
        onAnswer={okAnswer}
      />,
    )
    const q = screen.getByText('Which change should the pushback lead with?')
    expect(q.textContent).toBe('Which change should the pushback lead with?')
    // The body-title variants apply text-transform: capitalize; agent text must not use them.
    expect(q.className).not.toMatch(/bodyTitle/)
    unmount()
    render(<PendingCard folder={null} pending={codexCommand} onAnswer={okAnswer} />)
    expect(screen.getByText('Run a command').className).not.toMatch(/bodyTitle/)
  })
})

describe('PendingCard renders grants verbatim', () => {
  it('the session scope shows a lowercase path exactly, outside any title-casing button', () => {
    const path = '/private/var/folders/dz/T/orbit-accept-x/approved.txt'
    render(
      <PendingCard
        folder={null}
        pending={{
          ...base,
          providerRequestId: 'c7',
          kind: 'approval',
          prompt: { tool_name: 'Edit', input: { file_path: path }, sessionScope: `Edit(/${path})` },
        }}
        onAnswer={okAnswer}
      />,
    )
    const scope = screen.getByTestId('session-scope')
    expect(scope.textContent).toBe(`For this session: Edit(/${path})`)
    // Not inside a Button (which applies text-transform: capitalize) and not a title-case Text variant.
    expect(scope.closest('button')).toBeNull()
    expect(scope.className).not.toMatch(/bodyTitle/)
    expect(scope.className).toMatch(/verbatim/)
    // The button carries only fixed copy; no agent text or path is inside any button.
    expect(screen.getByRole('button', { name: 'Allow for session' })).toBeInTheDocument()
    for (const b of screen.getAllByRole('button')) expect(b.textContent).not.toContain(path)
    const detail = screen.getByText(path)
    expect(detail.closest('button')).toBeNull()
    expect(detail.className).toMatch(/verbatim/)
  })
})

describe('PendingCard free text answers', () => {
  const codexQuestion = (q: Record<string, unknown>): PendingRequest => ({
    ...base,
    providerRequestId: 'c1:4',
    kind: 'question',
    prompt: {
      method: 'item/tool/requestUserInput',
      params: { questions: [{ id: 'name', header: 'Name', question: 'What should it be called?', isOther: false, isSecret: false, ...q }] },
    },
  })

  it('a codex question with options null renders a text input and submits the typed text', () => {
    const onAnswer = vi.fn().mockResolvedValue({ ok: true })
    render(<PendingCard folder={null} pending={codexQuestion({ options: null })} onAnswer={onAnswer} />)
    expect(screen.queryByRole('radio')).toBeNull()
    const submit = screen.getByRole('button', { name: 'Send answer' })
    expect(submit).toBeDisabled()
    const box = screen.getByRole('textbox', { name: 'What should it be called?' })
    fireEvent.change(box, { target: { value: 'Orbit Prime' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(onAnswer).toHaveBeenCalledWith({ kind: 'question', answers: { name: 'Orbit Prime' } })
  })

  it('a codex question with isOther shows the options and an Other input; typed text wins over a chosen option', () => {
    const onAnswer = vi.fn().mockResolvedValue({ ok: true })
    render(
      <PendingCard
        folder={null}
        pending={codexQuestion({ isOther: true, options: [{ label: 'Alpha', description: '' }, { label: 'Beta', description: '' }] })}
        onAnswer={onAnswer}
      />,
    )
    expect(screen.getByRole('radio', { name: 'Alpha' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: 'Alpha' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Other' }), { target: { value: 'Gamma' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(onAnswer).toHaveBeenCalledWith({ kind: 'question', answers: { name: 'Gamma' } })
  })

  it('a codex question without isOther and with options offers no text input', () => {
    render(<PendingCard folder={null} pending={codexQuestion({ options: [{ label: 'Alpha', description: '' }] })} onAnswer={okAnswer} />)
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('an isSecret question masks the typed text', () => {
    const onAnswer = vi.fn().mockResolvedValue({ ok: true })
    const { container } = render(<PendingCard folder={null} pending={codexQuestion({ options: null, isSecret: true })} onAnswer={onAnswer} />)
    const box = container.querySelector('input[type="password"]') as HTMLInputElement
    expect(box).not.toBeNull()
    expect(box.getAttribute('aria-label')).toBe('What should it be called?')
    fireEvent.change(box, { target: { value: 's3cret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(onAnswer).toHaveBeenCalledWith({ kind: 'question', answers: { name: 's3cret' } })
  })

  it('a Claude question can be answered with Other text, keyed by the question text', () => {
    const onAnswer = vi.fn().mockResolvedValue({ ok: true })
    render(
      <PendingCard
        folder={null}
        pending={{
          ...base,
          providerRequestId: 'q1',
          kind: 'question',
          prompt: {
            tool_name: 'AskUserQuestion',
            input: {
              questions: [
                { question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Blue', description: '' }, { label: 'Green', description: '' }] },
              ],
            },
          },
        }}
        onAnswer={onAnswer}
      />,
    )
    fireEvent.change(screen.getByRole('textbox', { name: 'Other' }), { target: { value: 'Teal, please' } })
    // Typing replaces any chosen option, so the radios read unselected.
    expect(screen.getByRole('radio', { name: 'Blue' })).not.toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(onAnswer).toHaveBeenCalledWith({ kind: 'question', answers: { 'Which color?': 'Teal, please' } })
  })

  it('several questions are numbered, each option is named by its label with its description beside it, and progress counts answers', () => {
    const onAnswer = vi.fn().mockResolvedValue({ ok: true })
    render(
      <PendingCard
        folder={null}
        pending={{
          ...base,
          providerRequestId: 'q2',
          kind: 'question',
          prompt: {
            tool_name: 'AskUserQuestion',
            input: {
              questions: [
                { question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Blue', description: 'Calm' }, { label: 'Green', description: '' }] },
                { question: 'Which sizes?', header: 'Size', multiSelect: true, options: [{ label: 'Small', description: '' }, { label: 'Large', description: '' }] },
              ],
            },
          },
        }}
        onAnswer={onAnswer}
      />,
    )
    expect(screen.getByText('1 of 2 · Color')).toBeInTheDocument()
    expect(screen.getByText('2 of 2 · Size · Choose any')).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Blue' })).toHaveTextContent('Calm')
    expect(screen.getByRole('radio', { name: 'Blue' })).toHaveAccessibleDescription('Calm')
    expect(screen.getByText('0 of 2 answered')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: 'Blue' }))
    expect(screen.getByText('1 of 2 answered')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send answer' })).toBeDisabled()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Small' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Large' }))
    expect(screen.getByText('2 of 2 answered')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(onAnswer).toHaveBeenCalledWith({ kind: 'question', answers: { 'Which color?': 'Blue', 'Which sizes?': 'Small, Large' } })
  })

  it('a single question shows no number and no progress line', () => {
    render(<PendingCard folder={null} pending={codexQuestion({ options: [{ label: 'Alpha', description: '' }] })} onAnswer={okAnswer} />)
    expect(screen.getByText('Name')).toBeInTheDocument()
    expect(screen.queryByText(/of 1/)).toBeNull()
    expect(screen.queryByText(/answered$/)).toBeNull()
  })
})

describe('PendingCard approval: every argument', () => {
  const claude = (tool_name: string, input: Record<string, unknown>) =>
    render(<PendingCard folder={null} pending={{ ...claudeBash, prompt: { tool_name, input } }} onAnswer={okAnswer} />)

  it('an MCP approval lists every argument, each name over its value as code that scrolls inside the card', () => {
    claude('mcp__chat__send_message', { channel: '#launch-room', text: 'Shipping at noon' })
    const box = screen.getByRole('group', { name: 'Needs you' })
    expect(box).toHaveTextContent('mcp__chat__send_message')
    for (const [name, value] of [['channel', '#launch-room'], ['text', 'Shipping at noon']] as const) {
      expect(screen.getByText(name).tagName).not.toBe('PRE')
      const code = screen.getByText(value)
      expect(code.tagName).toBe('PRE')
      // Long values stay in the card: wrapped and bounded, scrolling from the keyboard too.
      expect(code.className).toMatch(/detail/)
      expect(code).toHaveAttribute('tabindex', '0')
    }
  })

  it("a Write approval shows its content, a long one capped with how many characters it holds", () => {
    claude('Write', { file_path: '/work/big.txt', content: 'x'.repeat(10_500) })
    expect(screen.getByText('/work/big.txt').tagName).toBe('PRE')
    expect(screen.getByText('x'.repeat(10_000)).tagName).toBe('PRE')
    expect(screen.getByRole('note')).toHaveTextContent('First 10,000 of 10,500 characters')
  })

  it('a command holding a right-to-left override renders with the override written out, never applied', () => {
    claude('Bash', { command: 'cat notes\u202etxt.exe' })
    const code = screen.getByText('cat notes\\u{202e}txt.exe')
    expect(code.tagName).toBe('PRE')
    expect(code.textContent).not.toContain('\u202e')
  })
})
