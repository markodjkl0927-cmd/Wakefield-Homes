import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { ArrowUp, Bot, Loader2, MessageSquarePlus, RotateCcw, Sparkles, Square } from 'lucide-react'
import { AGENT_LIMITS } from '@/lib/county/agentProtocol'
import { cn } from '@/lib/cn'
import { Alert, Button, Card, CardHeader } from '@/components/ui'
import { AgentMarkdown, AgentSources } from './AgentAnswer'
import { useCmaAgent, type AgentTurn } from './useCmaAgent'

function listZips(zips: readonly string[]): string {
  return zips.length < 2 ? (zips[0] ?? '') : `${zips.slice(0, -1).join(', ')} and ${zips[zips.length - 1]}`
}

function suggestionsFor(zips: string[]): string[] {
  const first = zips[0] ?? '22308'
  return [
    `Estimate the value of a new 4-bedroom, 3,500 sq ft detached home in ${first}.`,
    'Which detached homes built since 2015 sold here in the last 12 months, and at what price per sq ft?',
    zips.length > 1 ? `Compare price per sq ft for detached homes in ${listZips(zips)} over the last 12 months.` : 'How have detached home prices here changed over the last 2 years?',
  ]
}

/**
 * The CMA agent: questions in plain English, answered from Fairfax County's records in the selected ZIP codes,
 * with every property cited and linked to the county's record.
 */
export function CmaAgentPanel({ zips }: { zips: string[] }) {
  const agent = useCmaAgent()
  const [draft, setDraft] = useState('')
  const inputId = useId()
  const hintId = useId()
  const logRef = useRef<HTMLDivElement>(null)
  const canAsk = agent.service === 'ready' && zips.length > 0 && !agent.running
  const last = agent.turns[agent.turns.length - 1]

  // Keep the newest answer in view while it streams in (only inside the panel's own scroll area).
  useEffect(() => {
    const log = logRef.current
    if (!log || log.scrollHeight <= log.clientHeight) return
    if (log.scrollHeight - log.scrollTop - log.clientHeight < 160) log.scrollTop = log.scrollHeight
  }, [last?.answer, last?.state, agent.activity])

  const send = (question: string) => {
    if (!canAsk || !question.trim()) return
    void agent.ask(question, zips)
    setDraft('')
  }
  const onSubmit = (e: FormEvent) => {
    e.preventDefault()
    send(draft)
  }
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      send(draft)
    }
  }

  return (
    <Card>
      <CardHeader
        title={
          <span className="inline-flex items-center gap-2">
            CMA agent
            <span className="rounded-full bg-lavender-100 px-2 py-0.5 text-xs font-semibold text-[#3f43a8]">AI</span>
          </span>
        }
        description={
          zips.length > 0
            ? `Ask for comparable sales, market figures or a price estimate. It works only from Fairfax County’s records in ${listZips(zips)}, and links every home it names to the county’s record.`
            : 'Search at least one Fairfax County ZIP code above, then ask for comparable sales, market figures or a price estimate.'
        }
        icon={<Sparkles className="size-[18px]" aria-hidden />}
        action={
          agent.turns.length > 0 ? (
            <Button variant="ghost" size="sm" onClick={agent.clear} leftIcon={<MessageSquarePlus className="size-4" aria-hidden />}>
              New conversation
            </Button>
          ) : undefined
        }
      />

      <div className="space-y-4 px-5 py-5 sm:px-6">
        {agent.service === 'not-configured' && (
          <Alert tone="info" title="The AI agent is built in and ready to switch on">
            It needs an OpenAI API key on the server: add <code className="rounded bg-white/70 px-1 font-mono text-xs">OPENAI_API_KEY</code> to the Vercel project’s environment variables
            (or to <code className="rounded bg-white/70 px-1 font-mono text-xs">.env.local</code> for local development) and redeploy. The ZIP code search below works without it.
          </Alert>
        )}
        {agent.service === 'unavailable' && (
          <Alert tone="warning" title="The AI agent isn’t available in this build">
            It runs as a server function, which this copy of the site doesn’t have. Use <code className="rounded bg-white/70 px-1 font-mono text-xs">npm run dev</code> or the Vercel
            deployment. The ZIP code search below still works.
          </Alert>
        )}

        {agent.turns.length > 0 && (
          <div ref={logRef} role="log" aria-label="Conversation with the CMA agent" className="scrollbar-thin max-h-[42rem] space-y-6 overflow-y-auto pr-1">
            {agent.turns.map((turn) => (
              <Turn
                key={turn.id}
                turn={turn}
                sources={agent.sources}
                activity={turn.state === 'running' ? agent.activity : null}
                onRetry={turn === last && (turn.state === 'error' || turn.state === 'stopped') && canAsk ? () => send(turn.question) : undefined}
              />
            ))}
          </div>
        )}

        {agent.turns.length === 0 && agent.service === 'ready' && zips.length > 0 && (
          <div>
            <p className="text-xs font-semibold tracking-wide text-ink-500 uppercase">Try asking</p>
            <ul className="mt-2 flex flex-col gap-2 lg:flex-row lg:flex-wrap">
              {suggestionsFor(zips).map((s) => (
                <li key={s} className="lg:max-w-[calc(50%-0.25rem)]">
                  <button
                    type="button"
                    onClick={() => send(s)}
                    className="w-full rounded-xl bg-white px-3.5 py-2.5 text-left text-sm text-ink-700 ring-1 ring-ink-200 ring-inset transition-colors hover:bg-brand-50/60 hover:ring-brand-200 disabled:opacity-60"
                  >
                    {s}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        <form onSubmit={onSubmit} className="space-y-2">
          <label htmlFor={inputId} className="sr-only">
            Ask the CMA agent
          </label>
          <div className={cn('flex items-end gap-2 rounded-xl bg-white p-2 ring-1 ring-ink-200 ring-inset focus-within:ring-2 focus-within:ring-brand-500', !canAsk && agent.service !== 'ready' && 'bg-ink-50')}>
            <textarea
              id={inputId}
              rows={2}
              value={draft}
              maxLength={AGENT_LIMITS.maxQuestionChars}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={onKeyDown}
              disabled={agent.service !== 'ready' || zips.length === 0}
              aria-describedby={hintId}
              placeholder={agent.service === 'ready' ? 'Ask about sales, prices per sq ft, or a home’s likely value…' : 'The agent is switched off'}
              className="min-h-11 flex-1 resize-none border-0 bg-transparent px-2 py-1.5 text-sm leading-6 text-ink-900 placeholder:text-ink-500 focus:outline-none disabled:cursor-not-allowed"
            />
            {agent.running ? (
              <Button type="button" variant="secondary" size="icon" onClick={agent.stop} aria-label="Stop the answer">
                <Square className="size-4 fill-current" aria-hidden />
              </Button>
            ) : (
              <Button type="submit" size="icon" disabled={!canAsk || !draft.trim()} aria-label="Send the question">
                <ArrowUp className="size-4" aria-hidden />
              </Button>
            )}
          </div>
          <p id={hintId} className="text-xs text-ink-500">
            <span className="max-sm:hidden">Enter sends, Shift+Enter starts a new line. </span>Answers come only from the county’s records and can contain mistakes, so check the cited records
            before quoting a price.
          </p>
        </form>
      </div>
    </Card>
  )
}

function Turn({ turn, sources, activity, onRetry }: { turn: AgentTurn; sources: ReturnType<typeof useCmaAgent>['sources']; activity: string | null; onRetry?: () => void }) {
  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <p className="max-w-[85%] rounded-2xl rounded-br-md bg-brand-50 px-4 py-2.5 text-sm whitespace-pre-wrap text-brand-950 ring-1 ring-brand-100 ring-inset">
          <span className="sr-only">You asked: </span>
          {turn.question}
        </p>
      </div>
      <div className="flex gap-3">
        <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-lavender-100 text-[#3f43a8]" aria-hidden>
          <Bot className="size-4" />
        </span>
        <div className="min-w-0 flex-1 space-y-3">
          <span className="sr-only">The agent answered:</span>
          {turn.answer ? <AgentMarkdown text={turn.answer} sources={sources} /> : null}
          {turn.state === 'running' && (
            <p className="inline-flex items-center gap-2 text-sm text-ink-500" role="status">
              <Loader2 className="size-4 animate-spin" aria-hidden />
              {activity ?? 'Working…'}
            </p>
          )}
          {turn.state === 'done' && <AgentSources sources={turn.sources} />}
          {turn.state === 'stopped' && (
            <p className="flex flex-wrap items-center gap-2 text-sm text-ink-500">
              Stopped.
              {onRetry && (
                <Button variant="link" size="sm" onClick={onRetry} leftIcon={<RotateCcw className="size-3.5" aria-hidden />}>
                  Ask again
                </Button>
              )}
            </p>
          )}
          {turn.state === 'error' && (
            <Alert
              tone="danger"
              title="The agent couldn’t answer"
              action={
                onRetry ? (
                  <Button variant="secondary" size="sm" onClick={onRetry} leftIcon={<RotateCcw className="size-4" aria-hidden />}>
                    Try again
                  </Button>
                ) : undefined
              }
            >
              {turn.error}
            </Alert>
          )}
          <p className="text-xs text-ink-500">Limited to {turn.zips.join(', ')}</p>
        </div>
      </div>
    </div>
  )
}
