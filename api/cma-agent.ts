/**
 * CMA agent endpoint (a Vercel Function; in local dev, vite.config.ts serves it at the same path).
 *
 *   GET  /api/cma-agent  → { configured, model }   whether OPENAI_API_KEY is set (never the key itself)
 *   POST /api/cma-agent  → newline-delimited JSON events (see src/lib/county/agentProtocol.ts)
 *
 * The prototype has no real sign-in on the server, so the endpoint is open to anyone who finds it: questions are
 * size-limited, rate-limited per IP address (best effort, per server instance), and every answer is capped in
 * model turns and time. Set a monthly budget on the OpenAI project as well.
 */
import { agentConfigured, agentModel, describeAgentError, parseAgentRequest, runCmaAgent } from '../server/cmaAgent.js'
import type { AgentEvent, AgentStatus } from '../src/lib/county/agentProtocol.js'

const RATE_WINDOW_MS = 10 * 60 * 1000
const RATE_MAX = 20
const recent = new Map<string, number[]>()

function allow(ip: string): boolean {
  const now = Date.now()
  const times = (recent.get(ip) ?? []).filter((t) => now - t < RATE_WINDOW_MS)
  if (times.length >= RATE_MAX) {
    recent.set(ip, times)
    return false
  }
  times.push(now)
  recent.set(ip, times)
  if (recent.size > 5000) recent.clear()
  return true
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })

export function GET(): Response {
  const status: AgentStatus = { configured: agentConfigured(), model: agentModel() }
  return json(status)
}

export async function POST(request: Request): Promise<Response> {
  if (!agentConfigured()) return json({ error: 'The CMA agent is not switched on: OPENAI_API_KEY is not set.' }, 503)
  const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || request.headers.get('x-real-ip') || 'local'
  if (!allow(ip)) return json({ error: 'Too many questions in a short time. Try again in a few minutes.' }, 429)

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return json({ error: 'Send the question as JSON.' }, 400)
  }
  const parsed = parseAgentRequest(body)
  if (!parsed.ok) return json({ error: parsed.error }, 400)

  const encoder = new TextEncoder()
  const abort = new AbortController()
  request.signal?.addEventListener('abort', () => abort.abort(), { once: true })
  let ping: ReturnType<typeof setInterval> | undefined

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let open = true
      const emit = (event: AgentEvent) => {
        if (!open) return
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`))
        } catch {
          open = false
        }
      }
      // Some proxies close a silent connection; the agent can think for a while between events.
      ping = setInterval(() => emit({ type: 'ping' }), 15_000)
      try {
        await runCmaAgent(parsed.value, emit, abort.signal)
      } catch (err) {
        if (!abort.signal.aborted) console.error('cma-agent failed', err)
        emit({ type: 'error', message: describeAgentError(err) })
      } finally {
        clearInterval(ping)
        open = false
        try {
          controller.close()
        } catch {
          // Already closed by a disconnected client.
        }
      }
    },
    cancel() {
      clearInterval(ping)
      abort.abort()
    },
  })

  return new Response(stream, {
    headers: {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      'x-accel-buffering': 'no',
    },
  })
}
