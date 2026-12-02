/**
 * Fairfax County public real-estate records, read live from the county's open data on Esri ArcGIS Online
 * (Department of Tax Administration datasets and the Master Address Repository). No key is needed and the
 * services allow cross-origin requests, so the browser (Sales by ZIP code) and the server (the CMA agent's
 * tools) share this module.
 *
 * A ZIP code search joins the datasets the way the county publishes them:
 *  1. Master Address Repository: current residential addresses in the ZIP codes → parcel IDs.
 *  2. Real Estate Sales: recorded sales of those parcels in the period (price, date and the county's note on
 *     whether it was a valid market sale). Queried by tax-map number (the first 4 characters of the parcel ID),
 *     which keeps it to a request or two, then narrowed to the ZIP codes' parcels.
 *  3. Real Estate Dwelling (beds, baths, style, year built, above-grade sq ft…), Legal (lot size) and Parcels
 *     (land use, zoning) for the parcels that sold.
 *
 * Keep this file free of browser-only and Node-only APIs and of `@/` imports: Vercel compiles it for the agent
 * function (api/cma-agent.ts) without path aliases.
 */

const SERVICES = 'https://services1.arcgis.com/ioennV6PpG5Xodq0/ArcGIS/rest/services'
const layerUrl = (service: string) => `${SERVICES}/${service}/FeatureServer/0`

const LAYERS = {
  addresses: layerUrl('Master_Address_Repository'),
  sales: layerUrl('Tax_Administration_Real_Estate_Sales_Data'),
  dwellings: layerUrl('Tax_Administration_Real_Estate_Dwelling_Data'),
  legal: layerUrl('Tax_Administration_Real_Estate_Legal_Data'),
  parcels: layerUrl('Tax_Administration_Real_Estate_Parcels_Data'),
  values: layerUrl('Tax_Administration_Real_Estate_Assessed_Values'),
} as const

/** The county datasets behind every figure, for source notes. */
export const COUNTY_DATASETS = [
  { name: 'Master Address Repository', url: LAYERS.addresses },
  { name: 'Real Estate Sales', url: LAYERS.sales },
  { name: 'Real Estate Dwelling', url: LAYERS.dwellings },
  { name: 'Real Estate Legal', url: LAYERS.legal },
  { name: 'Real Estate Parcels', url: LAYERS.parcels },
  { name: 'Real Estate Assessed Values', url: LAYERS.values },
] as const

export const COUNTY_OPEN_DATA_URL = 'https://data-fairfaxcountygis.opendata.arcgis.com/'

/** The county's own sale notes that count as market sales. */
const VERIFIED_NOTE = 'Valid and verified sale'
const PENDING_NOTE = 'Pending verification'

/* ------------------------------------------------------------------ */
/* Types                                                                */
/* ------------------------------------------------------------------ */

/** From the county's land use: detached houses, townhouses / attached homes, condos, and land or anything else. */
export type PropertyType = 'detached' | 'townhouse' | 'condo' | 'other'

export const propertyTypeLabels: Record<PropertyType, string> = {
  detached: 'Detached house',
  townhouse: 'Townhouse',
  condo: 'Condo',
  other: 'Land & other',
}

/** Details of a home (the county's Dwelling, Legal and Parcels records). */
export interface HomeFacts {
  /** Above-grade living area. The county's records leave out finished basements. */
  sqft: number | null
  beds: number | null
  fullBaths: number | null
  halfBaths: number | null
  yearBuilt: number | null
  /** Effective year built after a major remodel, when the county recorded one. */
  effectiveYear: number | null
  style: string | null
  grade: string | null
  condition: string | null
  basement: string | null
  recRoomSqft: number | null
  fireplaces: number | null
  exterior: string | null
  lotSqft: number | null
  landUse: string | null
  propertyType: PropertyType
  zoning: string | null
}

/** One recorded market sale with the home's details. */
export interface CountySale extends HomeFacts {
  /** The county's parcel ID exactly as stored, e.g. "1022 03  0082A" (the spacing matters to the county). */
  parcelId: string
  /** The parcel ID as the county shows it, e.g. "1022 03 0082A". */
  mapNumber: string
  address: string
  zip: string
  city: string
  subdivision: string | null
  /** yyyy-mm-dd */
  saleDate: string
  price: number
  /** The county's note on the sale, e.g. "Valid and verified sale". */
  saleNote: string
  /** Not verified by the county yet (the newest few weeks of sales). */
  pending: boolean
  /** Price per above-grade sq ft, rounded to whole dollars. */
  pricePerSqft: number | null
}

export interface RecordedSale {
  date: string
  price: number
  note: string
}

/** Everything the county publishes about one parcel. */
export interface CountyProperty extends HomeFacts {
  parcelId: string
  mapNumber: string
  address: string | null
  zip: string | null
  city: string | null
  subdivision: string | null
  assessment: { taxYear: number; land: number | null; building: number | null; total: number | null; priorTotal: number | null } | null
  /** Every recorded transfer, newest first, including non-market ones (with the county's note). */
  sales: RecordedSale[]
}

export interface SalesQuery {
  /** Five-digit ZIP codes. */
  zips: string[]
  /** First sale date to include, yyyy-mm-dd. */
  from: string
  /** Last sale date to include, yyyy-mm-dd. */
  to: string
  /** Also return sales the county has not verified yet ("Pending verification"). */
  includePending: boolean
}

export interface SalesResult {
  query: SalesQuery
  /** Market sales, newest first. */
  sales: CountySale[]
  /** ZIP codes with no residential addresses in the county's records (outside Fairfax County, or mistyped). */
  unknownZips: string[]
  /** Residential parcels found in each ZIP code. */
  parcelsByZip: Record<string, number>
  /** Recorded transfers in the period left out as non-market (no consideration, related parties, multi-parcel…). */
  excluded: number
  /** ISO timestamp of the search. */
  searchedAt: string
}

export type SearchStep = 'addresses' | 'sales' | 'details'

export interface CountyRequestOptions {
  signal?: AbortSignal
  onProgress?: (step: SearchStep) => void
}

/** The county's service could not answer (network error, timeout or an error from ArcGIS). */
export class CountyDataError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'CountyDataError'
  }
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                        */
/* ------------------------------------------------------------------ */

type Attributes = Record<string, string | number | null | undefined>

export const ZIP_PATTERN = /^\d{5}$/
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

/** "1022 03  0082A" → "1022 03 0082A" (how the county's iCARE pages show it). */
export function formatMapNumber(parcelId: string): string {
  return parcelId.replace(/\s+/g, ' ').trim()
}

/** Key for comparing parcel IDs however they are spaced: "1022 03  0082A" and "1022 03 0082A" → "1022030082A". */
export function parcelKey(parcelId: string): string {
  return parcelId.replace(/\s+/g, '').toUpperCase()
}

/** The county's public property record (iCARE) for a parcel. Needs the parcel ID exactly as stored. */
export function countyRecordUrl(parcelId: string): string {
  return `https://icare.fairfaxcounty.gov/ffxcare/Datalets/Datalet.aspx?mode=profileall&UseSearch=no&pin=${encodeURIComponent(parcelId)}`
}

/** "8069 FAIRFAX RD" → "8069 Fairfax Rd"; unit numbers such as "5758D" and ordinals such as "1st" stay readable. */
export function titleCaseAddress(raw: string): string {
  return raw
    .trim()
    .split(/\s+/)
    .map((word) => {
      if (/^\d+(ST|ND|RD|TH)$/.test(word)) return word.toLowerCase()
      if (/\d/.test(word)) return word
      return word.charAt(0) + word.slice(1).toLowerCase()
    })
    .join(' ')
}

function titleCase(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\b([a-z])/g, (m) => m.toUpperCase())
    .trim()
}

/** yyyy-mm-dd of an ArcGIS date (sales are stored at local midnight, which is the same day in UTC). */
function isoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

/** yyyy-mm-dd shifted by whole days (UTC arithmetic, so no DST surprises). */
export function shiftIsoDate(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10)
}

/** The same calendar day `months` earlier (clamped to the month's last day). */
export function isoMonthsBefore(iso: string, months: number): string {
  const [y, m, d] = iso.split('-').map(Number)
  const first = new Date(Date.UTC(y, m - 1 - months, 1))
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate()
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(d, last))).toISOString().slice(0, 10)
}

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false
  const t = Date.parse(`${value}T00:00:00Z`)
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === value
}

function str(value: Attributes[string]): string | null {
  if (value == null) return null
  const s = String(value).trim()
  return s ? s : null
}

function num(value: Attributes[string]): number | null {
  if (value == null || value === '') return null
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : null
}

/** A positive number, or null (the county uses 0 for "not recorded" in several fields). */
function positive(value: Attributes[string]): number | null {
  const n = num(value)
  return n != null && n > 0 ? n : null
}

const sqlString = (value: string) => `'${value.replace(/'/g, "''")}'`

export function propertyTypeFor(landUse: string | null): PropertyType {
  if (!landUse) return 'other'
  if (/townhouse|semidetached|duplex|two-family|multiplex in ownership/i.test(landUse)) return 'townhouse'
  if (/single-family/i.test(landUse)) return 'detached'
  if (/condo/i.test(landUse)) return 'condo'
  return 'other'
}

function anySignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!signal) return timeout
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : signal
}

/** Runs `fn` over `items` with at most `limit` at a time, keeping the order of results. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await fn(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/* ------------------------------------------------------------------ */
/* ArcGIS queries                                                       */
/* ------------------------------------------------------------------ */

interface QueryPage {
  features: Attributes[]
  exceededTransferLimit: boolean
  count?: number
}

/** One query against a layer (POST, so long `where` clauses are fine). Retries once on a network or server error. */
async function query(layer: string, params: Record<string, string>, signal?: AbortSignal): Promise<QueryPage> {
  const body = new URLSearchParams({ f: 'json', returnGeometry: 'false', ...params })
  let lastError: unknown
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`${layer}/query`, { method: 'POST', body, signal: anySignal(signal, 30_000) })
      if (!res.ok) throw new CountyDataError(`Fairfax County's records service answered ${res.status}.`)
      const json = (await res.json()) as { error?: { message?: string }; features?: { attributes: Attributes }[]; exceededTransferLimit?: boolean; count?: number }
      if (json.error) throw new CountyDataError(`Fairfax County's records service returned an error: ${json.error.message ?? 'unknown error'}.`)
      return { features: (json.features ?? []).map((f) => f.attributes), exceededTransferLimit: !!json.exceededTransferLimit, count: json.count }
    } catch (err) {
      if (signal?.aborted) throw err
      lastError = err
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 700))
    }
  }
  if (lastError instanceof CountyDataError) throw lastError
  throw new CountyDataError("Couldn't reach Fairfax County's records service. Check the connection and try again.", { cause: lastError })
}

const PAGE_SIZE = 2000

/** Every row matching `where`, fetching pages in parallel once the count is known. */
async function queryAll(layer: string, params: Record<string, string>, signal?: AbortSignal): Promise<Attributes[]> {
  const { count = 0 } = await query(layer, { where: params.where, returnCountOnly: 'true' }, signal)
  if (count === 0) return []
  const offsets = Array.from({ length: Math.ceil(count / PAGE_SIZE) }, (_, i) => i * PAGE_SIZE)
  const pages = await mapLimit(offsets, 4, (offset) =>
    query(layer, { orderByFields: 'OBJECTID', ...params, resultOffset: String(offset), resultRecordCount: String(PAGE_SIZE) }, signal),
  )
  return pages.flatMap((p) => p.features)
}

/** Rows for a list of parcel IDs, grouped by parcel ID. */
async function queryByParcel(layer: string, parcelIds: readonly string[], outFields: string, signal?: AbortSignal): Promise<Map<string, Attributes[]>> {
  const groups = new Map<string, Attributes[]>()
  if (parcelIds.length === 0) return groups
  const pages = await mapLimit(chunk(parcelIds, 200), 4, (ids) =>
    query(layer, { where: `PARID IN (${ids.map(sqlString).join(',')})`, outFields, resultRecordCount: String(PAGE_SIZE) }, signal),
  )
  for (const row of pages.flatMap((p) => p.features)) {
    const id = String(row.PARID)
    const list = groups.get(id)
    if (list) list.push(row)
    else groups.set(id, [row])
  }
  return groups
}

/* ------------------------------------------------------------------ */
/* Addresses by ZIP code (cached: they rarely change)                   */
/* ------------------------------------------------------------------ */

interface AddressInfo {
  address: string
  zip: string
  city: string
  subdivision: string | null
}

const ADDRESS_TTL_MS = 12 * 60 * 60 * 1000
const addressCache = new Map<string, { at: number; promise: Promise<Map<string, AddressInfo>> }>()

/** Rejects as soon as `signal` aborts, without cancelling `promise` itself (which other callers may share). */
function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

/**
 * Residential parcels in a ZIP code, with one current address each. The lookup is shared by every search that
 * needs the ZIP code, so it isn't tied to any one caller's signal: a caller that gives up just stops waiting.
 */
function parcelsInZip(zip: string, signal?: AbortSignal): Promise<Map<string, AddressInfo>> {
  const cached = addressCache.get(zip)
  if (cached && Date.now() - cached.at < ADDRESS_TTL_MS) return untilAborted(cached.promise, signal)
  const promise = (async () => {
    const rows = await queryAll(LAYERS.addresses, {
      where: `ZIP = ${sqlString(zip)} AND ADDRESS_STATUS = 'Current' AND ADDRESS_TYPE = 'MAR Residential Address'`,
      outFields: 'PARCEL_PIN,ADDRESS_1,ZIP,CITY,SUBDIVISION',
    })
    const parcels = new Map<string, AddressInfo>()
    for (const row of rows) {
      const id = str(row.PARCEL_PIN)
      const address = str(row.ADDRESS_1)
      if (!id || !address || parcels.has(id)) continue
      parcels.set(id, { address: titleCaseAddress(address), zip, city: titleCase(str(row.CITY) ?? ''), subdivision: str(row.SUBDIVISION) ? titleCase(str(row.SUBDIVISION)!) : null })
    }
    return parcels
  })()
  addressCache.set(zip, { at: Date.now(), promise })
  // A failed lookup must not stick.
  promise.catch(() => {
    if (addressCache.get(zip)?.promise === promise) addressCache.delete(zip)
  })
  return untilAborted(promise, signal)
}

/* ------------------------------------------------------------------ */
/* Home details                                                         */
/* ------------------------------------------------------------------ */

const DWELLING_FIELDS = 'PARID,STYLE_DESC,YRBLT,EFFYR,RMBED,FIXBATH,FIXHALF,SFLA,GRADE_DESC,CDU_DESC,BSMT_DESC,RECROMAREA,WBFP_PF,EXTWALL_DESC'
const LEGAL_FIELDS = 'PARID,TAXYR,SQFT,ACRES,ADRNO,ADRSTR,ADRSUF,ZIP1,CITYNAME'
const PARCEL_FIELDS = 'PARID,TAXYR,LUC_DESC,ZONING_DESC'

/** The newest tax year's row. */
function latest(rows: Attributes[] | undefined): Attributes | undefined {
  if (!rows?.length) return undefined
  return rows.reduce((a, b) => ((num(b.TAXYR) ?? 0) > (num(a.TAXYR) ?? 0) ? b : a))
}

/** A parcel can hold more than one dwelling record: use the largest. */
function mainDwelling(rows: Attributes[] | undefined): Attributes | undefined {
  if (!rows?.length) return undefined
  return rows.reduce((a, b) => ((num(b.SFLA) ?? 0) > (num(a.SFLA) ?? 0) ? b : a))
}

function homeFacts(dwelling: Attributes | undefined, legal: Attributes | undefined, parcel: Attributes | undefined): HomeFacts {
  const lotSqft = positive(legal?.SQFT) ?? (positive(legal?.ACRES) != null ? Math.round(positive(legal?.ACRES)! * 43_560) : null)
  const landUse = str(parcel?.LUC_DESC)
  return {
    sqft: positive(dwelling?.SFLA),
    beds: num(dwelling?.RMBED),
    fullBaths: num(dwelling?.FIXBATH),
    halfBaths: num(dwelling?.FIXHALF) ?? (dwelling ? 0 : null),
    yearBuilt: positive(dwelling?.YRBLT),
    effectiveYear: positive(dwelling?.EFFYR),
    style: str(dwelling?.STYLE_DESC),
    grade: str(dwelling?.GRADE_DESC),
    condition: str(dwelling?.CDU_DESC),
    basement: str(dwelling?.BSMT_DESC),
    recRoomSqft: positive(dwelling?.RECROMAREA),
    fireplaces: num(dwelling?.WBFP_PF),
    exterior: str(dwelling?.EXTWALL_DESC),
    lotSqft,
    landUse,
    propertyType: propertyTypeFor(landUse),
    zoning: str(parcel?.ZONING_DESC),
  }
}

/* ------------------------------------------------------------------ */
/* Sales search                                                         */
/* ------------------------------------------------------------------ */

/**
 * Market sales in the ZIP codes and period: the county's "Valid and verified" sales, plus (when asked) the
 * newest sales it hasn't verified yet. Non-market transfers (no consideration, related parties, multi-parcel,
 * foreclosures…) are left out and counted in `excluded`.
 */
export async function searchSales(input: SalesQuery, options: CountyRequestOptions = {}): Promise<SalesResult> {
  const { signal, onProgress } = options
  const zips = [...new Set(input.zips.map((z) => z.trim()))].filter((z) => ZIP_PATTERN.test(z))
  if (zips.length === 0) throw new CountyDataError('Enter at least one five-digit ZIP code.')
  if (!isIsoDate(input.from) || !isIsoDate(input.to) || input.from > input.to) throw new CountyDataError('Choose a valid date range.')
  const query: SalesQuery = { zips, from: input.from, to: input.to, includePending: input.includePending }

  onProgress?.('addresses')
  const byZip = await Promise.all(zips.map((zip) => parcelsInZip(zip, signal)))
  const parcels = new Map<string, AddressInfo>()
  const parcelsByZip: Record<string, number> = {}
  zips.forEach((zip, i) => {
    parcelsByZip[zip] = byZip[i].size
    for (const [id, info] of byZip[i]) if (!parcels.has(id)) parcels.set(id, info)
  })
  const unknownZips = zips.filter((zip) => parcelsByZip[zip] === 0)
  const result: SalesResult = { query, sales: [], unknownZips, parcelsByZip, excluded: 0, searchedAt: new Date().toISOString() }
  if (parcels.size === 0) return result

  onProgress?.('sales')
  const mapNumbers = [...new Set([...parcels.keys()].map((id) => id.slice(0, 4)))].sort()
  const saleRows = await queryAll(
    LAYERS.sales,
    {
      where: `(${mapNumbers.map((m) => `PARID LIKE ${sqlString(`${m}%`)}`).join(' OR ')}) AND SALEDT >= DATE '${query.from}' AND SALEDT < DATE '${shiftIsoDate(query.to, 1)}' AND PRICE > 0`,
      outFields: 'PARID,SALEDT,PRICE,SALEVAL_DESC',
    },
    signal,
  )

  const seen = new Set<string>()
  const kept: { parcelId: string; date: string; price: number; note: string }[] = []
  for (const row of saleRows) {
    const parcelId = String(row.PARID)
    if (!parcels.has(parcelId)) continue
    const date = num(row.SALEDT)
    const price = num(row.PRICE)
    const note = str(row.SALEVAL_DESC) ?? ''
    if (date == null || price == null || price <= 0) continue
    const key = `${parcelId}|${date}|${price}`
    if (seen.has(key)) continue
    seen.add(key)
    if (note === VERIFIED_NOTE || (query.includePending && note === PENDING_NOTE)) kept.push({ parcelId, date: isoDate(date), price, note })
    else result.excluded++
  }
  if (kept.length === 0) return result

  onProgress?.('details')
  const ids = [...new Set(kept.map((s) => s.parcelId))]
  const [dwellings, legal, parcelRows] = await Promise.all([
    queryByParcel(LAYERS.dwellings, ids, DWELLING_FIELDS, signal),
    queryByParcel(LAYERS.legal, ids, LEGAL_FIELDS, signal),
    queryByParcel(LAYERS.parcels, ids, PARCEL_FIELDS, signal),
  ])

  result.sales = kept
    .map((s): CountySale => {
      const info = parcels.get(s.parcelId)!
      const facts = homeFacts(mainDwelling(dwellings.get(s.parcelId)), latest(legal.get(s.parcelId)), latest(parcelRows.get(s.parcelId)))
      return {
        parcelId: s.parcelId,
        mapNumber: formatMapNumber(s.parcelId),
        address: info.address,
        zip: info.zip,
        city: info.city,
        subdivision: info.subdivision,
        saleDate: s.date,
        price: s.price,
        saleNote: s.note,
        pending: s.note === PENDING_NOTE,
        pricePerSqft: facts.sqft ? Math.round(s.price / facts.sqft) : null,
        ...facts,
      }
    })
    .sort((a, b) => (a.saleDate === b.saleDate ? b.price - a.price : a.saleDate < b.saleDate ? 1 : -1))
  return result
}

/* ------------------------------------------------------------------ */
/* Filtering and statistics (no network)                                */
/* ------------------------------------------------------------------ */

export interface SalesFilter {
  zips?: string[]
  propertyTypes?: PropertyType[]
  minPrice?: number | null
  maxPrice?: number | null
  minSqft?: number | null
  maxSqft?: number | null
  minBeds?: number | null
  builtFrom?: number | null
  builtTo?: number | null
  /** County style names, e.g. "2 Story". Case-insensitive. */
  styles?: string[]
  verifiedOnly?: boolean
  soldFrom?: string | null
  soldTo?: string | null
}

export function filterSales(sales: readonly CountySale[], f: SalesFilter): CountySale[] {
  const styles = f.styles?.length ? new Set(f.styles.map((s) => s.toLowerCase())) : null
  const zips = f.zips?.length ? new Set(f.zips) : null
  const types = f.propertyTypes?.length ? new Set(f.propertyTypes) : null
  return sales.filter((s) => {
    if (zips && !zips.has(s.zip)) return false
    if (types && !types.has(s.propertyType)) return false
    if (f.verifiedOnly && s.pending) return false
    if (f.minPrice != null && s.price < f.minPrice) return false
    if (f.maxPrice != null && s.price > f.maxPrice) return false
    if (f.minSqft != null && (s.sqft == null || s.sqft < f.minSqft)) return false
    if (f.maxSqft != null && (s.sqft == null || s.sqft > f.maxSqft)) return false
    if (f.minBeds != null && (s.beds == null || s.beds < f.minBeds)) return false
    if (f.builtFrom != null && (s.yearBuilt == null || s.yearBuilt < f.builtFrom)) return false
    if (f.builtTo != null && (s.yearBuilt == null || s.yearBuilt > f.builtTo)) return false
    if (styles && (!s.style || !styles.has(s.style.toLowerCase()))) return false
    if (f.soldFrom && s.saleDate < f.soldFrom) return false
    if (f.soldTo && s.saleDate > f.soldTo) return false
    return true
  })
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return NaN
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

export function average(values: readonly number[]): number {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : NaN
}

export interface SalesSummary {
  count: number
  medianPrice: number
  averagePrice: number
  minPrice: number
  maxPrice: number
  /** Over the sales with a recorded above-grade area. */
  withSqft: number
  medianPricePerSqft: number | null
  averagePricePerSqft: number | null
  minPricePerSqft: number | null
  maxPricePerSqft: number | null
  medianSqft: number | null
}

export function summarizeSales(sales: readonly CountySale[]): SalesSummary | null {
  if (sales.length === 0) return null
  const prices = sales.map((s) => s.price)
  const ppsf = sales.flatMap((s) => (s.pricePerSqft != null ? [s.pricePerSqft] : []))
  const sizes = sales.flatMap((s) => (s.sqft != null ? [s.sqft] : []))
  return {
    count: sales.length,
    medianPrice: Math.round(median(prices)),
    averagePrice: Math.round(average(prices)),
    minPrice: Math.min(...prices),
    maxPrice: Math.max(...prices),
    withSqft: ppsf.length,
    medianPricePerSqft: ppsf.length ? Math.round(median(ppsf)) : null,
    averagePricePerSqft: ppsf.length ? Math.round(average(ppsf)) : null,
    minPricePerSqft: ppsf.length ? Math.min(...ppsf) : null,
    maxPricePerSqft: ppsf.length ? Math.max(...ppsf) : null,
    medianSqft: sizes.length ? Math.round(median(sizes)) : null,
  }
}

/* ------------------------------------------------------------------ */
/* One property                                                         */
/* ------------------------------------------------------------------ */

/**
 * The parcel ID exactly as the county stores it, from either that form or the single-spaced one people copy
 * ("1022 03 0082A"). Null when no parcel matches.
 */
export async function resolveParcelId(input: string, signal?: AbortSignal): Promise<string | null> {
  const cleaned = input.toUpperCase().replace(/[^0-9A-Z ]/g, '').trim()
  if (cleaned.replace(/ /g, '').length < 6) return null
  const exact = await query(LAYERS.legal, { where: `PARID = ${sqlString(cleaned)}`, outFields: 'PARID', resultRecordCount: '1' }, signal)
  if (exact.features.length) return String(exact.features[0].PARID)
  const pattern = cleaned.replace(/\s+/g, '%')
  const loose = await query(LAYERS.legal, { where: `PARID LIKE ${sqlString(pattern)}`, outFields: 'PARID', resultRecordCount: '50' }, signal)
  const key = parcelKey(cleaned)
  const match = loose.features.map((f) => String(f.PARID)).find((id) => parcelKey(id) === key)
  return match ?? null
}

/** Everything the county publishes about one parcel: home details, lot, land use, assessment and sale history. */
export async function getProperty(parcelIdInput: string, signal?: AbortSignal): Promise<CountyProperty | null> {
  const parcelId = await resolveParcelId(parcelIdInput, signal)
  if (!parcelId) return null
  const where = `PARID = ${sqlString(parcelId)}`
  const [address, sales, dwelling, legal, parcel, values] = await Promise.all([
    query(LAYERS.addresses, { where: `PARCEL_PIN = ${sqlString(parcelId)} AND ADDRESS_STATUS = 'Current'`, outFields: 'ADDRESS_1,ZIP,CITY,SUBDIVISION', resultRecordCount: '5' }, signal),
    query(LAYERS.sales, { where, outFields: 'SALEDT,PRICE,SALEVAL_DESC', orderByFields: 'SALEDT DESC', resultRecordCount: '40' }, signal),
    query(LAYERS.dwellings, { where, outFields: DWELLING_FIELDS }, signal),
    query(LAYERS.legal, { where, outFields: LEGAL_FIELDS }, signal),
    query(LAYERS.parcels, { where, outFields: PARCEL_FIELDS }, signal),
    query(LAYERS.values, { where, outFields: 'TAXYR,APRLAND,APRBLDG,APRTOT,PRITOT' }, signal),
  ])
  const addr = address.features[0]
  const legalRow = latest(legal.features)
  const valueRow = latest(values.features)
  // Parcels without a current address (rare) fall back to the legal address.
  const legalAddress = legalRow && str(legalRow.ADRSTR) ? titleCaseAddress([legalRow.ADRNO, legalRow.ADRSTR, legalRow.ADRSUF].filter(Boolean).join(' ')) : null
  const recorded = new Map<string, RecordedSale>()
  for (const row of sales.features) {
    const date = num(row.SALEDT)
    if (date == null) continue
    const sale = { date: isoDate(date), price: num(row.PRICE) ?? 0, note: str(row.SALEVAL_DESC) ?? '' }
    recorded.set(`${sale.date}|${sale.price}|${sale.note}`, sale)
  }
  return {
    parcelId,
    mapNumber: formatMapNumber(parcelId),
    address: addr ? titleCaseAddress(String(addr.ADDRESS_1)) : legalAddress,
    zip: str(addr?.ZIP) ?? str(legalRow?.ZIP1),
    city: addr ? titleCase(str(addr.CITY) ?? '') : legalRow ? titleCase(str(legalRow.CITYNAME) ?? '') : null,
    subdivision: str(addr?.SUBDIVISION) ? titleCase(str(addr!.SUBDIVISION)!) : null,
    ...homeFacts(mainDwelling(dwelling.features), legalRow, latest(parcel.features)),
    assessment: valueRow
      ? { taxYear: num(valueRow.TAXYR) ?? 0, land: num(valueRow.APRLAND), building: num(valueRow.APRBLDG), total: num(valueRow.APRTOT), priorTotal: num(valueRow.PRITOT) }
      : null,
    sales: [...recorded.values()].sort((a, b) => (a.date < b.date ? 1 : -1)),
  }
}

export interface AddressMatch {
  parcelId: string
  mapNumber: string
  address: string
  zip: string
}

/** Current addresses in the ZIP codes that match a street address such as "8069 Fairfax Rd". */
export async function findAddresses(text: string, zips: readonly string[], signal?: AbortSignal): Promise<AddressMatch[]> {
  const words = text
    .toUpperCase()
    .replace(/[^0-9A-Z ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    // Street types are abbreviated in the records ("RD", "DR"…), so match the number and name only.
    .filter((w) => !/^(ROAD|STREET|DRIVE|AVENUE|LANE|COURT|PLACE|CIRCLE|BOULEVARD|TERRACE|PARKWAY|WAY|ALEXANDRIA|VA|VIRGINIA)$/.test(w))
    .filter((w) => !ZIP_PATTERN.test(w))
    .slice(0, 5)
  const validZips = zips.filter((z) => ZIP_PATTERN.test(z))
  if (words.length === 0 || validZips.length === 0) return []
  const page = await query(
    LAYERS.addresses,
    {
      where: `ADDRESS_1 LIKE ${sqlString(`%${words.join('%')}%`)} AND ZIP IN (${validZips.map(sqlString).join(',')}) AND ADDRESS_STATUS = 'Current'`,
      outFields: 'PARCEL_PIN,ADDRESS_1,ZIP',
      orderByFields: 'ADDRESS_1',
      resultRecordCount: '8',
    },
    signal,
  )
  const seen = new Set<string>()
  const matches: AddressMatch[] = []
  for (const row of page.features) {
    const parcelId = str(row.PARCEL_PIN)
    if (!parcelId || seen.has(parcelId)) continue
    seen.add(parcelId)
    matches.push({ parcelId, mapNumber: formatMapNumber(parcelId), address: titleCaseAddress(String(row.ADDRESS_1)), zip: String(row.ZIP) })
  }
  return matches
}
