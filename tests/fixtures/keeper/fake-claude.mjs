// A stand-in for `claude -p --input-format stream-json` under a keeper: one JSON line in, stream-json lines out.
// A user message starts a turn (system init, then an assistant echo of its text). Its text picks the rest:
//   `ask` or `ask <ms>`: a can_use_tool request (after <ms>), and the turn's result once a control_response answers it
//   `askcancel <ms>`: a can_use_tool request at once, cancelled (control_cancel_request) after <ms>; no result follows
//   `quiet`: a system status line (one that changes no turn state), then the result
//   `hold`: nothing more until a `{ "type": "fake", "do": "result" }` line (its `text`, if given, is the result's)
//   `tick <count>`: <count> assistant lines 50 ms apart, then the result
//   `after-detach <count>`: wait for SIGUSR2, then send <count> assistant lines and the result
//   `handoff <count>`: send two ticks on the first SIGUSR2, then the rest and the result on the second
//   anything else: the result at once
// A control_request gets a success control_response (initialize's lists COMMANDS and says Remote Control is available).
// `{ "type": "fake", "do": "line", "line" }` writes `line` to stdout as it is. `{ "type": "fake", "do": "stderr", "text" }` writes stderr and `{ "type": "fake", "do": "exit", "code" }` exits. The fake exits when its stdin ends. `--version` prints a
// version and exits. Its other arguments (the command line a keeper builds) are ignored; `claude` beside it runs it.
import { createInterface } from 'node:readline'

// `claude --version`, as Orbit's version check runs it.
if (process.argv.includes('--version')) {
  process.stdout.write('2.1.400 (Claude Code)\n')
  process.exit(0)
}

const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`)
const result = (text) => out({ type: 'result', subtype: 'success', is_error: false, result: text })
const say = (text) => out({ type: 'assistant', message: { content: [{ type: 'text', text }] } })

let seq = 0
let open = null

function ask() {
  open = `req-${++seq}`
  out({ type: 'control_request', request_id: open, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } } })
}

function onUser(text) {
  out({ type: 'system', subtype: 'init', session_id: 'fake-session' })
  const [word, arg] = text.split(' ')
  // Arm the release before the echo tells the test it can detach.
  if (word === 'after-detach' || word === 'handoff') {
    let i = 0
    const finish = () => {
      while (i < Number(arg)) say(`tick ${++i}`)
      result(`ticked ${arg}`)
    }
    if (word === 'handoff') {
      process.once('SIGUSR2', () => {
        process.once('SIGUSR2', finish)
        while (i < 2) say(`tick ${++i}`)
      })
    } else process.once('SIGUSR2', finish)
    return say(`echo: ${text}`)
  }
  say(`echo: ${text}`)
  if (word === 'ask') return arg ? setTimeout(ask, Number(arg)) : ask()
  if (word === 'askcancel') {
    ask()
    return setTimeout(() => {
      out({ type: 'control_cancel_request', request_id: open })
      open = null
    }, Number(arg))
  }
  if (word === 'quiet') {
    out({ type: 'system', subtype: 'status', status: 'thinking', session_id: 'fake-session' })
    return result(`echo: ${text}`)
  }
  if (word === 'hold') return
  if (word === 'tick') {
    let i = 0
    const timer = setInterval(() => {
      if (++i > Number(arg)) {
        clearInterval(timer)
        return result(`ticked ${arg}`)
      }
      say(`tick ${i}`)
    }, 50)
    return
  }
  result(`echo: ${text}`)
}

/** What initialize lists, as the real CLI labels a project skill. */
const COMMANDS = [{ name: 'fake-skill', description: 'A fake skill (project)' }]

/** Set by `{ "type": "fake", "do": "refuse-reloads" }`: reload_skills is answered with an error. */
let refuseReloads = false
/** Set by `{ "type": "fake", "do": "ignore-reloads" }`: reload_skills is never answered. */
let ignoreReloads = false
/** Cleared by `{ "type": "fake", "do": "no-remote" }`: initialize no longer says whether Remote Control is available. */
let reportsRemote = true
/** Set by `{ "type": "fake", "do": "refuse-remote" }`: remote_control is answered with an error, as by a CLI without it. */
let refuseRemote = false

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'user') onUser(typeof m.message?.content === 'string' ? m.message.content : '')
  else if (m.type === 'control_request' && m.request?.subtype === 'remote_control' && refuseRemote) {
    out({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'Unknown control request subtype: remote_control' } })
  } else if (m.type === 'control_request' && m.request?.subtype === 'reload_skills' && ignoreReloads) {
    // Never answered.
  } else if (m.type === 'control_request' && m.request?.subtype === 'reload_skills' && refuseReloads) {
    out({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'no reload' } })
  } else if (m.type === 'control_request') {
    const answer = m.request?.subtype === 'initialize' ? { commands: COMMANDS, ...(reportsRemote ? { remote_control_available: true } : {}) } : {}
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: answer } })
  }
  else if (m.type === 'control_response' && m.response?.request_id === open) {
    open = null
    result('answered')
  } else if (m.type === 'fake') {
    if (m.do === 'result') result(typeof m.text === 'string' ? m.text : 'released')
    if (m.do === 'stderr') process.stderr.write(`${m.text}\n`)
    if (m.do === 'exit') process.exit(m.code)
    if (m.do === 'refuse-reloads') refuseReloads = true
    if (m.do === 'no-remote') reportsRemote = false
    if (m.do === 'refuse-remote') refuseRemote = true
    if (m.do === 'ignore-reloads') ignoreReloads = true
    if (m.do === 'line') out(m.line)
  }
})
rl.on('close', () => process.exit(0))
