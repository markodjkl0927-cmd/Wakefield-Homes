import { useMemo, useState } from 'react'
import { ExternalLink, House } from 'lucide-react'
import { countyRecordUrl, propertyTypeLabels, type CountySale } from '@/lib/county/records'
import { formatDate, formatNumber, formatPrice, pluralize } from '@/lib/format'
import { Badge, Button, Card, CardHeader, EmptyState, Select, Table, TBody, TD, TH, THead } from '@/components/ui'

export type SalesSort = 'newest' | 'price-high' | 'price-low' | 'ppsf-high' | 'size'

const sortLabels: Record<SalesSort, string> = {
  newest: 'Newest first',
  'price-high': 'Price, high to low',
  'price-low': 'Price, low to high',
  'ppsf-high': 'Price per sq ft, high to low',
  size: 'Size, largest first',
}

const sorters: Record<SalesSort, (a: CountySale, b: CountySale) => number> = {
  newest: (a, b) => (a.saleDate < b.saleDate ? 1 : a.saleDate > b.saleDate ? -1 : b.price - a.price),
  'price-high': (a, b) => b.price - a.price,
  'price-low': (a, b) => a.price - b.price,
  'ppsf-high': (a, b) => (b.pricePerSqft ?? -1) - (a.pricePerSqft ?? -1),
  size: (a, b) => (b.sqft ?? -1) - (a.sqft ?? -1),
}

const PAGE = 25

function baths(s: CountySale): string | null {
  if (s.fullBaths == null) return null
  return s.halfBaths ? `${s.fullBaths}/${s.halfBaths} baths` : `${s.fullBaths} baths`
}

function RecordLink({ sale, compact }: { sale: CountySale; compact?: boolean }) {
  return (
    <a href={countyRecordUrl(sale.parcelId)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs font-medium whitespace-nowrap text-brand-800 hover:underline">
      {compact ? 'Record' : 'County record'}
      <ExternalLink className="size-3" aria-hidden />
      <span className="sr-only"> for {sale.address} (opens in a new tab)</span>
    </a>
  )
}

/** Market sales from the county's records: a table on wide screens, cards below. */
export function SalesList({ sales, scope }: { sales: CountySale[]; scope: string }) {
  const [sort, setSort] = useState<SalesSort>('newest')
  const [shown, setShown] = useState(PAGE)
  const sorted = useMemo(() => [...sales].sort(sorters[sort]), [sales, sort])
  const visible = sorted.slice(0, shown)

  return (
    <Card>
      <CardHeader
        title="Recorded sales"
        description={`${pluralize(sales.length, 'market sale')} ${scope}. Price per sq ft uses above-grade living area.`}
        icon={<House className="size-[18px]" aria-hidden />}
        action={
          sales.length > 1 ? (
            <div className="hidden sm:block">
              <label htmlFor="sales-sort" className="sr-only">
                Sort sales
              </label>
              <Select id="sales-sort" value={sort} onChange={(e) => setSort(e.target.value as SalesSort)} className="py-2 text-sm">
                {(Object.keys(sortLabels) as SalesSort[]).map((k) => (
                  <option key={k} value={k}>
                    {sortLabels[k]}
                  </option>
                ))}
              </Select>
            </div>
          ) : undefined
        }
      />
      {sales.length > 1 && (
        <div className="border-b border-ink-100 px-5 py-3 sm:hidden">
          <label htmlFor="sales-sort-phone" className="mb-1.5 block text-sm font-medium text-ink-800">
            Sort
          </label>
          <Select id="sales-sort-phone" value={sort} onChange={(e) => setSort(e.target.value as SalesSort)}>
            {(Object.keys(sortLabels) as SalesSort[]).map((k) => (
              <option key={k} value={k}>
                {sortLabels[k]}
              </option>
            ))}
          </Select>
        </div>
      )}

      {sales.length === 0 ? (
        <EmptyState compact icon={<House className="size-5" aria-hidden />} title="No sales match" description="Widen the filters above, or search a longer period." />
      ) : (
        <>
          <div className="hidden xl:block">
            <Table className="min-w-[900px]">
              <caption className="sr-only">
                Recorded market sales {scope}, {sortLabels[sort].toLowerCase()}
              </caption>
              <THead>
                <tr>
                  <TH>Home</TH>
                  <TH>Sold</TH>
                  <TH className="text-right">Price</TH>
                  <TH className="text-right whitespace-nowrap">
                    Per sq ft<span className="sr-only"> (above grade)</span>
                  </TH>
                  <TH>Size</TH>
                  <TH>Built</TH>
                  <TH className="text-right">Lot</TH>
                  <TH>
                    <span className="sr-only">County record</span>
                  </TH>
                </tr>
              </THead>
              <TBody>
                {visible.map((s) => (
                  <tr key={`${s.parcelId}|${s.saleDate}|${s.price}`}>
                    <TD className="max-w-[17rem]">
                      <p className="font-semibold text-ink-900">{s.address}</p>
                      <p className="text-xs text-ink-500">
                        {propertyTypeLabels[s.propertyType]} · {s.zip}
                      </p>
                      {s.subdivision && (
                        <p className="truncate text-xs text-ink-500" title={s.subdivision}>
                          {s.subdivision}
                        </p>
                      )}
                    </TD>
                    <TD className="whitespace-nowrap">
                      {formatDate(s.saleDate)}
                      {s.pending && (
                        <span className="mt-1 block">
                          <Badge tone="warning">Pending verification</Badge>
                        </span>
                      )}
                    </TD>
                    <TD className="text-right font-semibold whitespace-nowrap text-ink-900 tabular-nums">{formatPrice(s.price)}</TD>
                    <TD className="text-right whitespace-nowrap tabular-nums">{s.pricePerSqft != null ? formatPrice(s.pricePerSqft) : <span className="text-ink-400">—</span>}</TD>
                    <TD className="whitespace-nowrap tabular-nums">
                      {s.sqft != null ? `${formatNumber(s.sqft)} sq ft` : <span className="text-ink-400">—</span>}
                      <span className="block text-xs text-ink-500">{[s.beds != null ? `${s.beds} beds` : null, baths(s)].filter(Boolean).join(' · ') || '—'}</span>
                    </TD>
                    <TD className="whitespace-nowrap">
                      {s.yearBuilt ?? <span className="text-ink-400">—</span>}
                      <span className="block text-xs text-ink-500">{s.style ?? ''}</span>
                    </TD>
                    <TD className="text-right whitespace-nowrap tabular-nums">{s.lotSqft != null ? `${formatNumber(s.lotSqft)} sq ft` : <span className="text-ink-400">—</span>}</TD>
                    <TD>
                      <RecordLink sale={s} compact />
                    </TD>
                  </tr>
                ))}
              </TBody>
            </Table>
          </div>

          <ul className="grid grid-cols-1 gap-4 p-4 sm:grid-cols-2 sm:p-5 xl:hidden" aria-label="Recorded sales">
            {visible.map((s) => (
              <li key={`${s.parcelId}|${s.saleDate}|${s.price}`} className="flex flex-col rounded-xl bg-white p-4 ring-1 ring-ink-200 ring-inset">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="font-semibold text-ink-900">{s.address}</h3>
                    <p className="text-xs text-ink-500">
                      {propertyTypeLabels[s.propertyType]} · {s.zip}
                    </p>
                  </div>
                  {s.pending && <Badge tone="warning">Pending</Badge>}
                </div>
                <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
                  <Stat label={`Sold ${formatDate(s.saleDate)}`} value={formatPrice(s.price)} />
                  <Stat label="Per sq ft" value={s.pricePerSqft != null ? formatPrice(s.pricePerSqft) : '—'} sub="Above grade" />
                  <Stat label="Size" value={s.sqft != null ? `${formatNumber(s.sqft)} sq ft` : '—'} sub={[s.beds != null ? `${s.beds} beds` : null, baths(s)].filter(Boolean).join(' · ') || undefined} />
                  <Stat label="Built" value={s.yearBuilt ? String(s.yearBuilt) : '—'} sub={s.style ?? undefined} />
                </dl>
                <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-ink-100 pt-3 text-xs text-ink-500">
                  <span>{s.lotSqft != null ? `${formatNumber(s.lotSqft)} sq ft lot` : 'Lot size not recorded'}</span>
                  <RecordLink sale={s} />
                </div>
              </li>
            ))}
          </ul>

          {sorted.length > visible.length && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-ink-100 px-5 py-3 text-sm text-ink-500 sm:px-6">
              <span>
                Showing {visible.length} of {sorted.length}
              </span>
              <Button variant="secondary" size="sm" onClick={() => setShown((n) => n + PAGE)}>
                Show {Math.min(PAGE, sorted.length - visible.length)} more
              </Button>
            </div>
          )}
        </>
      )}
    </Card>
  )
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-ink-500">{label}</dt>
      <dd className="mt-0.5 font-semibold text-ink-900 tabular-nums">{value}</dd>
      {sub && <dd className="text-xs text-ink-500">{sub}</dd>}
    </div>
  )
}
