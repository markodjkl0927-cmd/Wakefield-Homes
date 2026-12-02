import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { BadgeDollarSign, Database, House, Landmark, Loader2, Lock, Ruler, Search, SlidersHorizontal, X } from 'lucide-react'
import {
  COUNTY_OPEN_DATA_URL,
  ZIP_PATTERN,
  filterSales,
  isoMonthsBefore,
  propertyTypeLabels,
  searchSales,
  summarizeSales,
  type PropertyType,
  type SalesResult,
  type SearchStep,
} from '@/lib/county/records'
import { cn } from '@/lib/cn'
import { formatDate, formatNumber, formatPrice, formatPriceShort, pluralize } from '@/lib/format'
import { todayIso, useDocumentTitle } from '@/lib/utils'
import { Alert, Badge, Button, Card, CardBody, CardHeader, Checkbox, Field, Input, Segmented, Select, StatCard } from '@/components/ui'
import { PageHeader } from '@/components/portal/PageHeader'
import { StaffGuard } from './components/common'
import { MarketNav } from './components/MarketNav'
import { CmaAgentPanel } from './components/market/CmaAgentPanel'
import { SalesList } from './components/market/SalesList'

/**
 * Market analysis → Sales by ZIP code (Staff): recorded market sales from Fairfax County's public records in the
 * ZIP codes staff choose, and the CMA agent, which answers from the same records and only those ZIP codes.
 */

const DEFAULT_ZIPS = ['22308', '22309']
const MAX_ZIPS = 6
const PERIODS = [
  { months: 3, label: '3 months' },
  { months: 6, label: '6 months' },
  { months: 12, label: '12 months' },
  { months: 24, label: '2 years' },
  { months: 36, label: '3 years' },
]
type TypeFilter = 'all' | PropertyType
const TYPES: PropertyType[] = ['detached', 'townhouse', 'condo', 'other']

const stepLabels: Record<SearchStep, (zips: string) => string> = {
  addresses: (zips) => `Finding the homes in ${zips}…`,
  sales: () => 'Reading recorded sales…',
  details: () => 'Adding home details…',
}

interface SearchForm {
  zips: string[]
  months: number
  includePending: boolean
}

interface SearchState {
  state: 'idle' | 'loading' | 'done' | 'error'
  step?: SearchStep
  result?: SalesResult
  error?: string
  /** Increases with every finished search (resets the list's paging). */
  version: number
}

/** The last search, kept while the app is open so switching tabs doesn't lose it. */
let lastSearch: { form: SearchForm; result: SalesResult } | null = null

function listZips(zips: readonly string[]): string {
  return zips.length < 2 ? (zips[0] ?? '') : `${zips.slice(0, -1).join(', ')} and ${zips[zips.length - 1]}`
}

/** "1,200,000" or "$1.2m" → 1200000; empty or unreadable → null. */
function parseAmount(value: string): number | null {
  const m = /^\s*\$?\s*([\d,.]+)\s*([km])?\s*$/i.exec(value)
  if (!m) return null
  const n = Number.parseFloat(m[1].replace(/,/g, ''))
  if (!Number.isFinite(n)) return null
  const unit = m[2]?.toLowerCase()
  return Math.round(unit === 'm' ? n * 1_000_000 : unit === 'k' ? n * 1_000 : n)
}

export default function StaffMarketSales() {
  useDocumentTitle('Sales by ZIP code · Market analysis')
  return (
    <StaffGuard permission="homes.edit" title="Market analysis">
      <SalesWorkspace />
    </StaffGuard>
  )
}

function SalesWorkspace() {
  const [form, setForm] = useState<SearchForm>(() => lastSearch?.form ?? { zips: DEFAULT_ZIPS, months: 12, includePending: true })
  const [search, setSearch] = useState<SearchState>(() => (lastSearch ? { state: 'done', result: lastSearch.result, version: 1 } : { state: 'idle', version: 0 }))
  const controllerRef = useRef<AbortController | null>(null)

  const run = useCallback(async (next: SearchForm) => {
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    const to = todayIso()
    setSearch((s) => ({ ...s, state: 'loading', step: 'addresses', error: undefined }))
    try {
      const result = await searchSales(
        { zips: next.zips, from: isoMonthsBefore(to, next.months), to, includePending: next.includePending },
        { signal: controller.signal, onProgress: (step) => !controller.signal.aborted && setSearch((s) => ({ ...s, step })) },
      )
      if (controller.signal.aborted) return
      lastSearch = { form: next, result }
      setSearch((s) => ({ state: 'done', result, version: s.version + 1 }))
    } catch (err) {
      if (controller.signal.aborted) return
      setSearch((s) => ({ ...s, state: 'error', error: err instanceof Error ? err.message : 'The search failed. Try again.' }))
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null
    }
  }, [])

  // First visit: search the default ZIP codes straight away.
  useEffect(() => {
    if (!lastSearch) void run({ zips: DEFAULT_ZIPS, months: 12, includePending: true })
    return () => controllerRef.current?.abort()
  }, [run])

  const result = search.result
  const searchedZips = result ? result.query.zips.filter((z) => (result.parcelsByZip[z] ?? 0) > 0) : form.zips

  return (
    <>
      <PageHeader
        title="Market analysis"
        description="Recorded home sales from Fairfax County’s public records, searched by ZIP code, and an AI agent that answers from the same records."
        meta={
          <>
            <Badge tone="brand" icon={<Landmark className="size-3" aria-hidden />}>
              Fairfax County records, live
            </Badge>
            <Badge icon={<Lock className="size-3" aria-hidden />}>Staff only, not on the website</Badge>
          </>
        }
      />
      <MarketNav />

      <div className="space-y-6">
        <SearchCard form={form} setForm={setForm} search={search} onSearch={run} />
        <CmaAgentPanel zips={searchedZips} />
        {result ? (
          <Results result={result} version={search.version} updating={search.state === 'loading'} />
        ) : search.state !== 'error' ? (
          <Card>
            <CardBody className="flex items-center gap-3 text-sm text-ink-500">
              <Loader2 className="size-4 animate-spin" aria-hidden />
              Loading the county’s sales records…
            </CardBody>
          </Card>
        ) : null}
        <AboutData />
      </div>
    </>
  )
}

/* ------------------------------------------------------------------ */
/* Search                                                               */
/* ------------------------------------------------------------------ */

function SearchCard({
  form,
  setForm,
  search,
  onSearch,
}: {
  form: SearchForm
  setForm: (f: SearchForm) => void
  search: SearchState
  onSearch: (f: SearchForm) => void
}) {
  const [draft, setDraft] = useState('')
  const [zipError, setZipError] = useState<string | null>(null)
  const zipInputId = useId()
  const zipHintId = useId()
  const loading = search.state === 'loading'

  /** Adds the typed ZIP code; returns the new list, or null when it isn't valid. */
  const addDraft = (): string[] | null => {
    const zip = draft.trim()
    if (!zip) return form.zips
    if (!ZIP_PATTERN.test(zip)) {
      setZipError('Enter a five-digit ZIP code.')
      return null
    }
    setDraft('')
    if (form.zips.includes(zip)) return form.zips
    if (form.zips.length >= MAX_ZIPS) {
      setZipError(`Search up to ${MAX_ZIPS} ZIP codes at a time.`)
      return null
    }
    const zips = [...form.zips, zip]
    setForm({ ...form, zips })
    setZipError(null)
    return zips
  }
  const removeZip = (zip: string) => setForm({ ...form, zips: form.zips.filter((z) => z !== zip) })

  const submit = (e?: FormEvent) => {
    e?.preventDefault()
    const zips = addDraft()
    if (!zips) return
    if (zips.length === 0) {
      setZipError('Add at least one ZIP code.')
      return
    }
    onSearch({ ...form, zips })
  }

  const onZipKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      if (draft.trim()) addDraft()
      else submit()
    } else if ((e.key === ',' || e.key === ' ') && draft) {
      e.preventDefault()
      addDraft()
    } else if (e.key === 'Backspace' && !draft && form.zips.length) {
      removeZip(form.zips[form.zips.length - 1])
    }
  }

  const result = search.result
  return (
    <Card>
      <CardHeader title="Find sales by ZIP code" description="Market sales recorded by Fairfax County: the price, the date and the county’s details of each home." icon={<Search className="size-[18px]" aria-hidden />} />
      <CardBody>
        <form onSubmit={submit} className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_11rem_auto] lg:items-start">
          <div className="space-y-1.5">
            <label htmlFor={zipInputId} className="block text-sm font-medium text-ink-800">
              ZIP codes
            </label>
            <div
              className={cn(
                'flex min-h-[2.75rem] flex-wrap items-center gap-1.5 rounded-lg bg-white px-2 py-1.5 shadow-sm ring-1 ring-ink-200 ring-inset focus-within:ring-2 focus-within:ring-brand-500',
                zipError && 'ring-rose-400',
              )}
            >
              {form.zips.map((zip) => (
                <span key={zip} className="inline-flex items-center gap-1 rounded-md bg-brand-50 py-0.5 pr-0.5 pl-2 text-sm font-medium text-brand-900 tabular-nums ring-1 ring-brand-100 ring-inset">
                  {zip}
                  <button type="button" onClick={() => removeZip(zip)} className="rounded p-1 text-brand-700 hover:bg-brand-100 hover:text-brand-900" aria-label={`Remove ZIP code ${zip}`}>
                    <X className="size-3.5" aria-hidden />
                  </button>
                </span>
              ))}
              <input
                id={zipInputId}
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value.replace(/\D/g, '').slice(0, 5))
                  setZipError(null)
                }}
                onKeyDown={onZipKey}
                onBlur={() => draft.length === 5 && addDraft()}
                inputMode="numeric"
                autoComplete="postal-code"
                placeholder={form.zips.length ? 'Add another' : 'e.g. 22308'}
                aria-describedby={zipHintId}
                aria-invalid={zipError ? true : undefined}
                className="h-8 min-w-[7rem] flex-1 border-0 bg-transparent px-1 text-sm text-ink-900 placeholder:text-ink-500 focus:outline-none"
              />
            </div>
            {zipError ? (
              <p id={zipHintId} className="text-sm text-rose-600" role="alert">
                {zipError}
              </p>
            ) : (
              <p id={zipHintId} className="text-xs text-ink-500">
                Fairfax County ZIP codes, up to {MAX_ZIPS}. Press Enter to add one. The agent below searches only these.
              </p>
            )}
          </div>

          <Field label="Sold in the last" htmlFor="sales-period">
            <Select id="sales-period" value={form.months} onChange={(e) => setForm({ ...form, months: Number(e.target.value) })}>
              {PERIODS.map((p) => (
                <option key={p.months} value={p.months}>
                  {p.label}
                </option>
              ))}
            </Select>
          </Field>

          <div className="lg:pt-7">
            <Button type="submit" loading={loading} leftIcon={<Search className="size-4" aria-hidden />} className="w-full lg:w-auto">
              Search sales
            </Button>
          </div>

          <Checkbox
            className="lg:col-span-3"
            checked={form.includePending}
            onChange={(e) => setForm({ ...form, includePending: e.target.checked })}
            label="Include sales the county hasn’t verified yet"
            description="The newest few weeks of sales. They’re marked “Pending verification”."
          />
        </form>

        <div id="sales-search-status" aria-live="polite" className="mt-4 empty:hidden">
          {loading && search.step ? (
            <p className="inline-flex items-center gap-2 text-sm text-ink-600">
              <Loader2 className="size-4 animate-spin text-brand-700" aria-hidden />
              {stepLabels[search.step](listZips(form.zips))}
            </p>
          ) : search.state === 'error' ? (
            <Alert
              tone="danger"
              title="The search didn’t finish"
              action={
                <Button variant="secondary" size="sm" onClick={() => submit()}>
                  Try again
                </Button>
              }
            >
              {search.error}
            </Alert>
          ) : result ? (
            <ResultSummary result={result} />
          ) : null}
        </div>
      </CardBody>
    </Card>
  )
}

function ResultSummary({ result }: { result: SalesResult }) {
  const found = result.query.zips.filter((z) => !result.unknownZips.includes(z))
  return (
    <div className="space-y-3">
      {result.unknownZips.length > 0 && (
        <Alert tone="warning" title={`No homes found for ${listZips(result.unknownZips)} in Fairfax County’s records`}>
          The ZIP code may belong to the City of Alexandria, Arlington or another jurisdiction, which keep their own records, or it may be mistyped.
        </Alert>
      )}
      {found.length > 0 && (
        <p className="text-sm text-ink-600">
          <strong className="font-semibold text-ink-900">{pluralize(result.sales.length, 'market sale')}</strong> in {listZips(found)} between {formatDate(result.query.from)} and {formatDate(result.query.to)}
          {result.excluded > 0 && <> · {pluralize(result.excluded, 'non-market transfer')} left out (no-price deeds, family transfers, multi-parcel and lender sales)</>}.
        </p>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Results                                                              */
/* ------------------------------------------------------------------ */

/** Filters survive a new search (e.g. adding a ZIP code); the list's paging starts over. */
function Results({ result, version, updating }: { result: SalesResult; version: number; updating: boolean }) {
  const [type, setType] = useState<TypeFilter>('all')
  const [minPrice, setMinPrice] = useState('')
  const [maxPrice, setMaxPrice] = useState('')
  const [minSqft, setMinSqft] = useState('')
  const [maxSqft, setMaxSqft] = useState('')
  const [minBeds, setMinBeds] = useState('')
  const [builtFrom, setBuiltFrom] = useState('')
  const filtered = useMemo(
    () =>
      filterSales(result.sales, {
        propertyTypes: type === 'all' ? undefined : [type],
        minPrice: parseAmount(minPrice),
        maxPrice: parseAmount(maxPrice),
        minSqft: parseAmount(minSqft),
        maxSqft: parseAmount(maxSqft),
        minBeds: minBeds ? Number(minBeds) : null,
        builtFrom: builtFrom ? Number(builtFrom) : null,
      }),
    [result, type, minPrice, maxPrice, minSqft, maxSqft, minBeds, builtFrom],
  )
  const summary = summarizeSales(filtered)
  const counts = useMemo(() => {
    const c: Record<PropertyType, number> = { detached: 0, townhouse: 0, condo: 0, other: 0 }
    for (const s of result.sales) c[s.propertyType]++
    return c
  }, [result])
  const refined = type !== 'all' || !!(minPrice || maxPrice || minSqft || maxSqft || minBeds || builtFrom)
  const clear = () => {
    setType('all')
    setMinPrice('')
    setMaxPrice('')
    setMinSqft('')
    setMaxSqft('')
    setMinBeds('')
    setBuiltFrom('')
  }
  const zips = result.query.zips.filter((z) => !result.unknownZips.includes(z))
  const scope = `in ${listZips(zips)}, ${formatDate(result.query.from)} to ${formatDate(result.query.to)}`

  return (
    <section aria-labelledby="sales-results" className={cn('space-y-6 transition-opacity', updating && 'opacity-60')} aria-busy={updating || undefined}>
      <h2 id="sales-results" className="sr-only">
        Sales results
      </h2>

      <Card>
        <CardHeader
          title="Refine"
          description="Narrow the sales below and their figures. The agent searches with its own filters."
          icon={<SlidersHorizontal className="size-[18px]" aria-hidden />}
          action={
            refined ? (
              <Button variant="ghost" size="sm" onClick={clear}>
                Clear filters
              </Button>
            ) : undefined
          }
        />
        <CardBody className="space-y-4">
          <Segmented
            ariaLabel="Home type"
            value={type}
            onChange={setType}
            items={[{ value: 'all' as TypeFilter, label: 'All', count: result.sales.length }, ...TYPES.filter((t) => counts[t] > 0).map((t) => ({ value: t as TypeFilter, label: propertyTypeLabels[t], count: counts[t] }))]}
          />
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-6">
            <Field label="Min price" htmlFor="f-min-price">
              <Input id="f-min-price" inputMode="numeric" placeholder="Any" value={minPrice} onChange={(e) => setMinPrice(e.target.value)} />
            </Field>
            <Field label="Max price" htmlFor="f-max-price">
              <Input id="f-max-price" inputMode="numeric" placeholder="Any" value={maxPrice} onChange={(e) => setMaxPrice(e.target.value)} />
            </Field>
            <Field label="Min sq ft" htmlFor="f-min-sqft">
              <Input id="f-min-sqft" inputMode="numeric" placeholder="Any" value={minSqft} onChange={(e) => setMinSqft(e.target.value)} />
            </Field>
            <Field label="Max sq ft" htmlFor="f-max-sqft">
              <Input id="f-max-sqft" inputMode="numeric" placeholder="Any" value={maxSqft} onChange={(e) => setMaxSqft(e.target.value)} />
            </Field>
            <Field label="Bedrooms" htmlFor="f-beds">
              <Select id="f-beds" value={minBeds} onChange={(e) => setMinBeds(e.target.value)}>
                <option value="">Any</option>
                {[2, 3, 4, 5].map((n) => (
                  <option key={n} value={n}>
                    {n}+
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Built" htmlFor="f-built">
              <Select id="f-built" value={builtFrom} onChange={(e) => setBuiltFrom(e.target.value)}>
                <option value="">Any year</option>
                {[2020, 2015, 2010, 2000].map((y) => (
                  <option key={y} value={y}>
                    {y} or later
                  </option>
                ))}
              </Select>
            </Field>
          </div>
        </CardBody>
      </Card>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard label="Market sales" value={formatNumber(filtered.length)} icon={<House aria-hidden />} hint={refined ? `of ${formatNumber(result.sales.length)} found` : `in ${listZips(zips)}`} />
        <StatCard
          label="Median price"
          value={summary ? formatPriceShort(summary.medianPrice) : '—'}
          icon={<BadgeDollarSign aria-hidden />}
          tone="emerald"
          hint={summary ? `Range ${formatPriceShort(summary.minPrice)}–${formatPriceShort(summary.maxPrice)}` : 'No sales'}
        />
        <StatCard
          label="Median per sq ft"
          value={summary?.medianPricePerSqft != null ? formatPrice(summary.medianPricePerSqft) : '—'}
          icon={<Ruler aria-hidden />}
          tone="lavender"
          hint={summary?.averagePricePerSqft != null ? `Above grade · average ${formatPrice(summary.averagePricePerSqft)}` : 'Above grade'}
        />
        <StatCard
          label="Median size"
          value={summary?.medianSqft != null ? `${formatNumber(summary.medianSqft)} sq ft` : '—'}
          icon={<Database aria-hidden />}
          tone="amber"
          hint="Above-grade living area"
        />
      </div>

      <SalesList key={version} sales={filtered} scope={scope} />
    </section>
  )
}

/* ------------------------------------------------------------------ */
/* About                                                                */
/* ------------------------------------------------------------------ */

function AboutData() {
  return (
    <Card>
      <CardHeader title="About this data" icon={<Landmark className="size-[18px]" aria-hidden />} />
      <CardBody className="grid grid-cols-1 gap-6 text-sm leading-6 text-ink-700 lg:grid-cols-2">
        <div className="space-y-3">
          <p>
            Every figure comes from <strong className="font-semibold text-ink-900">Fairfax County’s public real-estate records</strong>, which the county publishes on Esri ArcGIS Online and
            this page reads live. No MLS or brokerage feed is involved.
          </p>
          <ul className="list-disc space-y-1 pl-5 marker:text-ink-400">
            <li>
              <strong className="font-semibold text-ink-900">Master Address Repository</strong>: the homes in each ZIP code and their parcel IDs.
            </li>
            <li>
              <strong className="font-semibold text-ink-900">Real Estate Sales</strong>: recorded sale prices and dates, and the county’s note on whether each was a market sale.
            </li>
            <li>
              <strong className="font-semibold text-ink-900">Real Estate Dwelling, Legal and Parcels</strong>: year built, bedrooms, bathrooms, style, living area, lot size and land use.
            </li>
          </ul>
        </div>
        <div className="space-y-3">
          <p>
            Only the county’s verified market sales are shown, plus, if you tick the box, its newest sales still pending verification. Transfers without a price, between relatives, of
            several parcels at once, or from lenders are left out.
          </p>
          <p>
            Square footage is <strong className="font-semibold text-ink-900">above-grade living area</strong>: the county leaves finished basements out, so prices per sq ft run higher than
            in listings that count them. The records have no asking prices, days on market or photos.
          </p>
          <p className="flex flex-wrap gap-x-4 gap-y-1">
            <a href={COUNTY_OPEN_DATA_URL} target="_blank" rel="noreferrer" className="font-medium text-brand-800 hover:underline">
              Fairfax County open data<span className="sr-only"> (opens in a new tab)</span>
            </a>
            <a href="https://icare.fairfaxcounty.gov/ffxcare/search/commonsearch.aspx?mode=address" target="_blank" rel="noreferrer" className="font-medium text-brand-800 hover:underline">
              County property search (iCARE)<span className="sr-only"> (opens in a new tab)</span>
            </a>
          </p>
        </div>
      </CardBody>
    </Card>
  )
}
