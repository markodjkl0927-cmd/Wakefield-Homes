import { fileURLToPath, URL } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { defineConfig, loadEnv, type Plugin, type ViteDevServer } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

/** Server-side settings read from .env / .env.local in development. Never give these a VITE_ prefix. */
const SERVER_ENV = ['OPENAI_API_KEY', 'OPENAI_MODEL', 'OPENAI_BASE_URL'] as const

type AgentModule = { GET: () => Response; POST: (request: Request) => Promise<Response> }

/**
 * Serves the CMA agent function (api/cma-agent.ts) during `npm run dev`, the way Vercel serves it in
 * production, so the OpenAI key stays on the server in both.
 */
function cmaAgentApi(): Plugin {
  async function handle(server: ViteDevServer, req: IncomingMessage & { originalUrl?: string }, res: ServerResponse) {
    try {
      const mod = (await server.ssrLoadModule('/api/cma-agent.ts')) as AgentModule
      const method = req.method ?? 'GET'
      const chunks: Buffer[] = []
      if (method === 'POST') for await (const chunk of req) chunks.push(chunk as Buffer)
      const controller = new AbortController()
      res.on('close', () => controller.abort())
      const headers = new Headers()
      for (const [key, value] of Object.entries(req.headers)) if (value != null) headers.set(key, Array.isArray(value) ? value.join(', ') : value)
      const request = new Request(new URL(req.originalUrl ?? req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`), {
        method,
        headers,
        body: chunks.length ? Buffer.concat(chunks) : undefined,
        signal: controller.signal,
      })
      const response = method === 'GET' ? mod.GET() : method === 'POST' ? await mod.POST(request) : new Response(null, { status: 405, headers: { allow: 'GET, POST' } })
      res.statusCode = response.status
      response.headers.forEach((value, key) => res.setHeader(key, value))
      if (!response.body) {
        res.end()
        return
      }
      res.flushHeaders()
      const reader = response.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        res.write(value)
      }
      res.end()
    } catch (err) {
      server.config.logger.error(`[cma-agent] ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
      if (!res.headersSent) {
        res.statusCode = 500
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ error: 'The CMA agent failed to start. See the dev server log.' }))
      } else res.end()
    }
  }

  return {
    name: 'wakefield:cma-agent-api',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/api/cma-agent', (req, res) => {
        void handle(server, req, res)
      })
    },
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  for (const key of SERVER_ENV) if (env[key] && !process.env[key]) process.env[key] = env[key]

  return {
    plugins: [react(), tailwindcss(), cmaAgentApi()],
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
    },
    build: {
      chunkSizeWarningLimit: 1600,
    },
  }
})
