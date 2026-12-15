# Jízdní řád z a do Řeže

React/Vite aplikace pro zobrazení nejbližších odjezdů vlaků **S4** a autobusů **371** z a do Řeže přes **Golemio PID API**.

## Co to dělá

- 2 tabule (Do Prahy / Z Prahy), vlaky S4 + autobusy 371 sloučené
- dvousloupcový layout na desktopu, stacked na mobilu
- zpoždění a dopočtený čas příjezdu
- **date/time picker** — výběr data a času až 48 h dopředu, kam sahají data Golemia (live mód + plánovaný mód)
- auto-refresh v live módu
- dark/light theme
- responsivní design (mobile-first)

## Tech stack

- React 19 + TypeScript 6 + Vite 8
- Tailwind CSS 4
- Axios (HTTP client)
- Vitest (testy)
- ESLint 10 (flat config)
- Cloudflare Workers (static assets + API proxy)

## Rychlý start

```bash
git clone https://github.com/jankryh/nerad.git
cd nerad
cp .env.example .env   # doplň PID_API_KEY
npm install
npm run dev
```

Dev server běží na `http://localhost:3000`.

## Konfigurace

### Proxy režim (doporučený)

```bash
PID_API_KEY=your_api_key
VITE_PID_API_BASE_URL=/api
```

- frontend volá `/api/*`
- Vite dev proxy (lokálně) / Cloudflare Worker (produkce) přidá `X-Access-Token` server-side
- API klíč se nedostane do browser bundlu

### Přímý režim (jen lokální test)

```bash
VITE_PID_API_KEY=your_api_key
VITE_PID_API_BASE_URL=https://api.golemio.cz/v2
```

Klíč je veřejně dostupný klientovi — jen pro neveřejné demo.

## Deployment

Projekt běží na **Cloudflare Workers** (static assets + Worker) na `https://nerad.kryhut.dev`.

### Cloudflare setup

```bash
npx wrangler login
npx wrangler secret put PID_API_KEY   # Golemio API klíč
npm run deploy                        # vite build + wrangler deploy
```

- `wrangler.jsonc` — assets z `dist/`, SPA fallback, `/api/*` jde přes Worker, custom domain `nerad.kryhut.dev`
- `worker/index.js` — routuje `/api/departureboards` a `/api/vehicleposition` na handlery v `api/`, edge cache podle `s-maxage`
- bezpečnostní hlavičky v `public/_headers`
- lokálně s API: `cp .env .dev.vars && npm run dev:worker` (http://localhost:8787)

Handlery v `api/` proxují requesty na `https://api.golemio.cz/v2/*` a validují parametry.

### CI

GitHub Actions (`.github/workflows/ci.yml`) — lint, build, testy na každém push/PR.

## Struktura

```
src/
├── api/pidApi.ts              API vrstva (PID volání, cache, filtrování, plánované dotazy)
├── components/
│   ├── DateTimePicker.tsx     Výběr data/času (live vs plánovaný mód)
│   ├── DepartureBoard.tsx     Tabule odjezdů
│   ├── DepartureGrid.tsx      Grid layout (2 sloupce na desktopu)
│   ├── Header.tsx             Hlavička + date picker + status
│   └── ThemeSelector.tsx      Přepínač theme
├── contexts/ThemeContext.tsx   Dark/light theme
├── hooks/
│   └── useDepartures.ts       Fetch odjezdů (live + plánovaný mód)
├── utils/
│   ├── timeCalculations.ts    Časy příjezdů, travel time cache
│   └── logger.ts              Debug logger
├── constants.ts               Konfigurace (zastávky, linky, TTL, timeouty)
├── types.ts                   TypeScript typy
└── App.tsx                    Root komponenta
```

## Skripty

```bash
npm run dev       # dev server
npm run build     # tsc + vite build
npm run lint      # ESLint
npm run test      # Vitest
npm run preview   # preview produkčního buildu
```

## Debug

```bash
VITE_DEBUG=true   # verbose logování do konzole
```

## Licence

MIT
