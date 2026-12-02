import { Fragment, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ExternalLink } from 'lucide-react'
import { CITATION_GROUP, parseCitation, type AgentSource } from '@/lib/county/agentProtocol'
import { propertyTypeLabels } from '@/lib/county/records'
import { cn } from '@/lib/cn'
import { formatDate, formatNumber, formatPrice } from '@/lib/format'
import { useScrollFade } from '@/components/ui'

/*
 * A small, safe Markdown renderer for the agent's answers: paragraphs, headings, lists, tables, bold, italics and
 * inline code. Everything is rendered as React text (never as HTML), links in the answer stay plain text, and
 * "[1022 03 0082A]" citations become links to the county's record for that parcel.
 */

type Block =
  | { type: 'p'; text: string }
  | { type: 'h'; level: number; text: string }
  | { type: 'ul' | 'ol'; items: string[] }
  | { type: 'table'; header: string[]; rows: string[][]; align: ('left' | 'right' | 'center')[] }
  | { type: 'quote'; text: string }
  | { type: 'code'; text: string }
  | { type: 'hr' }

const TABLE_DIVIDER = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/
const BULLET = /^\s*[-*+•]\s+/
const NUMBERED = /^\s*\d+[.)]\s+/

function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim())
}

function startsBlock(line: string, next: string | undefined): boolean {
  const t = line.trim()
  return /^#{1,6}\s/.test(t) || /^```/.test(t) || BULLET.test(line) || NUMBERED.test(line) || /^>/.test(t) || /^(-{3,}|\*{3,}|_{3,})$/.test(t) || (t.includes('|') && next != null && TABLE_DIVIDER.test(next))
}

export function parseMarkdown(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const blocks: Block[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const t = line.trim()
    if (!t) {
      i++
      continue
    }
    if (t.startsWith('```')) {
      const body: string[] = []
      i++
      while (i < lines.length && !lines[i].trim().startsWith('```')) body.push(lines[i++])
      i++
      blocks.push({ type: 'code', text: body.join('\n') })
      continue
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(t)
    if (heading) {
      blocks.push({ type: 'h', level: heading[1].length, text: heading[2].replace(/\s*#+$/, '') })
      i++
      continue
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) {
      blocks.push({ type: 'hr' })
      i++
      continue
    }
    if (t.includes('|') && lines[i + 1] != null && TABLE_DIVIDER.test(lines[i + 1])) {
      const header = splitRow(line)
      const align = splitRow(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : 'left') as 'left' | 'right' | 'center')
      const rows: string[][] = []
      i += 2
      while (i < lines.length && lines[i].trim().includes('|')) rows.push(splitRow(lines[i++]))
      blocks.push({ type: 'table', header, rows, align })
      continue
    }
    if (BULLET.test(line) || NUMBERED.test(line)) {
      const ordered = NUMBERED.test(line)
      const marker = ordered ? NUMBERED : BULLET
      const items: string[] = []
      while (i < lines.length && lines[i].trim()) {
        if (marker.test(lines[i])) items.push(lines[i].replace(marker, ''))
        else if (BULLET.test(lines[i]) || NUMBERED.test(lines[i])) items.push(lines[i].replace(BULLET, '').replace(NUMBERED, ''))
        else if (items.length && /^\s+/.test(lines[i])) items[items.length - 1] += ` ${lines[i].trim()}`
        else break
        i++
      }
      blocks.push({ type: ordered ? 'ol' : 'ul', items })
      continue
    }
    if (t.startsWith('>')) {
      const body: string[] = []
      while (i < lines.length && lines[i].trim().startsWith('>')) body.push(lines[i++].trim().replace(/^>\s?/, ''))
      blocks.push({ type: 'quote', text: body.join(' ') })
      continue
    }
    const para = [t]
    i++
    while (i < lines.length && lines[i].trim() && !startsBlock(lines[i], lines[i + 1])) para.push(lines[i++].trim())
    blocks.push({ type: 'p', text: para.join(' ') })
  }
  return blocks
}

/* ------------------------------------------------------------------ */
/* Inline                                                               */
/* ------------------------------------------------------------------ */

// Order matters: citations and links before emphasis, bold before italics.
const INLINE = /(\[[^\][\n]{1,200}\]\((?:[^()\s]+)\)|\[[^\][\n]{6,120}\]|`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|(?<![\w*])\*(?!\s)[^*\n]+?\*(?![\w*])|(?<![\w_])_(?!\s)[^_\n]+?_(?![\w_]))/g

function Citation({ id, source }: { id: string; source: AgentSource | undefined }) {
  const label = id
  if (!source) {
    return <span className="mx-0.5 inline-block rounded bg-ink-100 px-1.5 py-px align-baseline font-mono text-[0.7rem] whitespace-nowrap text-ink-600">{label}</span>
  }
  return (
    <a
      href={source.recordUrl}
      target="_blank"
      rel="noreferrer"
      title={`County record for ${source.address ?? `parcel ${source.mapNumber}`}`}
      className="mx-0.5 inline-flex items-center gap-0.5 rounded bg-brand-50 px-1.5 py-px align-baseline font-mono text-[0.7rem] whitespace-nowrap text-brand-800 ring-1 ring-brand-100 ring-inset hover:bg-brand-100 hover:underline"
    >
      {label}
      <ExternalLink className="size-2.5" aria-hidden />
      <span className="sr-only">
        {' '}
        (county record for {source.address ?? `parcel ${source.mapNumber}`}, opens in a new tab)
      </span>
    </a>
  )
}

function Inline({ text, sources }: { text: string; sources: ReadonlyMap<string, AgentSource> }): ReactNode {
  const out: ReactNode[] = []
  let last = 0
  let n = 0
  for (const match of text.matchAll(INLINE)) {
    const token = match[0]
    const start = match.index ?? 0
    if (start > last) out.push(text.slice(last, start))
    last = start + token.length
    const key = n++
    if (token.startsWith('[') && token.endsWith(')')) {
      // A Markdown link: keep the text, drop the URL.
      out.push(<Inline key={key} text={token.slice(1, token.indexOf(']('))} sources={sources} />)
    } else if (token.startsWith('[')) {
      const ids = parseCitation(token.slice(1, -1))
      if (ids) out.push(<Fragment key={key}>{ids.map((id) => <Citation key={id} id={id} source={sources.get(id.replace(/ /g, ''))} />)}</Fragment>)
      else out.push(token)
    } else if (token.startsWith('`')) {
      out.push(
        <code key={key} className="rounded bg-ink-100 px-1 py-px font-mono text-[0.8em] text-ink-800">
          {token.slice(1, -1)}
        </code>,
      )
    } else if (token.startsWith('**') || token.startsWith('__')) {
      out.push(
        <strong key={key} className="font-semibold text-ink-900">
          <Inline text={token.slice(2, -2)} sources={sources} />
        </strong>,
      )
    } else {
      out.push(
        <em key={key}>
          <Inline text={token.slice(1, -1)} sources={sources} />
        </em>,
      )
    }
  }
  if (last < text.length) out.push(text.slice(last))
  return <>{out}</>
}

/* ------------------------------------------------------------------ */
/* Answer                                                               */
/* ------------------------------------------------------------------ */

/** A wide table scrolls sideways inside the answer, with edge fades on the side that has more (phones). */
function TableScroller({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useScrollFade(ref)
  return (
    // Focusable so keyboard users can scroll it even when the table has no links.
    <div ref={ref} tabIndex={0} role="group" aria-label="Table" className="scrollbar-thin scroll-fade-x relative -mx-1 overflow-x-auto rounded px-1">
      {children}
    </div>
  )
}

export function AgentMarkdown({ text, sources, className }: { text: string; sources: ReadonlyMap<string, AgentSource>; className?: string }) {
  const blocks = parseMarkdown(text)
  return (
    <div className={cn('space-y-3 text-sm leading-6 text-ink-700', className)}>
      {blocks.map((b, i) => {
        switch (b.type) {
          case 'p':
            return (
              <p key={i}>
                <Inline text={b.text} sources={sources} />
              </p>
            )
          case 'h':
            return b.level <= 2 ? (
              <h3 key={i} className="pt-1 text-[0.9375rem] font-semibold text-ink-900">
                <Inline text={b.text} sources={sources} />
              </h3>
            ) : (
              <h4 key={i} className="pt-1 font-semibold text-ink-900">
                <Inline text={b.text} sources={sources} />
              </h4>
            )
          case 'ul':
          case 'ol': {
            const List = b.type
            return (
              <List key={i} className={cn('space-y-1 pl-5 marker:text-ink-400', b.type === 'ul' ? 'list-disc' : 'list-decimal')}>
                {b.items.map((item, j) => (
                  <li key={j}>
                    <Inline text={item} sources={sources} />
                  </li>
                ))}
              </List>
            )
          }
          case 'table':
            return (
              <TableScroller key={i}>
                <table className="w-full min-w-[34rem] border-collapse text-left text-[0.8125rem]">
                  <thead>
                    <tr className="border-b border-ink-200">
                      {b.header.map((cell, j) => (
                        <th key={j} scope="col" className={cn('px-2 py-1.5 font-semibold whitespace-nowrap text-ink-600 first:pl-0', b.align[j] === 'right' && 'text-right', b.align[j] === 'center' && 'text-center')}>
                          <Inline text={cell} sources={sources} />
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ink-100">
                    {b.rows.map((row, r) => (
                      <tr key={r}>
                        {b.header.map((_, j) => (
                          <td key={j} className={cn('px-2 py-1.5 align-top tabular-nums first:pl-0', b.align[j] === 'right' && 'text-right whitespace-nowrap', b.align[j] === 'center' && 'text-center')}>
                            <Inline text={row[j] ?? ''} sources={sources} />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableScroller>
            )
          case 'quote':
            return (
              <blockquote key={i} className="border-l-2 border-ink-200 pl-3 text-ink-600">
                <Inline text={b.text} sources={sources} />
              </blockquote>
            )
          case 'code':
            return (
              <pre key={i} className="scrollbar-thin overflow-x-auto rounded-lg bg-ink-50 p-3 font-mono text-xs text-ink-800">
                {b.text}
              </pre>
            )
          case 'hr':
            return <hr key={i} className="border-ink-100" />
        }
      })}
    </div>
  )
}

/** The properties an answer cites, with their sale and a link to the county's record. */
export function AgentSources({ sources, defaultOpen = true }: { sources: AgentSource[]; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen)
  if (sources.length === 0) return null
  return (
    <div className="rounded-xl bg-ink-25 ring-1 ring-ink-100 ring-inset">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex w-full items-center justify-between gap-3 rounded-xl px-3.5 py-2.5 text-left text-xs font-semibold tracking-wide text-ink-600 uppercase hover:text-ink-900">
        <span>
          Sources · {sources.length} {sources.length === 1 ? 'property' : 'properties'} in the county’s records
        </span>
        <ChevronDown className={cn('size-4 shrink-0 transition-transform', open && 'rotate-180')} aria-hidden />
      </button>
      {open && (
        <ul className="divide-y divide-ink-100 border-t border-ink-100 px-3.5">
          {sources.map((s) => (
            <li key={s.key} className="flex flex-col gap-1 py-2.5 text-sm sm:flex-row sm:items-start sm:justify-between sm:gap-4">
              <div className="min-w-0">
                <p className="font-medium text-ink-900">
                  {s.address ?? `Parcel ${s.mapNumber}`}
                  {s.zip && <span className="font-normal text-ink-500"> · {s.zip}</span>}
                </p>
                <p className="text-xs text-ink-500">
                  {[
                    s.sale ? `Sold ${formatDate(s.sale.date)} for ${formatPrice(s.sale.price)}${s.sale.pending ? ' (pending verification)' : ''}` : 'No market sale on record',
                    s.pricePerSqft != null ? `${formatPrice(s.pricePerSqft)} per sq ft` : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
                <p className="text-xs text-ink-500">
                  {[
                    propertyTypeLabels[s.propertyType],
                    s.sqft != null ? `${formatNumber(s.sqft)} sq ft above grade` : null,
                    s.beds != null ? `${s.beds} beds` : null,
                    s.fullBaths != null ? `${s.fullBaths}${s.halfBaths ? `/${s.halfBaths}` : ''} baths` : null,
                    s.yearBuilt ? `built ${s.yearBuilt}` : null,
                    s.lotSqft != null ? `${formatNumber(s.lotSqft)} sq ft lot` : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              </div>
              <a href={s.recordUrl} target="_blank" rel="noreferrer" className="inline-flex shrink-0 items-center gap-1 self-start text-xs font-medium text-brand-800 hover:underline">
                Parcel {s.mapNumber}
                <ExternalLink className="size-3" aria-hidden />
                <span className="sr-only"> (county record, opens in a new tab)</span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
