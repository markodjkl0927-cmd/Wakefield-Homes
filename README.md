# Wakefield Homes — presentation prototype

A clickable presentation build of a new Wakefield Homes website, based on the current
[wakefieldhomeslc.com](https://wakefieldhomeslc.com) and the client's brief:

| Client asked for | Where it is |
| --- | --- |
| Same pages as the current site, same colors, no logo — just "Wakefield Homes" | Public site: Move In Ready Homes, Our Homes (Home Gallery, Build On Your Lot, Included Features, BOYL Price List, View My Home), About Us (Our Story, Awards, Memberships, Licenses, In the News), Our Communities, Our Reviews, Contact Us, Finance (Home Purchase, BOYL), VPDES. Text wordmark, royal-blue / periwinkle palette taken from the current site. |
| 3D live view of the homes on the homepage | Homepage "Walk around every home — live in 3D" section, plus 3D on every home, plan and owner page. Houses are generated in 3D from each plan's parameters (style, stories, roof, siding, porch, garage, colors); staff can also upload a real `.glb` model. |
| Access (Home Owners, Staff login) with dashboards | **Access** button in the header → Home Owners login or Staff login. |
| Home Owner dashboard: My Agreements, Homes, Appointment booking, Home maintenance (Gardening, Road Fixing, Make a Report, House Fix) | `/owner` |
| Staff dashboard: receive and update bookings, appointments and requests; update homes and enable 3D viewing | `/staff` |
| Super Admin: create / modify / delete home owner and staff accounts, manage all platform features | `/admin` (plus everything staff can do) |
| Oronoco Street CMA (the client's spreadsheet "CMA Oronoco Master Updated 11-4-26") | Staff → **Market analysis** (`/staff/market`): the 13 comparable homes, market figures and estimated prices for 1007, 1007½ and 1009 Oronoco Street. The defaults reproduce the spreadsheet; staff can switch between average, median, high and low price per sq ft, add appreciation and leave comparables out. Each Oronoco home's editor shows its estimate next to the price. Staff only (needs the "Edit homes" permission); the website still says "Price TBD". Data: `src/data/marketAnalysis.ts`. |
| CMA: an AI agent and a ZIP code search that sources homes from particular ZIP codes only (e.g. 22308, 22309), using Fairfax County's own records instead of an MLS feed | Staff → Market analysis → **Sales by ZIP code**: recorded market sales from the county's Master Address Repository, Real Estate Sales and Real Estate Dwelling records (plus lot size and land use), filterable by type, price, size, bedrooms and year built. The **CMA agent** (OpenAI's GPT-6.2 Sol) answers questions such as "estimate a new 3,500 sq ft home in 22308" from the same records, only in the ZIP codes selected, and links every home it names to the county's record. See [CMA agent](#cma-agent-ai) below. |

> This is a **front-end prototype for presenting**. Data lives in the browser (localStorage) and
> sign-in is simulated. The only server part is the optional CMA agent function (`api/`), which needs
> an API key. Do not put real customer data in it.

## Run it

```bash
npm install
npm run dev
```

Open http://localhost:5173. If your machine resolves `localhost` oddly, use `npm run dev -- --host 127.0.0.1` and open http://127.0.0.1:5173.

Production build (static files in `dist/`, deployable to Netlify or Vercel — SPA rewrites are included):

```bash
npm run build
npm run preview
```

## Demo accounts

All passwords are `demo1234`. The login pages also have one-click demo buttons, and the user menu in every dashboard can **switch demo account** or **reset demo data**.

| Role | Name | Email |
| --- | --- | --- |
| Home Owner | Daniel Ellis — one finished home, one under construction | daniel@example.com |
| Home Owner | Priya Raman | priya@example.com |
| Home Owner | Olivia Bennett | olivia@example.com |
| Staff | Sarah Mitchell — Customer Care Manager | sarah@wakefieldhomes.test |
| Staff | Tom Becker — Construction Manager | tom@wakefieldhomes.test |
| Super Admin | Alex Morgan | admin@wakefieldhomes.test |

## Suggested presentation flow (≈10 minutes)

1. **Homepage** — hero, then the live 3D section: switch between homes, rotate, try Dusk / Night.
2. **Move In Ready Homes → a home** — photos, 3D, payment estimator, inquiry form.
3. **Home Gallery → a plan** — filters, the plan page with its 3D model and Build On Your Lot price.
4. **Access → Home Owners** — sign in as Daniel. Show the overview, the change order *updated by staff* (sign it), book an appointment, file a *Gardening* or *Road fixing* request with a photo.
5. **Switch demo account → Staff** (user menu) — the new booking and request are waiting: confirm the booking, assign and reply to the request, open **Homes & 3D**, change a home's colors live and toggle 3D. Then open **Market analysis**: the Oronoco Street estimates from the CMA — switch to Median, untick a comparable, and use **Edit home** to jump to the listing. Switch to **Sales by ZIP code**: the live county sales for 22308 and 22309, filter to detached homes built since 2015, then ask the CMA agent for an estimate and open a cited parcel's county record.
6. **Switch → Super Admin** — create a home owner account and assign a home, change a staff permission, turn a feature off (e.g. maintenance requests) and show it disappear for owners, browse the activity log.
7. **Switch back to Daniel** — the confirmed appointment and staff reply are there.

## CMA agent (AI)

Staff → Market analysis → **Sales by ZIP code**. Two parts:

- **ZIP code search** (works without any key): the browser reads Fairfax County's open data on Esri ArcGIS Online.
  For the chosen ZIP codes it takes the residential parcels from the **Master Address Repository**, their recorded
  sales from **Real Estate Sales** (the county's verified market sales; optionally its newest ones still pending
  verification), and the home details from **Real Estate Dwelling**, **Legal** (lot size) and **Parcels** (land use).
  Code: `src/lib/county/records.ts`.
- **CMA agent**: an OpenAI model (`gpt-6.2-sol` by default) with three tools over the same records: `search_sales`,
  `get_property` and `estimate_value`. It can only search the ZIP codes in the filter (the tools refuse others), cites
  each home by parcel ID, and the page turns those citations into links to the county's iCARE record. Code:
  `server/cmaAgent.ts` (agent, OpenAI's Responses API), `api/cma-agent.ts` (the Vercel Function),
  `src/pages/staff/components/market/` (the panel).

**Switching the agent on.** It needs an OpenAI API key on the server:

1. In the OpenAI dashboard: add credits ([Billing](https://platform.openai.com/settings/organization/billing)),
   create a key ([API keys](https://platform.openai.com/settings/organization/api-keys)) and set a monthly budget
   ([Limits](https://platform.openai.com/settings/organization/limits), or the project's own settings).
2. Vercel → the project → Settings → Environment Variables → add `OPENAI_API_KEY` (Production and Preview), then
   redeploy. Until then the page shows "ready to switch on" and the ZIP code search still works.
3. Local development: copy `.env.example` to `.env.local` and fill in the key; `npm run dev` serves the agent at
   `/api/cma-agent` the same way (see `vite.config.ts`). `.env*` files are git-ignored.

Optional: `OPENAI_MODEL` picks another model, e.g. `gpt-6.2-astra` (more capable, about four times the price).
Never prefix these with `VITE_` — that would publish them in the website's JavaScript.

**Costs and limits.** Each question is a few model calls (typically 2–4) plus free county lookups: roughly
$0.03–$0.15 per question at GPT-6.2 Sol's $2 / $10 per million input / output tokens (reasoning is billed as output;
repeated prompt text at the cheaper cached rate). Answers are capped at 8 model calls and about two minutes. The
prototype has no server-side sign-in, so the endpoint is rate-limited per IP address (20 questions per 10 minutes);
also set a monthly budget in the OpenAI dashboard. The agent calls OpenAI with `store: false`, so responses aren't
kept for later retrieval, but questions and the county data the tools return are still sent to OpenAI: don't type
customers' personal details into the agent.

**What the records can't tell you**: asking prices, days on market, photos or interior finishes (no MLS), and
finished basement area (the county's square footage is above grade only).

## Project structure

```
src/
  App.tsx                 routes (public site, /owner, /staff, /admin)
  types.ts                domain model (homes, agreements, appointments, requests, users, settings…)
  data/                   real Wakefield content, 24 floor plans + prices, communities, photo URLs, the Oronoco Street CMA, demo seed data
  store/                  Zustand demo "backend" persisted to localStorage (+ toasts, confirm dialog)
  components/ui/          design-system components (buttons, forms, modals, tables, charts…)
  components/site/        public layout, header, footer, cards, hero
  components/portal/      dashboard layout, navigation, guards
  three/                  procedural 3D house viewer (three.js / react-three-fiber), GLB uploads (IndexedDB)
  pages/public|auth|owner|staff|admin
  lib/county/             Fairfax County records (ArcGIS queries) and the agent's request/answer format
api/
  cma-agent.ts            Vercel Function for the CMA agent (served by vite.config.ts in dev)
server/
  cmaAgent.ts             the agent: prompt, tools over the county records, streaming loop (OpenAI SDK)
scripts/
  shot.mjs                screenshot any route:  node scripts/shot.mjs /owner --as owner --mobile
  qa.mjs                  QA sweep: console errors, headings, overflow, axe accessibility, broken links
```

Stack: Vite, React 19, TypeScript, Tailwind CSS 4, React Router, Zustand, three.js / @react-three/fiber, lucide icons,
and the OpenAI SDK for the CMA agent's server function.

## Photos

Photos are the client's own, loaded from the current site's media library (`src/data/images.ts`).
That server is slow (1–9 s per image), so images fade in behind placeholders. For a smooth live
presentation, download them into `public/images/` and point `src/data/images.ts` at the local copies.

## Turning this into the real site

The prototype is structured so the store actions map one-to-one onto API endpoints. A production
version needs a real backend (accounts, roles, documents, scheduling, file storage), secure
authentication (the CMA agent endpoint in particular should then require a staff sign-in), e-signature, email/SMS
notifications and a CMS for listings.
