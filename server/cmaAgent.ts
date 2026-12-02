/**
 * The CMA agent: an OpenAI model with three tools over Fairfax County's public real-estate records, limited to the
 * ZIP codes staff selected. Runs on the server (api/cma-agent.ts on Vercel; a Vite middleware in local dev),
 * so the OpenAI API key never reaches the browser.
 *
 * It calls the Responses API statelessly (`store: false`): every request carries the conversation so far, and the
 * model's reasoning and tool calls go back unchanged between tool rounds. The loop is written out (rather than an
 * agents framework) because it streams its own events to the page and, near the time limit, makes the model answer
 * with what it has instead of searching again.
 *
 * Relative imports carry a `.js` extension: Vercel runs this as compiled ES modules.
 */
import OpenAI from 'openai'
import { toResponseInputItems } from 'openai/lib/responses/ResponseInputItems'
import {
  CountyDataError,
  ZIP_PATTERN,
  average,
  countyRecordUrl,
  filterSales,
  findAddresses,
  getProperty,
  isIsoDate,
  isoMonthsBefore,
  median,
  parcelKey,
  searchSales,
  summarizeSales,
  type CountyProperty,
  type CountySale,
  type PropertyType,
  type SalesResult,
} from '../src/lib/county/records.js'
import { AGENT_LIMITS, citedParcels, type AgentEvent, type AgentRequestBody, type AgentSource } from '../src/lib/county/agentProtocol.js'

type FunctionTool = OpenAI.Responses.FunctionTool
type FunctionCall = OpenAI.Responses.ResponseFunctionToolCall
type FunctionCallOutput = OpenAI.Responses.ResponseInputItem.FunctionCallOutput
type InputItem = OpenAI.Responses.ResponseInputItem
type ModelResponse = OpenAI.Responses.Response

/** OpenAI's suggested starting point for agents. OPENAI_MODEL overrides it (e.g. gpt-6.2-astra for harder questions). */
export const DEFAULT_MODEL = 'gpt-6.2-sol'
/** OpenAI's recommended setting for most work; "high" is more thorough but slower for a chat. */
const EFFORT = 'medium' as const
/** Per model request, reasoning included. OpenAI suggests leaving at least 25,000 tokens for reasoning and output. */
const MAX_OUTPUT_TOKENS = 32_000
/** Model requests per question (each tool round is one). */
const MAX_TURNS = 8
/** After this long, the next request must answer with what the agent has found. */
const ANSWER_BY_MS = 120_000
/** Stop for good before Vercel's default 300-second limit. */
const GIVE_UP_MS = 280_000

export function agentModel(): string {
  return process.env.OPENAI_MODEL?.trim() || DEFAULT_MODEL
}

export function agentConfigured(): boolean {
  return Boolean(process.env.OPENAI_API_KEY?.trim())
}

/* ------------------------------------------------------------------ */
/* Prompt and tools                                                     */
/* ------------------------------------------------------------------ */

const SYSTEM_PROMPT = `You are the CMA agent in Wakefield Homes' staff portal. Wakefield Homes builds new homes in Fairfax County, Virginia. Staff ask you for comparable sales, market figures and price estimates for comparative market analyses (CMAs).

Your data
- Your only source is Fairfax County's public real-estate records, read live through your tools: the Master Address Repository (addresses and ZIP codes), Real Estate Sales (recorded sale price and date, with the county's note on whether it was a valid market sale), Real Estate Dwelling (year built, bedrooms, bathrooms, style, above-grade living area, grade, condition, basement), Legal (lot size), Parcels (land use, zoning) and Assessed Values.
- You may only use properties in the ZIP codes staff selected; each request names them. The tools refuse other ZIP codes. If staff ask about another ZIP code, tell them to add it to the ZIP code filter first.
- Never invent a property, price or figure. Every number you give must come from tool results, or simple arithmetic on them. If the records can't answer something (asking prices, days on market, interior finishes, photos, anything from the MLS), say so plainly.
- The county's square footage is above-grade living area only; finished basements are not included. Say "per above-grade sq ft" where it matters.
- Sales marked pending have not been verified by the county yet. Flag them when you rely on them. Non-market transfers are already left out by the tools.
- The records have no owner names. Don't speculate about owners or other people.

How to work
- Use search_sales to find comparable sales. Match the subject's property type, size, age or condition and style. Start with the last 12 months and widen to 24 or 36 months only when there are too few good matches. Search again with different filters rather than settling for weak comparables.
- Use get_property for a specific address or parcel: the subject home, or a comparable's sale history and assessment.
- When you estimate a value, pick the comparables, then call estimate_value so the arithmetic is exact.
- Wakefield builds new homes. When the subject is new construction, give the most weight to homes built in roughly the last 10 years, and say how older comparables differ.
- If the question is missing something you need (for example the subject's size or type), make a sensible assumption, state it in one line, and answer.

How to answer
- Lead with a one or two sentence answer. Then a short markdown table of the comparables you relied on (address, sold, price, sq ft, $/sq ft, beds/baths, built), then the estimate or findings, then at most two short caveats. No headings unless the answer is long.
- Cite every property you mention with its parcel ID in square brackets right after the address, exactly as the tools give it, for example: 8069 Fairfax Rd [1022 03 0082A]. The app turns these into links to the county's record.
- Write prices in whole dollars ($1,250,000) and dates as Mon D, YYYY.`

const PROPERTY_TYPES: PropertyType[] = ['detached', 'townhouse', 'condo', 'other']
const SORTS = ['newest', 'price_high', 'price_low', 'price_per_sqft_high', 'closest_size'] as const
type Sort = (typeof SORTS)[number]

/** Strict-mode parameters: every field is listed as required, and optional ones accept null. */
function strictParameters(properties: Record<string, Record<string, unknown>>): Record<string, unknown> {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
}

const TOOLS: FunctionTool[] = [
  {
    type: 'function',
    name: 'search_sales',
    description:
      "Search recorded market sales in the selected ZIP codes, from Fairfax County's records. Returns matching sales with parcel ID, address, sale date and price, above-grade sq ft, price per sq ft, beds, baths, year built, style, property type, grade, condition, basement and lot size, plus summary statistics over all matches. Call it whenever you need comparable sales or market figures, and call it again with other filters to widen or narrow the search. Use null for any filter you don't need.",
    strict: true,
    parameters: strictParameters({
      zip_codes: { type: ['array', 'null'], items: { type: 'string' }, description: 'Some of the selected ZIP codes, or null for all of them.' },
      sold_after: { type: ['string', 'null'], description: 'First sale date, YYYY-MM-DD. Null means 12 months ago.' },
      sold_before: { type: ['string', 'null'], description: 'Last sale date, YYYY-MM-DD. Null means today.' },
      property_types: {
        type: ['array', 'null'],
        items: { type: 'string', enum: PROPERTY_TYPES },
        description: 'detached houses, townhouses (and other attached homes), condos, or other (land, mixed). Null means all.',
      },
      min_price: { type: ['number', 'null'] },
      max_price: { type: ['number', 'null'] },
      min_sqft: { type: ['number', 'null'], description: 'Minimum above-grade living area.' },
      max_sqft: { type: ['number', 'null'], description: 'Maximum above-grade living area.' },
      min_beds: { type: ['integer', 'null'] },
      built_after: { type: ['integer', 'null'], description: 'Earliest year built, e.g. 2015.' },
      built_before: { type: ['integer', 'null'], description: 'Latest year built.' },
      styles: { type: ['array', 'null'], items: { type: 'string' }, description: 'County style names, e.g. "2 Story", "1 Story", "2 1/2 Story", "Split Level 3-Levels".' },
      include_pending: { type: ['boolean', 'null'], description: 'Include the newest sales the county has not verified yet. Null means true.' },
      sort: { type: ['string', 'null'], enum: [...SORTS], description: 'Null means newest. closest_size needs target_sqft.' },
      target_sqft: { type: ['number', 'null'], description: "The subject's above-grade sq ft, for sort closest_size." },
      limit: { type: ['integer', 'null'], description: 'Sales to return, 1 to 60 (null means 25). The summary always covers every match.' },
    }),
  },
  {
    type: 'function',
    name: 'get_property',
    description:
      "Look up one property in the selected ZIP codes by parcel ID or street address: home details, lot, land use, zoning, current assessment and every recorded sale (with the county's note on each). Use it for the subject home staff ask about, or to check a comparable. Give one of parcel_id or address and null for the other.",
    strict: true,
    parameters: strictParameters({
      parcel_id: { type: ['string', 'null'], description: 'Parcel ID, e.g. "1022 03 0082A".' },
      address: { type: ['string', 'null'], description: 'Street address, e.g. "8069 Fairfax Rd".' },
    }),
  },
  {
    type: 'function',
    name: 'estimate_value',
    description:
      "Estimate a subject home's value from comparable sales you chose: their price per above-grade sq ft (median, average, low, high) times the subject's above-grade sq ft, with an optional overall adjustment. Use it for every value estimate so the arithmetic is exact.",
    strict: true,
    parameters: strictParameters({
      comparable_parcel_ids: { type: 'array', items: { type: 'string' }, description: 'Parcel IDs of the comparable sales, usually 3 to 12.' },
      subject_sqft: { type: 'number', description: "The subject home's above-grade living area." },
      adjustment_percent: { type: ['number', 'null'], description: 'Overall adjustment in percent, e.g. 5 for +5% (new construction) or -3. Null for none.' },
    }),
  },
]

/* ------------------------------------------------------------------ */
/* Request validation                                                   */
/* ------------------------------------------------------------------ */

export function parseAgentRequest(body: unknown): { ok: true; value: AgentRequestBody } | { ok: false; error: string } {
  if (!body || typeof body !== 'object') return { ok: false, error: 'Send a JSON body with messages and zipCodes.' }
  const { messages, zipCodes } = body as Record<string, unknown>
  if (!Array.isArray(zipCodes) || zipCodes.length === 0 || zipCodes.length > AGENT_LIMITS.maxZips || !zipCodes.every((z) => typeof z === 'string' && ZIP_PATTERN.test(z))) {
    return { ok: false, error: `Choose between 1 and ${AGENT_LIMITS.maxZips} five-digit ZIP codes.` }
  }
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > AGENT_LIMITS.maxMessages) return { ok: false, error: 'The conversation is empty or too long.' }
  const clean: AgentRequestBody['messages'] = []
  for (const [i, m] of messages.entries()) {
    const role = (m as Record<string, unknown> | null)?.role
    const content = (m as Record<string, unknown> | null)?.content
    const expected = i % 2 === 0 ? 'user' : 'assistant'
    if (role !== expected || typeof content !== 'string' || !content.trim()) return { ok: false, error: 'The conversation must alternate questions and answers, starting and ending with a question.' }
    const limit = role === 'user' ? AGENT_LIMITS.maxQuestionChars : AGENT_LIMITS.maxAnswerChars
    if (content.length > limit) return { ok: false, error: role === 'user' ? `Keep questions under ${AGENT_LIMITS.maxQuestionChars} characters.` : 'An earlier answer is too long to send back.' }
    clean.push({ role: expected, content })
  }
  if (clean[clean.length - 1].role !== 'user') return { ok: false, error: 'The conversation must end with a question.' }
  return { ok: true, value: { messages: clean, zipCodes: [...new Set(zipCodes as string[])] } }
}

/* ------------------------------------------------------------------ */
/* Tool inputs (strict mode keeps the model to the schemas; these      */
/* checks cover ranges and formats the schemas can't express)          */
/* ------------------------------------------------------------------ */

type Checked<T> = { ok: true; value: T } | { ok: false; problems: string[] }

function readNumber(input: Record<string, unknown>, key: string, problems: string[], min: number, max: number): number | undefined {
  const v = input[key]
  if (v == null) return undefined
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    problems.push(`${key} must be a number`)
    return undefined
  }
  if (v < min || v > max) problems.push(`${key} must be between ${min} and ${max}`)
  return v
}

function readStrings(input: Record<string, unknown>, key: string, problems: string[], max = 20): string[] | undefined {
  const v = input[key]
  if (v == null) return undefined
  if (!Array.isArray(v) || !v.every((s) => typeof s === 'string') || v.length > max) {
    problems.push(`${key} must be a list of up to ${max} strings`)
    return undefined
  }
  return v as string[]
}

function readDate(input: Record<string, unknown>, key: string, problems: string[]): string | undefined {
  const v = input[key]
  if (v == null) return undefined
  if (!isIsoDate(v)) {
    problems.push(`${key} must be a date as YYYY-MM-DD`)
    return undefined
  }
  return v
}

function unknownKeys(input: Record<string, unknown>, allowed: readonly string[], problems: string[]) {
  for (const key of Object.keys(input)) if (!allowed.includes(key)) problems.push(`unknown field ${key}`)
}

interface SearchInput {
  zips?: string[]
  soldAfter?: string
  soldBefore?: string
  propertyTypes?: PropertyType[]
  minPrice?: number
  maxPrice?: number
  minSqft?: number
  maxSqft?: number
  minBeds?: number
  builtAfter?: number
  builtBefore?: number
  styles?: string[]
  includePending: boolean
  sort: Sort
  targetSqft?: number
  limit: number
}

function checkSearchInput(raw: unknown): Checked<SearchInput> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, problems: ['input must be an object'] }
  const input = raw as Record<string, unknown>
  const problems: string[] = []
  unknownKeys(input, ['zip_codes', 'sold_after', 'sold_before', 'property_types', 'min_price', 'max_price', 'min_sqft', 'max_sqft', 'min_beds', 'built_after', 'built_before', 'styles', 'include_pending', 'sort', 'target_sqft', 'limit'], problems)
  const zips = readStrings(input, 'zip_codes', problems, AGENT_LIMITS.maxZips)
  if (zips && !zips.every((z) => ZIP_PATTERN.test(z))) problems.push('zip_codes must be five-digit ZIP codes')
  const propertyTypes = readStrings(input, 'property_types', problems, 4)
  if (propertyTypes && !propertyTypes.every((t) => (PROPERTY_TYPES as string[]).includes(t))) problems.push(`property_types must be among ${PROPERTY_TYPES.join(', ')}`)
  const sort = input.sort ?? 'newest'
  if (typeof sort !== 'string' || !(SORTS as readonly string[]).includes(sort)) problems.push(`sort must be one of ${SORTS.join(', ')}`)
  const includePending = input.include_pending ?? true
  if (typeof includePending !== 'boolean') problems.push('include_pending must be true or false')
  const value: SearchInput = {
    zips: zips?.length ? zips : undefined,
    soldAfter: readDate(input, 'sold_after', problems),
    soldBefore: readDate(input, 'sold_before', problems),
    propertyTypes: propertyTypes?.length ? (propertyTypes as PropertyType[]) : undefined,
    minPrice: readNumber(input, 'min_price', problems, 0, 1e9),
    maxPrice: readNumber(input, 'max_price', problems, 0, 1e9),
    minSqft: readNumber(input, 'min_sqft', problems, 0, 100_000),
    maxSqft: readNumber(input, 'max_sqft', problems, 0, 100_000),
    minBeds: readNumber(input, 'min_beds', problems, 0, 20),
    builtAfter: readNumber(input, 'built_after', problems, 1700, 2100),
    builtBefore: readNumber(input, 'built_before', problems, 1700, 2100),
    styles: readStrings(input, 'styles', problems),
    includePending: includePending === true,
    sort: sort as Sort,
    targetSqft: readNumber(input, 'target_sqft', problems, 100, 100_000),
    limit: Math.round(readNumber(input, 'limit', problems, 1, 60) ?? 25),
  }
  return problems.length ? { ok: false, problems } : { ok: true, value }
}

function checkPropertyInput(raw: unknown): Checked<{ parcelId?: string; address?: string }> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, problems: ['input must be an object'] }
  const input = raw as Record<string, unknown>
  const problems: string[] = []
  unknownKeys(input, ['parcel_id', 'address'], problems)
  const parcelId = typeof input.parcel_id === 'string' && input.parcel_id.trim() ? input.parcel_id.trim().slice(0, 40) : undefined
  const address = typeof input.address === 'string' && input.address.trim() ? input.address.trim().slice(0, 120) : undefined
  if (!parcelId && !address) problems.push('give parcel_id or address')
  return problems.length ? { ok: false, problems } : { ok: true, value: { parcelId, address } }
}

function checkEstimateInput(raw: unknown): Checked<{ ids: string[]; subjectSqft: number; adjustment: number }> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, problems: ['input must be an object'] }
  const input = raw as Record<string, unknown>
  const problems: string[] = []
  unknownKeys(input, ['comparable_parcel_ids', 'subject_sqft', 'adjustment_percent'], problems)
  const ids = readStrings(input, 'comparable_parcel_ids', problems, 30)
  if (!ids?.length) problems.push('comparable_parcel_ids needs at least one parcel ID')
  const subjectSqft = readNumber(input, 'subject_sqft', problems, 200, 30_000)
  if (subjectSqft == null) problems.push('subject_sqft is required')
  const adjustment = readNumber(input, 'adjustment_percent', problems, -50, 50) ?? 0
  return problems.length ? { ok: false, problems } : { ok: true, value: { ids: ids!, subjectSqft: subjectSqft!, adjustment } }
}

/* ------------------------------------------------------------------ */
/* Tool runs                                                            */
/* ------------------------------------------------------------------ */

function bathsText(full: number | null, half: number | null): string | null {
  if (full == null) return null
  return half ? `${full} full, ${half} half` : `${full} full`
}

/** Drops empty fields so tool results stay small. */
function compact<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== null && v !== undefined && v !== false && v !== '')) as Partial<T>
}

function listZips(zips: readonly string[]): string {
  return zips.length < 2 ? (zips[0] ?? '') : `${zips.slice(0, -1).join(', ')} and ${zips[zips.length - 1]}`
}

const MARKET_NOTES = new Set(['Valid and verified sale', 'Pending verification'])

function sourceFromSale(s: CountySale): AgentSource {
  return {
    key: parcelKey(s.parcelId),
    parcelId: s.parcelId,
    mapNumber: s.mapNumber,
    address: s.address,
    zip: s.zip,
    recordUrl: countyRecordUrl(s.parcelId),
    sale: { date: s.saleDate, price: s.price, pending: s.pending },
    sqft: s.sqft,
    pricePerSqft: s.pricePerSqft,
    beds: s.beds,
    fullBaths: s.fullBaths,
    halfBaths: s.halfBaths,
    yearBuilt: s.yearBuilt,
    style: s.style,
    propertyType: s.propertyType,
    lotSqft: s.lotSqft,
  }
}

function sourceFromProperty(p: CountyProperty): AgentSource {
  const last = p.sales.find((s) => s.price > 0 && MARKET_NOTES.has(s.note))
  return {
    key: parcelKey(p.parcelId),
    parcelId: p.parcelId,
    mapNumber: p.mapNumber,
    address: p.address,
    zip: p.zip,
    recordUrl: countyRecordUrl(p.parcelId),
    sale: last ? { date: last.date, price: last.price, pending: last.note === 'Pending verification' } : null,
    sqft: p.sqft,
    pricePerSqft: last && p.sqft ? Math.round(last.price / p.sqft) : null,
    beds: p.beds,
    fullBaths: p.fullBaths,
    halfBaths: p.halfBaths,
    yearBuilt: p.yearBuilt,
    style: p.style,
    propertyType: p.propertyType,
    lotSqft: p.lotSqft,
  }
}

/** A tool call the model can correct: its message (and details) go back to the model as the tool's output. */
class ToolInputError extends Error {
  constructor(
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message)
  }
}

function parseArguments(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    throw new ToolInputError('The arguments were not valid JSON.', { INVALID_JSON: raw.slice(0, 500) })
  }
}

class ToolRunner {
  /** Properties the tools returned in this request, by parcelKey(). */
  readonly known = new Map<string, AgentSource>()
  private readonly searches = new Map<string, Promise<SalesResult>>()

  constructor(
    private readonly zips: string[],
    private readonly today: string,
    private readonly emit: (event: AgentEvent) => void,
    private readonly signal: AbortSignal,
  ) {}

  async run(call: FunctionCall): Promise<FunctionCallOutput> {
    let output: unknown
    try {
      output = await this.dispatch(call.name, parseArguments(call.arguments))
    } catch (err) {
      if (this.signal.aborted) throw err
      if (err instanceof ToolInputError) output = { error: err.message, ...err.details }
      else if (err instanceof CountyDataError) output = { error: err.message }
      else {
        console.error('cma-agent tool error', call.name, err)
        output = { error: 'The tool failed unexpectedly.' }
      }
    }
    return { type: 'function_call_output', call_id: call.call_id, output: JSON.stringify(output) }
  }

  private dispatch(name: string, input: unknown): Promise<unknown> {
    switch (name) {
      case 'search_sales':
        return this.searchSales(input)
      case 'get_property':
        return this.getProperty(input)
      case 'estimate_value':
        return this.estimateValue(input)
      default:
        throw new ToolInputError(`There is no tool named ${name}.`)
    }
  }

  private allowedZips(zips: string[] | undefined): string[] {
    const wanted = zips?.length ? [...new Set(zips)] : this.zips
    const outside = wanted.filter((z) => !this.zips.includes(z))
    if (outside.length) {
      throw new ToolInputError(`Only the ZIP codes selected in the filter can be searched (${listZips(this.zips)}). ${listZips(outside)} would need to be added to the filter by staff.`)
    }
    return wanted
  }

  private search(zips: string[], from: string, to: string): Promise<SalesResult> {
    const key = `${[...zips].sort().join(',')}|${from}|${to}`
    let pending = this.searches.get(key)
    if (!pending) {
      pending = searchSales({ zips, from, to, includePending: true }, { signal: this.signal })
      this.searches.set(key, pending)
    }
    return pending
  }

  private async searchSales(raw: unknown) {
    const checked = checkSearchInput(raw)
    if (!checked.ok) throw new ToolInputError('The search input was invalid.', { INVALID_INPUT: raw, problems: checked.problems })
    const input = checked.value
    const zips = this.allowedZips(input.zips)
    const to = input.soldBefore && input.soldBefore < this.today ? input.soldBefore : this.today
    const earliest = isoMonthsBefore(this.today, 120)
    const from = input.soldAfter ? (input.soldAfter < earliest ? earliest : input.soldAfter) : isoMonthsBefore(this.today, 12)
    if (from > to) throw new ToolInputError('sold_after is later than sold_before.')
    this.emit({ type: 'status', text: `Searching recorded sales in ${listZips(zips)}…` })

    const result = await this.search(zips, from, to)
    let matches = filterSales(result.sales, {
      propertyTypes: input.propertyTypes,
      minPrice: input.minPrice,
      maxPrice: input.maxPrice,
      minSqft: input.minSqft,
      maxSqft: input.maxSqft,
      minBeds: input.minBeds,
      builtFrom: input.builtAfter,
      builtTo: input.builtBefore,
      styles: input.styles,
      verifiedOnly: !input.includePending,
    })
    const target = input.targetSqft
    const sorters: Record<Sort, (a: CountySale, b: CountySale) => number> = {
      newest: (a, b) => (a.saleDate < b.saleDate ? 1 : a.saleDate > b.saleDate ? -1 : 0),
      price_high: (a, b) => b.price - a.price,
      price_low: (a, b) => a.price - b.price,
      price_per_sqft_high: (a, b) => (b.pricePerSqft ?? -1) - (a.pricePerSqft ?? -1),
      closest_size: (a, b) => (target == null ? 0 : Math.abs((a.sqft ?? 1e9) - target) - Math.abs((b.sqft ?? 1e9) - target)),
    }
    matches = [...matches].sort(sorters[input.sort])
    const shown = matches.slice(0, input.limit)
    for (const s of shown) {
      const key = parcelKey(s.parcelId)
      const known = this.known.get(key)
      if (!known?.sale || known.sale.date <= s.saleDate) this.known.set(key, sourceFromSale(s))
    }
    const summary = summarizeSales(matches)
    return compact({
      zip_codes: zips,
      unknown_zip_codes: result.unknownZips.length ? result.unknownZips : undefined,
      sold_between: { from, to },
      matches: matches.length,
      returned: shown.length,
      non_market_transfers_left_out: result.excluded,
      summary: summary
        ? compact({
            median_price: summary.medianPrice,
            average_price: summary.averagePrice,
            lowest_price: summary.minPrice,
            highest_price: summary.maxPrice,
            median_price_per_sqft: summary.medianPricePerSqft,
            average_price_per_sqft: summary.averagePricePerSqft,
            lowest_price_per_sqft: summary.minPricePerSqft,
            highest_price_per_sqft: summary.maxPricePerSqft,
            median_sqft: summary.medianSqft,
          })
        : undefined,
      sales: shown.map((s) =>
        compact({
          parcel_id: s.mapNumber,
          address: s.address,
          zip: s.zip,
          subdivision: s.subdivision,
          sold: s.saleDate,
          price: s.price,
          pending_verification: s.pending,
          sqft: s.sqft,
          price_per_sqft: s.pricePerSqft,
          beds: s.beds,
          baths: bathsText(s.fullBaths, s.halfBaths),
          year_built: s.yearBuilt,
          effective_year_after_remodel: s.effectiveYear,
          style: s.style,
          type: s.propertyType,
          grade: s.grade,
          condition: s.condition,
          basement: s.basement,
          lot_sqft: s.lotSqft,
        }),
      ),
    })
  }

  private async lookUp(parcelId: string): Promise<CountyProperty> {
    const property = await getProperty(parcelId, this.signal)
    if (!property) throw new ToolInputError(`No parcel ${parcelId} in Fairfax County's records.`)
    if (!property.zip || !this.zips.includes(property.zip)) {
      throw new ToolInputError(`${property.address ?? `Parcel ${property.mapNumber}`} is in ZIP code ${property.zip ?? 'unknown'}, outside the selected ZIP codes (${listZips(this.zips)}).`)
    }
    this.known.set(parcelKey(property.parcelId), sourceFromProperty(property))
    return property
  }

  private async getProperty(raw: unknown) {
    const checked = checkPropertyInput(raw)
    if (!checked.ok) throw new ToolInputError('The lookup input was invalid.', { INVALID_INPUT: raw, problems: checked.problems })
    let parcelId = checked.value.parcelId
    if (!parcelId) {
      const address = checked.value.address!
      this.emit({ type: 'status', text: `Looking up ${address}…` })
      const matches = await findAddresses(address, this.zips, this.signal)
      if (matches.length === 0) throw new ToolInputError(`No current address matching "${address}" in ${listZips(this.zips)}.`)
      if (matches.length > 1) {
        return { message: 'Several addresses match. Call get_property again with one parcel_id.', candidates: matches.map((m) => ({ parcel_id: m.mapNumber, address: m.address, zip: m.zip })) }
      }
      parcelId = matches[0].parcelId
    } else {
      this.emit({ type: 'status', text: `Looking up parcel ${parcelId}…` })
    }
    const p = await this.lookUp(parcelId)
    return compact({
      parcel_id: p.mapNumber,
      address: p.address,
      zip: p.zip,
      subdivision: p.subdivision,
      type: p.propertyType,
      land_use: p.landUse,
      zoning: p.zoning,
      sqft: p.sqft,
      beds: p.beds,
      baths: bathsText(p.fullBaths, p.halfBaths),
      year_built: p.yearBuilt,
      effective_year_after_remodel: p.effectiveYear,
      style: p.style,
      grade: p.grade,
      condition: p.condition,
      basement: p.basement,
      basement_rec_room_sqft: p.recRoomSqft,
      fireplaces: p.fireplaces,
      exterior: p.exterior,
      lot_sqft: p.lotSqft,
      assessment: p.assessment
        ? compact({ tax_year: p.assessment.taxYear, land: p.assessment.land, building: p.assessment.building, total: p.assessment.total, prior_year_total: p.assessment.priorTotal })
        : undefined,
      recorded_sales: p.sales.map((s) => ({ date: s.date, price: s.price, county_note: s.note })),
    })
  }

  private async estimateValue(raw: unknown) {
    const checked = checkEstimateInput(raw)
    if (!checked.ok) throw new ToolInputError('The estimate input was invalid.', { INVALID_INPUT: raw, problems: checked.problems })
    const { ids, subjectSqft, adjustment } = checked.value
    this.emit({ type: 'status', text: 'Calculating the estimate…' })
    const used: { parcel_id: string; address: string | null; sold: string; price: number; sqft: number; price_per_sqft: number }[] = []
    const skipped: { parcel_id: string; reason: string }[] = []
    for (const id of [...new Set(ids)]) {
      let source = this.known.get(parcelKey(id))
      if (!source) {
        try {
          await this.lookUp(id)
          source = this.known.get(parcelKey(id))
        } catch (err) {
          skipped.push({ parcel_id: id, reason: err instanceof Error ? err.message : 'not found' })
          continue
        }
      }
      if (!source?.sale || !source.sqft) {
        skipped.push({ parcel_id: id, reason: source?.sale ? 'no above-grade sq ft on record' : 'no market sale on record' })
        continue
      }
      used.push({ parcel_id: source.mapNumber, address: source.address, sold: source.sale.date, price: source.sale.price, sqft: source.sqft, price_per_sqft: source.sale.price / source.sqft })
    }
    if (used.length === 0) throw new ToolInputError('None of the parcel IDs has a usable sale.', { skipped })
    const ppsf = used.map((u) => u.price_per_sqft)
    const factor = 1 + adjustment / 100
    const basis = { median: median(ppsf), average: average(ppsf), low: Math.min(...ppsf), high: Math.max(...ppsf) }
    const round = (v: number) => Math.round(v)
    return compact({
      subject_sqft: subjectSqft,
      adjustment_percent: adjustment || undefined,
      comparables_used: used.map((u) => ({ ...u, price_per_sqft: Math.round(u.price_per_sqft) })),
      skipped: skipped.length ? skipped : undefined,
      price_per_sqft: { median: round(basis.median), average: round(basis.average), low: round(basis.low), high: round(basis.high) },
      estimated_value: {
        at_median: round(subjectSqft * basis.median * factor),
        at_average: round(subjectSqft * basis.average * factor),
        at_low: round(subjectSqft * basis.low * factor),
        at_high: round(subjectSqft * basis.high * factor),
      },
    })
  }

  /** Source cards for the properties an answer cites (looked up when an earlier answer named them). */
  async sourcesFor(answer: string): Promise<AgentSource[]> {
    const cited = citedParcels(answer).slice(0, 40)
    const missing = cited.filter((c) => !this.known.has(c.key)).slice(0, 12)
    await Promise.all(
      missing.map(async ({ id }) => {
        try {
          // The ID as cited keeps the county's field breaks ("1022 03 0082A"), which the lookup needs.
          const property = await getProperty(id, this.signal)
          if (property) this.known.set(parcelKey(property.parcelId), sourceFromProperty(property))
        } catch {
          // A missing source card is not worth failing the answer for.
        }
      }),
    )
    return cited.flatMap(({ key }) => {
      const source = this.known.get(key)
      return source ? [source] : []
    })
  }
}

/* ------------------------------------------------------------------ */
/* The loop                                                             */
/* ------------------------------------------------------------------ */

/** A response the model service could not finish (status "failed", or the stream ended without a result). */
class ModelResponseError extends Error {
  constructor(
    message: string,
    readonly code?: string | null,
  ) {
    super(message)
  }
}

/** The answer in a response: its messages that aren't marked as commentary, and whether the model refused. */
function answerIn(output: ModelResponse['output']): { text: string; refused: boolean } {
  const texts: string[] = []
  let refused = false
  for (const item of output) {
    if (item.type !== 'message' || item.phase === 'commentary') continue
    let text = ''
    for (const part of item.content) {
      if (part.type === 'output_text') text += part.text
      else if (part.type === 'refusal') refused = true
    }
    if (text) texts.push(text)
  }
  return { text: texts.join('\n\n'), refused }
}

/** Runs one question through the agent, streaming events to `emit`. Throws on API errors (see describeAgentError). */
export async function runCmaAgent(body: AgentRequestBody, emit: (event: AgentEvent) => void, signal: AbortSignal): Promise<void> {
  const started = Date.now()
  const today = new Date().toISOString().slice(0, 10)
  const model = agentModel()
  const tools = new ToolRunner(body.zipCodes, today, emit, signal)
  const client = new OpenAI({ maxRetries: 2, timeout: GIVE_UP_MS })
  const giveUp = AbortSignal.any([signal, AbortSignal.timeout(GIVE_UP_MS)])

  // The prompt leads as a developer message, so OpenAI can cache it with the tools. Earlier answers keep their
  // final-answer phase. The ZIP codes and date go in `instructions`, which GPT-6.2 models read after the conversation.
  const input: InputItem[] = [
    { role: 'developer', content: SYSTEM_PROMPT },
    ...body.messages.map((m): InputItem => (m.role === 'assistant' ? { role: 'assistant', content: m.content, phase: 'final_answer' } : { role: 'user', content: m.content })),
  ]
  const facts = `Selected ZIP codes: ${body.zipCodes.join(', ')}. Today is ${today}.`

  let answer = ''
  emit({ type: 'status', text: 'Reading the question…' })
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const mustAnswer = turn === MAX_TURNS - 1 || Date.now() - started > ANSWER_BY_MS
    const stream = await client.responses.create(
      {
        model,
        store: false,
        include: ['reasoning.encrypted_content'],
        input,
        instructions: mustAnswer ? `${facts} Answer now with what you have found. Don't call any more tools.` : facts,
        tools: TOOLS,
        tool_choice: mustAnswer ? 'none' : 'auto',
        parallel_tool_calls: true,
        reasoning: { effort: EFFORT },
        max_output_tokens: MAX_OUTPUT_TOKENS,
        stream: true,
      },
      { signal: giveUp },
    )

    // Answer text streams to the page as it arrives. Messages marked as commentary (notes before a tool call) are
    // skipped; the turn's text is checked against the finished response below.
    const phases = new Map<string, string | null | undefined>()
    let streamed = ''
    let textItem: string | null = null
    let response: ModelResponse | null = null
    for await (const event of stream) {
      if (event.type === 'response.output_item.added' && event.item.type === 'message') {
        phases.set(event.item.id, event.item.phase)
      } else if (event.type === 'response.output_text.delta') {
        if (phases.get(event.item_id) === 'commentary') continue
        let delta = event.delta
        if (textItem !== event.item_id) {
          if (streamed) delta = `\n\n${delta}`
          else emit({ type: 'status', text: 'Writing the answer…' })
          textItem = event.item_id
        }
        streamed += delta
        emit({ type: 'text', text: delta })
      } else if (event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') {
        response = event.response
      }
    }
    if (!response) throw new ModelResponseError('The response ended before it finished.')
    console.log(JSON.stringify({ event: 'cma_agent_turn', turn, model: response.model, status: response.status, incomplete: response.incomplete_details?.reason, usage: response.usage }))
    if (response.status === 'failed') throw new ModelResponseError(response.error?.message ?? 'The response failed.', response.error?.code)

    const calls = response.output.filter((item): item is FunctionCall => item.type === 'function_call')
    if (calls.length > 0 && response.status === 'completed') {
      // Text written before the tool calls was a preamble, not the answer.
      if (streamed) emit({ type: 'replace', text: '' })
      input.push(...toResponseInputItems(response.output))
      input.push(...(await Promise.all(calls.map((call) => tools.run(call)))))
      continue
    }

    const result = answerIn(response.output)
    if (streamed !== result.text) emit({ type: 'replace', text: result.text })
    answer = result.text
    if (result.refused && !answer.trim()) {
      emit({ type: 'error', message: 'The AI declined to answer this request. Try rephrasing it as a market question.' })
      return
    }
    if (response.status === 'incomplete') {
      if (response.incomplete_details?.reason === 'content_filter') {
        emit({ type: 'error', message: 'The AI service stopped this answer. Try rephrasing it as a market question.' })
        return
      }
      if (!answer.trim()) {
        emit({ type: 'error', message: 'The answer ran too long before it was finished. Try a narrower question.' })
        return
      }
      const note = '\n\n_The answer was cut off. Ask a narrower question for the rest._'
      answer += note
      emit({ type: 'text', text: note })
    }
    break
  }

  if (!answer.trim()) {
    emit({ type: 'error', message: 'The agent ran out of time before answering. Try a narrower question.' })
    return
  }
  emit({ type: 'sources', sources: await tools.sourcesFor(answer) })
  emit({ type: 'done' })
}

/** OpenAI's 429 codes for an account that is out of credits or over a spend limit (error.type can be insufficient_quota). */
const BILLING_CODES = new Set(['credit_balance_exhausted', 'insufficient_quota', 'organization_spend_limit_exceeded', 'project_spend_limit_exceeded', 'organization_usage_limit_exceeded'])
const POLICY_CODES = new Set(['bio_policy', 'misalignment_policy_violation', 'invalid_prompt'])

/** A message staff can act on, for an error thrown by runCmaAgent. */
export function describeAgentError(err: unknown): string {
  const declined = 'The AI declined to answer this request. Try rephrasing it as a market question.'
  const busy = 'The AI service is busy right now. Try again in a minute.'
  if (err instanceof OpenAI.AuthenticationError) return 'The OpenAI API key was rejected. Check OPENAI_API_KEY in the project settings.'
  if (err instanceof OpenAI.PermissionDeniedError) return `This OpenAI API key can't use ${agentModel()} from here: ${err.message.slice(0, 200)}`
  if (err instanceof OpenAI.NotFoundError) return `The model ${agentModel()} isn't available to this OpenAI API key.`
  if (err instanceof OpenAI.RateLimitError) {
    if ((err.code && BILLING_CODES.has(err.code)) || err.type === 'insufficient_quota') {
      return 'The OpenAI account is out of credits or has reached its spend limit. Add credits or raise the limit in the OpenAI dashboard.'
    }
    return busy
  }
  if (err instanceof OpenAI.BadRequestError) return `The AI service rejected the request: ${err.message.slice(0, 300)}`
  if (err instanceof OpenAI.APIUserAbortError || err instanceof OpenAI.APIConnectionTimeoutError) return 'The answer took too long and was stopped. Try a narrower question.'
  if (err instanceof OpenAI.APIConnectionError) return "Couldn't reach the AI service. Try again in a moment."
  if (err instanceof ModelResponseError || err instanceof OpenAI.APIError) {
    const code = err.code ?? undefined
    if (code && POLICY_CODES.has(code)) return declined
    if (code === 'rate_limit_exceeded' || code === 'server_is_overloaded') return busy
    return 'The AI service had a problem. Try again in a moment.'
  }
  if (err instanceof CountyDataError) return err.message
  return 'Something went wrong while answering. Try again.'
}
