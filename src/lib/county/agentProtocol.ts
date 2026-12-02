/**
 * What the Market analysis page and the CMA agent function (api/cma-agent.ts) send each other.
 * Shared by the browser and the server, so: no browser-only or Node-only APIs and no `@/` imports.
 */
import type { PropertyType } from './records.js'

export const AGENT_ENDPOINT = '/api/cma-agent'

export const AGENT_LIMITS = {
  /** Messages per request, counting the new question (older ones are dropped by the page). */
  maxMessages: 12,
  maxQuestionChars: 2000,
  maxAnswerChars: 16_000,
  maxZips: 6,
} as const

export interface AgentChatMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface AgentRequestBody {
  /** The conversation so far, ending with the new question. Answers are sent back as their text only. */
  messages: AgentChatMessage[]
  /** The ZIP codes the agent may search: the page's ZIP filter. */
  zipCodes: string[]
}

/** GET /api/cma-agent */
export interface AgentStatus {
  configured: boolean
  model: string
}

/** A property the answer cites, for the source list and the citation links. */
export interface AgentSource {
  /** parcelKey(): the parcel ID without spaces. */
  key: string
  /** The county's parcel ID exactly as stored (needed for the county's record link). */
  parcelId: string
  /** "1022 03 0082A" */
  mapNumber: string
  address: string | null
  zip: string | null
  recordUrl: string
  /** The sale the agent used, or the latest market sale on record. */
  sale: { date: string; price: number; pending: boolean } | null
  sqft: number | null
  pricePerSqft: number | null
  beds: number | null
  fullBaths: number | null
  halfBaths: number | null
  yearBuilt: number | null
  style: string | null
  propertyType: PropertyType
  lotSqft: number | null
}

/** Newline-delimited JSON events streamed back by POST /api/cma-agent. */
export type AgentEvent =
  /** What the agent is doing, e.g. "Searching sales in 22308 and 22309…". */
  | { type: 'status'; text: string }
  /** More of the answer. */
  | { type: 'text'; text: string }
  /** The answer so far is replaced (text the model wrote before turning to a tool is withdrawn, or corrected). */
  | { type: 'replace'; text: string }
  | { type: 'sources'; sources: AgentSource[] }
  | { type: 'done' }
  | { type: 'error'; message: string }
  /** Keeps the connection open while the agent thinks. */
  | { type: 'ping' }

const PARCEL_ID = /^\d{4}(?: [0-9A-Z]{1,8}){1,3}$/

/**
 * Splits a bracketed citation such as "[1022 03 0082A]" or "[parcels 1022 03 0082A; 1103 15 0005]" into parcel
 * IDs (single-spaced). Null when the brackets hold anything else.
 */
export function parseCitation(inner: string): string[] | null {
  const parts = inner
    .replace(/^\s*parcels?\s*(?:id\s*)?[:#]?\s*/i, '')
    .split(/\s*[;,]\s*/)
    .map((p) => p.replace(/\s+/g, ' ').trim().toUpperCase())
    .filter(Boolean)
  return parts.length > 0 && parts.every((p) => PARCEL_ID.test(p)) ? parts : null
}

/** Bracketed groups in a text, with the parcel IDs each one cites. */
export const CITATION_GROUP = /\[([^\][\n]{6,120})\]/g

/** Parcels cited in an answer, in order of first appearance: the ID as written (single-spaced) and its key (no spaces). */
export function citedParcels(text: string): { id: string; key: string }[] {
  const cited: { id: string; key: string }[] = []
  for (const match of text.matchAll(CITATION_GROUP)) {
    for (const id of parseCitation(match[1]) ?? []) {
      const key = id.replace(/ /g, '')
      if (!cited.some((c) => c.key === key)) cited.push({ id, key })
    }
  }
  return cited
}
