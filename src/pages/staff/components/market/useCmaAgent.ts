import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AGENT_ENDPOINT, AGENT_LIMITS, type AgentChatMessage, type AgentEvent, type AgentSource, type AgentStatus } from '@/lib/county/agentProtocol'
import { uid } from '@/lib/utils'

export interface AgentTurn {
  id: string
  question: string
  answer: string
  /** The ZIP codes the agent was limited to for this question. */
  zips: string[]
  sources: AgentSource[]
  state: 'running' | 'done' | 'stopped' | 'error'
  error?: string
}

/** Whether the server side of the agent can answer: checking, ready, no API key yet, or no function at all. */
export type AgentService = 'checking' | 'ready' | 'not-configured' | 'unavailable'

const STORAGE_KEY = 'wakefield.cma-agent.v1'
const MAX_KEPT_TURNS = 20

function loadTurns(): AgentTurn[] {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    const turns = raw ? (JSON.parse(raw) as AgentTurn[]) : []
    return Array.isArray(turns) ? turns.filter((t) => t && typeof t.question === 'string' && t.state !== 'running') : []
  } catch {
    return []
  }
}

function saveTurns(turns: AgentTurn[]) {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(turns.filter((t) => t.state !== 'running').slice(-MAX_KEPT_TURNS)))
  } catch {
    // Private mode or full storage: the conversation just won't survive a reload.
  }
}

/** Earlier questions and answers to send back with a new question (answers as text), newest last. */
function history(turns: AgentTurn[]): AgentChatMessage[] {
  const pairs = turns
    .filter((t) => t.state === 'done' && t.answer.trim())
    .slice(-Math.floor((AGENT_LIMITS.maxMessages - 1) / 2))
    .map((t): AgentChatMessage[] => [
      { role: 'user', content: t.question.slice(0, AGENT_LIMITS.maxQuestionChars) },
      { role: 'assistant', content: t.answer.slice(0, AGENT_LIMITS.maxAnswerChars) },
    ])
  return pairs.flat()
}

/**
 * The CMA agent conversation: asks /api/cma-agent, streams the answer in, keeps the conversation for the
 * browser session (sessionStorage), and can stop a running answer.
 */
export function useCmaAgent() {
  const [turns, setTurns] = useState<AgentTurn[]>(loadTurns)
  const [activity, setActivity] = useState<string | null>(null)
  const [service, setService] = useState<AgentService>('checking')
  const controllerRef = useRef<AbortController | null>(null)
  const running = turns.some((t) => t.state === 'running')

  useEffect(() => {
    let cancelled = false
    fetch(AGENT_ENDPOINT, { headers: { accept: 'application/json' } })
      .then(async (res) => {
        const type = res.headers.get('content-type') ?? ''
        if (!res.ok || !type.includes('application/json')) throw new Error('no agent function')
        const status = (await res.json()) as AgentStatus
        if (!cancelled) setService(status.configured ? 'ready' : 'not-configured')
      })
      .catch(() => {
        if (!cancelled) setService('unavailable')
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!running) saveTurns(turns)
  }, [turns, running])

  // Stop a running answer when the page goes away.
  useEffect(() => () => controllerRef.current?.abort(), [])

  const update = useCallback((id: string, change: (t: AgentTurn) => AgentTurn) => {
    setTurns((prev) => prev.map((t) => (t.id === id ? change(t) : t)))
  }, [])

  const ask = useCallback(
    async (question: string, zips: string[]) => {
      const text = question.trim().slice(0, AGENT_LIMITS.maxQuestionChars)
      if (!text || zips.length === 0 || controllerRef.current) return
      const id = uid('turn')
      const earlier = history(turns)
      const controller = new AbortController()
      controllerRef.current = controller
      setTurns((prev) => [...prev, { id, question: text, answer: '', zips, sources: [], state: 'running' }])
      setActivity('Sending the question…')

      // Text arrives in many small pieces: apply them once per frame.
      let pending = ''
      let frame = 0
      const flush = () => {
        frame = 0
        if (!pending) return
        const add = pending
        pending = ''
        update(id, (t) => ({ ...t, answer: t.answer + add }))
      }
      const handle = (event: AgentEvent) => {
        switch (event.type) {
          case 'status':
            setActivity(event.text)
            break
          case 'text':
            pending += event.text
            if (!frame) frame = requestAnimationFrame(flush)
            break
          case 'replace':
            pending = ''
            update(id, (t) => ({ ...t, answer: event.text }))
            break
          case 'sources':
            update(id, (t) => ({ ...t, sources: event.sources }))
            break
          case 'error':
            flush()
            update(id, (t) => ({ ...t, state: 'error', error: event.message }))
            break
          case 'done':
            flush()
            update(id, (t) => (t.state === 'running' ? { ...t, state: 'done' } : t))
            break
          case 'ping':
            break
        }
      }

      try {
        const res = await fetch(AGENT_ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ messages: [...earlier, { role: 'user', content: text }], zipCodes: zips }),
          signal: controller.signal,
        })
        if (!res.ok || !res.body) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null
          throw new Error(body?.error ?? `The agent answered ${res.status}.`)
        }
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let nl: number
          while ((nl = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, nl).trim()
            buffer = buffer.slice(nl + 1)
            if (line) handle(JSON.parse(line) as AgentEvent)
          }
        }
        if (frame) cancelAnimationFrame(frame)
        flush()
        // A stream that ends without "done" or "error" was cut off.
        update(id, (t) => (t.state === 'running' ? { ...t, state: 'error', error: 'The connection closed before the answer finished. Try again.' } : t))
      } catch (err) {
        if (frame) cancelAnimationFrame(frame)
        flush()
        if (controller.signal.aborted) update(id, (t) => ({ ...t, state: 'stopped' }))
        else update(id, (t) => ({ ...t, state: 'error', error: err instanceof Error && err.message !== 'Failed to fetch' ? err.message : "Couldn't reach the agent. Check the connection and try again." }))
      } finally {
        controllerRef.current = null
        setActivity(null)
      }
    },
    [turns, update],
  )

  const stop = useCallback(() => controllerRef.current?.abort(), [])

  const clear = useCallback(() => {
    controllerRef.current?.abort()
    setTurns([])
  }, [])

  /** Every source any answer in the conversation cited, by parcel key, for the citation links. */
  const sources = useMemo(() => {
    const map = new Map<string, AgentSource>()
    for (const t of turns) for (const s of t.sources) map.set(s.key, s)
    return map
  }, [turns])

  return { turns, sources, activity, running, service, ask, stop, clear }
}
