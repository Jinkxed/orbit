# Security policy

Orbit is maintained by one person.

## Supported versions

| Version | Supported |
| --- | --- |
| The latest release | Yes |
| Anything older | No: Orbit updates itself, so a fix ships as a new release |

## Reporting a vulnerability

Report it privately through GitHub: open the repository's [Security tab](https://github.com/Jinkxed/orbit/security)
and choose **Report a vulnerability**. Please don't open a public issue for it.

Include:

- the Orbit version (Settings > General) and your macOS version,
- what an attacker can do, and what they need first (local access, a crafted file, a malicious repo...),
- the steps to reproduce it, or a proof of concept.

You'll get a reply within a week. Once a fix is released, the advisory is published with credit to you, unless you'd
rather stay anonymous.

## What Orbit is, for threat modeling

Orbit is a desktop app that runs the Claude Code, Codex and Antigravity (`agy`) command-line tools on your Mac, with
your accounts. It has no hosted service, no account of its own and no telemetry. If you pair an iPhone, the phone
connects to your Mac directly, or through a public relay when it can't reach the Mac. The website's
[Privacy and security](https://jinkxed.github.io/orbit/#privacy) section lists every connection it makes and every file it
changes outside its own data folder.

In scope:

- Orbit's own code: the Electron app, its preload bridge, the helpers it ships (the speech helper and the keeper that
  keeps sessions running while Orbit is closed), the approval hook script, and the local sockets they talk over.
- Anything that lets a web page, a theme file, a session transcript or another local user run code in Orbit, read
  data Orbit holds, or answer an approval you didn't answer.
- The update path: anything that gets Orbit to install a build not published in this repository's releases.
- The iPhone connection: the gateway on the Mac that answers a paired iPhone, the pairing helper, and the relay the
  connection goes through when the phone can't reach the Mac directly. Anything that lets someone who isn't your paired
  phone reach your sessions through them is in scope.

Out of scope:

- **What agents do with the permissions you give them.** Orbit doesn't sandbox agents. **Auto** uses each tool's own
  automatic mode and **Full access** turns approvals off, so an agent doing something you allowed is working as
  designed. Report weaknesses in those modes to Anthropic, OpenAI or Google.
- Bugs in the command-line tools themselves, their desktop apps, or the model providers' services.
- MCP servers, plugins and skills you install for the agents.
- An attacker who already runs code as your user account on your Mac.
- **Orbit's local channels, against an agent that acts as you.** The sockets Orbit and its helpers talk over are open
  only to your user account. Codex's own control socket trusts any process running as your user. An agent you run in
  **Auto** with no OS sandbox acts as you, so it can reach these channels like any other program you run. They are not
  a boundary against it.
