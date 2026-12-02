import { useLayoutEffect, useRef } from 'react'
import { NavLink } from 'react-router'
import { FileSpreadsheet, MapPin, Sparkles } from 'lucide-react'
import { cn } from '@/lib/cn'
import { useScrollFade } from '@/components/ui'

/** The two Market analysis pages, as underlined tabs (links, so each view has its own URL). */
export function MarketNav({ className }: { className?: string }) {
  const navRef = useRef<HTMLElement>(null)
  useScrollFade(navRef)
  // On phones the row scrolls sideways: start with the current tab fully in view.
  useLayoutEffect(() => {
    const nav = navRef.current
    const active = nav?.querySelector<HTMLElement>('[aria-current="page"]')
    if (!nav || !active || nav.scrollWidth <= nav.clientWidth) return
    const right = active.offsetLeft + active.offsetWidth - nav.offsetLeft
    if (right > nav.clientWidth) nav.scrollLeft = right - nav.clientWidth + 24
  }, [])

  const tab = ({ isActive }: { isActive: boolean }) =>
    cn(
      'inline-flex shrink-0 items-center gap-2 border-b-2 px-3 py-2.5 text-sm font-medium transition-colors',
      isActive ? 'border-brand-800 text-brand-900' : 'border-transparent text-ink-500 hover:border-ink-300 hover:text-ink-800',
    )
  return (
    // The baseline is an inset shadow the active tab's underline covers; a border plus -mb-px would overflow the
    // scroller by a pixel and show a stray vertical scrollbar.
    <nav
      ref={navRef}
      aria-label="Market analysis"
      className={cn('scrollbar-thin scroll-fade-x mb-6 flex gap-1 overflow-x-auto shadow-[inset_0_-1px_0_var(--color-ink-200)]', className)}
    >
      <NavLink to="/staff/market" end className={tab}>
        <FileSpreadsheet className="size-4" aria-hidden />
        Oronoco Street CMA
      </NavLink>
      <NavLink to="/staff/market/sales" className={tab}>
        <MapPin className="size-4" aria-hidden />
        Sales by ZIP code
        <span className="inline-flex items-center gap-1 rounded-full bg-lavender-100 px-1.5 py-0.5 text-[0.6875rem] leading-none font-semibold text-[#3f43a8]">
          <Sparkles className="size-3" aria-hidden />
          AI agent
        </span>
      </NavLink>
    </nav>
  )
}
