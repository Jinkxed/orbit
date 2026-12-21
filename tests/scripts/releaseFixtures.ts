import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { expect } from 'vitest'
import { executable } from '../fixtures/nodeLauncher'

/**
 * The folder of a stand-in gh for the scripts that list a repo's releases (githubRepo.mjs publishedReleases), so no
 * case reaches GitHub. It prints what the releases listing's --jq prints, `<tag>\t<draft>\t<published_at>` per release:
 * the tags in RELEASED (every tag in the checkout when unset) published, each on the day after its `=`
 * (`v0.1.2=2026-12-05`; 2026-11-01 without one), and DRAFT (v0.0.1 when unset) a draft, which is no release and has
 * no publish time. It fails, as GitHub refusing the token, when FAIL_GH is set.
 */
export const releasesGh = (): string =>
  dirname(
    executable(
      'gh',
      [
        '#!/bin/sh',
        'if [ -n "$FAIL_GH" ]; then echo "HTTP 401: Bad credentials" >&2; exit 1; fi',
        'if [ -n "${RELEASED+x}" ]; then list=$RELEASED; else list=$(git tag --list); fi',
        'for entry in $list; do',
        '  tag=${entry%%=*}; day=${entry#*=}; [ "$day" = "$entry" ] && day=2026-11-01',
        `  printf '%s\\tfalse\\t%sT23:30:00Z\\n' "$tag" "$day"`,
        'done',
        `printf '%s\\ttrue\\t\\n' "\${DRAFT:-v0.0.1}"`,
        '',
      ].join('\n'),
    ),
  )

/** The scripts that write release notes and the release history, with what they import. */
const RELEASE_SCRIPTS = ['changeNotes.mjs', 'githubRepo.mjs', 'versioning.mjs', 'release-notes.mjs', 'release-history.mjs']

/**
 * Copies the release scripts into `dir`/scripts, beside a release-note-rewrites.json holding `rewrites`, so a case can
 * run them with rewrites of its own commits (the repo's file names only the real mirror's). Returns that folder.
 */
export function releaseScripts(dir: string, rewrites: Record<string, string | null> = {}): string {
  const scripts = join(dir, 'scripts')
  mkdirSync(scripts, { recursive: true })
  for (const file of RELEASE_SCRIPTS) copyFileSync(resolve(__dirname, '../../scripts', file), join(scripts, file))
  writeFileSync(join(scripts, 'release-note-rewrites.json'), JSON.stringify(rewrites))
  return scripts
}

/** The `run: |` script of the step named `name` in the workflow text `workflow`, unindented. */
export function workflowStep(workflow: string, name: string): string {
  const block = new RegExp(`\\n( +)- name: ${name}\\n[\\s\\S]*?\\n +run: \\|\\n((?:\\1    .*\\n|\\n)+)`).exec(workflow)
  expect(block, name).not.toBeNull()
  return block![2]!.replace(new RegExp(`^${block![1]}    `, 'gm'), '')
}
