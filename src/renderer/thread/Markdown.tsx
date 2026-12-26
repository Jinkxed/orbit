import { Button } from '@orbit/design-system'
import { Check, ChevronRight, Copy, Play } from 'lucide-react'
import { Fragment, memo, useContext, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { localImageRef } from '../../shared/localImages'
import type { LocalImageRef } from '../../shared/localImages'
import { parseOrbitUrl, type OrbitLink } from '../../shared/orbitLinks'
import { basename } from '../../shared/text'
import { hasHidden } from '../../shared/visibleText'
import { highlight } from './highlight'
import { LocalImageRow } from './LocalImages'
import { isOpenableHref, parseMarkdown } from '../../shared/parseMarkdown'
import type { Block, Inline } from '../../shared/parseMarkdown'
import shared from '../shared.module.css'
import { OpenLink } from '../openExternal'
import { orbitObjectPlace } from '../../shared/navigate'
import { requestOpenLink } from '../links/LinkActions'
import { SessionLinkCheck, SessionNames, sessionLinkLabel } from '../sessionNames'
import { visibleReads } from '../state/visibleReads'
import { useCopy } from '../state/useCopy'
import styles from './Markdown.module.css'

export interface MarkdownProps {
  text: string
  /** Opens a link (a web page or a file, relative to `folder`); the shell's opener (OpenLink) when not given. */
  onOpenLink?: ((href: string, folder: string | null) => void) | undefined
  /** The folder a relative file link (`src/a.ts`) is in; without one such a link shows as text. */
  folder?: string | null
  /** Runs a shell code block's command in the session's folder (Orbit's `!` shell); without it, blocks only copy. */
  onRunCommand?: ((command: string, watched?: boolean) => void) | undefined
  /** A step's interim note: smaller and quieter than an answer. */
  compact?: boolean
}

/** An agent's message as formatted text: its Markdown rendered as elements, never as HTML. */
export const Markdown = memo(function Markdown({ text, onOpenLink, folder = null, onRunCommand, compact = false }: MarkdownProps) {
  const blocks = useMemo(() => parseMarkdown(text), [text])
  const shellOpen = useContext(OpenLink)
  return (
    <div className={compact ? `${styles.markdown} ${styles.compact}` : styles.markdown}>
      {renderBlocks(blocks, { links: { open: onOpenLink ?? shellOpen, folder }, run: onRunCommand })}
    </div>
  )
})

/** How a message's links open, and the folder its relative file links are in. */
interface Links {
  open: (href: string, folder: string | null) => void
  folder: string | null
}

interface Ctx {
  links: Links
  run: ((command: string, watched?: boolean) => void) | undefined
}

/** Fenced languages whose block is a command to run; `console` holds prompts and output, so it only copies. */
const RUNNABLE = new Set(['bash', 'sh', 'shell', 'zsh'])
/** A line that starts with a `$ ` prompt: the block shows a session (prompts and output), not a command to run. */
const PROMPT = /^\s*\$ /m

/**
 * The command a shell block runs, or null when it is not one Run should offer. A block holding a character that makes
 * text run other than it reads (hasHidden, the rule approvals show such characters by) only copies, so Run never
 * executes text that differs from what shows.
 */
function runnable(lang: string, code: string): string | null {
  const command = code.trim()
  return RUNNABLE.has(lang.toLowerCase()) && command && !hasHidden(command) && !PROMPT.test(command) ? command : null
}

function renderBlocks(blocks: Block[], ctx: Ctx): ReactNode[] {
  return blocks.map((b, i) => renderBlock(b, i, ctx))
}

function renderBlock(b: Block, key: number, ctx: Ctx): ReactNode {
  const { links, run } = ctx
  switch (b.t) {
    case 'p': {
      // A paragraph's local images (embedded, or linked by path) show as thumbnails under its words; an embedded one
      // leaves its place in the words, so a paragraph of images alone is the row.
      const images = localImages(b.c, links.folder)
      const words = renderInline(b.c, links, true)
      if (images.length === 0) return <p key={key}>{words}</p>
      return (
        <div key={key} className={styles.withImages}>
          {hasWords(b.c, links.folder) && <p>{words}</p>}
          <LocalImageRow images={images} onOpenLink={links.open} />
        </div>
      )
    }
    case 'h': {
      // A message's headings sit inside the thread's own: h1 reads as the thread's section level, never above it.
      const Tag = (`h${Math.min(6, b.level + 1)}` as 'h2')
      return <Tag key={key}>{renderInline(b.c, links)}</Tag>
    }
    case 'code': {
      const command = run && runnable(b.lang, b.v)
      return <CodeBlock key={key} code={b.v} lang={b.lang} onRun={command ? (watch) => run(command, watch) : undefined} />
    }
    case 'list': {
      const items = b.items.map((item, k) => <li key={k}>{renderBlocks(item, ctx)}</li>)
      return b.ordered ? (
        <ol key={key} start={b.start === 1 ? undefined : b.start}>
          {items}
        </ol>
      ) : (
        <ul key={key}>{items}</ul>
      )
    }
    case 'quote':
      return <blockquote key={key}>{renderBlocks(b.c, ctx)}</blockquote>
    case 'hr':
      return <hr key={key} />
    case 'details':
      // The browser's own disclosure: it keeps the reader's open or closed as the message grows, since React sets
      // `open` only when the block's own attribute changes.
      return (
        <details key={key} className={styles.details} open={b.open}>
          <summary>
            <ChevronRight size={14} aria-hidden className={styles.disclosure} />
            {/* Without a summary of its own, the name a browser gives one. */}
            <span>{b.summary.length > 0 ? renderInline(b.summary, links) : 'Details'}</span>
          </summary>
          {renderBlocks(b.c, ctx)}
        </details>
      )
    case 'table':
      return (
        <div key={key} className={styles.tableScroll} tabIndex={0} role="region" aria-label="Table">
          <table>
            <thead>
              <tr>
                {b.head.map((cell, k) => (
                  <th key={k} style={{ textAlign: b.align[k] ?? undefined }}>
                    {renderInline(cell, links)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {b.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, k) => (
                    <td key={k} style={{ textAlign: b.align[k] ?? undefined }}>
                      {renderInline(cell, links)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
  }
}

/**
 * A fenced block as Claude shows one: the code in a rounded frame, with Copy and, for a shell command the session can
 * run, Run (Orbit's `!` shell, its output following in the thread) at its top right.
 */
function CodeBlock({ code, lang, onRun }: { code: string; lang: string; onRun: ((watch?: boolean) => void) | undefined }) {
  const { copied, copy } = useCopy(code)
  return (
    <div className={styles.codeBlock} data-runnable={onRun ? true : undefined}>
      {/* A block that offers Run wraps, so every character of what Run executes is on screen. */}
      <pre className={onRun ? `${styles.pre} ${shared.wrapped}` : styles.pre} tabIndex={0} aria-label={lang ? `${lang} code` : 'Code'}>
        <code>
          <Highlighted code={code} lang={lang} />
        </code>
      </pre>
      <div className={styles.codeActions}>
        {onRun && (
          <>
            <Button hierarchy="ghost" size="xs" title="Run as a watched check" onClick={() => onRun(true)}>Watch</Button>
            <Button hierarchy="ghost" size="xs" iconOnly startIcon={<Play />} aria-label="Run command" title="Run in the session's folder" onClick={() => onRun()} />
          </>
        )}
        <Button
          hierarchy="ghost"
          size="xs"
          iconOnly
          startIcon={copied === 'yes' ? <Check /> : <Copy />}
          aria-label={copied === 'yes' ? 'Copied' : copied === 'failed' ? 'Could not copy' : 'Copy code'}
          title={copied === 'failed' ? 'Could not copy' : 'Copy'}
          onClick={copy}
        />
      </div>
    </div>
  )
}

/**
 * The local images a paragraph embeds or links (localImageRef), in order, inside emphasis too. A link's label holds no
 * image or link (parseInline), so a link is one entry.
 */
function localImages(nodes: Inline[], folder: string | null, out: LocalImageRef[] = []): LocalImageRef[] {
  for (const n of nodes) {
    const ref = n.t === 'image' ? localImageRef(n.src, folder) : n.t === 'link' ? localImageRef(n.href, folder) : null
    // An embedded image's words leave the paragraph for its thumbnail, so they go with it (LocalImageRef.label).
    if (ref) out.push(n.t === 'image' ? { ...ref, label: n.alt || basename(n.src) } : ref)
    if (n.t === 'strong' || n.t === 'em' || n.t === 'del') localImages(n.c, folder, out)
  }
  return out
}

/** Whether a paragraph has words once its row takes its embedded local images: `*![a](/a.png)*` has none. */
function hasWords(nodes: Inline[], folder: string | null): boolean {
  return nodes.some((n) =>
    n.t === 'text' ? n.v.trim() !== '' : n.t === 'image' ? localImageRef(n.src, folder) === null : n.t === 'strong' || n.t === 'em' || n.t === 'del' ? hasWords(n.c, folder) : n.t !== 'br',
  )
}

/**
 * Inline nodes as elements. `rowed`: the block shows its local images in a row (a paragraph's), so an embedded one
 * leaves the words; anywhere else (a heading, a table cell) an embedded image is a link to it, named by its alt text.
 */
function renderInline(nodes: Inline[], links: Links, rowed = false): ReactNode[] {
  return nodes.map((n, i) => {
    switch (n.t) {
      case 'image':
        if (rowed && localImageRef(n.src, links.folder)) return null
        return <Fragment key={i}>{renderInline([{ t: 'link', href: n.src, c: [{ t: 'text', v: n.alt || basename(n.src) }] }], links)}</Fragment>

      case 'text':
        return n.v
      case 'br':
        return <br key={i} />
      case 'code':
        return (
          <code key={i} className={styles.code} title={n.title}>
            {n.v}
          </code>
        )
      case 'strong':
      case 'em':
      case 'del': {
        const Tag = n.t
        return <Tag key={i}>{renderInline(n.c, links, rowed)}</Tag>
      }
      case 'link': {
        if (!isOpenableHref(n.href, links.folder !== null)) {
          return <span key={i} className={styles.unlinked} title={n.href}>{renderInline(n.c, links)}</span>
        }
        const session = parseOrbitUrl(n.href)
        if (!session) return anchor(n.href, links, renderInline(n.c, links, rowed), i)
        const only = n.c.length === 1 ? n.c[0] : undefined
        const bare = n.c.length === 0 || (only?.t === 'text' && only.v === n.href)
        return (
          <SessionLink key={`${i}:${n.href}`} link={session} href={n.href} links={links}>
            {bare ? null : renderInline(n.c, links, rowed)}
          </SessionLink>
        )
      }
    }
  })
}

function anchor(href: string, links: Links, words: ReactNode, key?: number) {
  return (
    <a key={key} href={href} className={shared.link} title={href} onClick={(e) => {
      // Not the click of a control around it either (a finding's checkbox label).
      e.preventDefault()
      e.stopPropagation()
      const place = orbitObjectPlace(href)
      if (place) requestOpenLink(place)
      else links.open(href, links.folder)
    }}>
      {words}
    </a>
  )
}

/** A well-formed URL can still name a private task worker. Only offer links the native opener knows. */
function SessionLink({ link, href, links, children }: { link: OrbitLink; href: string; links: Links; children: ReactNode }) {
  const name = useContext(SessionNames)(link)
  const words = children ?? sessionLinkLabel(link, name)
  const active = anchor(href, links, words)
  if (name !== null) return active
  return <UnlistedSession href={href} fallback={children ?? 'Session unavailable'}>{active}</UnlistedSession>
}

/** Mounted only for board misses, keyed by URL so a late answer cannot enable a different link. */
function UnlistedSession({ href, children, fallback }: { href: string; children: ReactNode; fallback: ReactNode }) {
  const check = useContext(SessionLinkCheck)
  const [found, setFound] = useState(false)
  useEffect(() => {
    if (!check) return
    let current = true
    const reads = visibleReads()
    reads.request(() => {
      reads.dispose()
      void check(href).catch(() => false).then((ok) => {
        if (current) setFound(ok)
      })
    })
    return () => {
      current = false
      reads.dispose()
    }
  }, [check, href])
  return found ? children : fallback
}

/**
 * A fenced block's code, each token in its text theme color; plain runs stay bare text. Memoized, so a streaming
 * message re-renders only the block still growing.
 */
const Highlighted = memo(function Highlighted({ code, lang }: { code: string; lang: string }) {
  const tokens = useMemo(() => highlight(code, lang), [code, lang])
  return <>{tokens.map((tok, i) => (tok.k ? <span key={i} className={styles[tok.k]}>{tok.v}</span> : tok.v))}</>
})
