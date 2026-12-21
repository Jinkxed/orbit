# Session Shortcut for Orbit

Install Node 24, pnpm 9.15.4 and the `zip` command. From this directory, run `pnpm install --frozen-lockfile` and then `pnpm build`. The archives appear at `dist/1.0.0/orbit-plugin.zip` and `dist/1.1.0/orbit-plugin.zip`. Run `pnpm build 1.1.0` to build an individual version.

Both sample releases target experimental Orbit plugin API `0.0.1`. Use `orbit-plugin-v0.0.1.d.ts` with TypeScript. Orbit exposes `window.orbitPlugin.views.onOpen` when the guest view loads. It delivers the theme and entry kind. A Home action adds an opaque reference. Use the trusted Orbit control to return to the conversation.
