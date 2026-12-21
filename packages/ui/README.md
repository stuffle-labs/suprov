# @suprov/ui

The suprov dashboard: Vite + React 19 + TypeScript + Tailwind 4. Its screens are connect, onboarding, providers, routing, usage and connect-a-client.

```bash
npm run build -w @suprov/ui   # typecheck + vite build → packages/ui/dist (also part of the root `npm run build`)
npm run dev -w @suprov/ui     # dev server; proxies /v1, /admin, /healthz to a gateway on 127.0.0.1:8787
npm test                      # root vitest run includes the `ui` project (jsdom)
```

`suprov start` serves `packages/ui/dist` automatically when it exists. Use `--ui-dir` or `SUPROV_UI_DIR` to choose another build, or `SUPROV_NO_UI=1` to serve no UI. The `/v1`, `/admin` and `/healthz` paths stay reserved for the API.

- **Auth:**
  - Paste the local access token, or open the `#token=…` link printed by `suprov start`.
  - The fragment is read once and stripped from the address bar.
  - The token is kept in `sessionStorage` only.
- **Search:**
  - **⌘K** / **Ctrl+K** (or **/** outside text fields, or **Search…** in the sidebar) opens a command palette over pages, page sections, routing settings, providers, keys (labels only), models across providers (`/v1/models`) and actions (Add key to …, Toggle theme, Lock).
  - ↑/↓ move, Enter opens, Esc closes, Tab / Shift+Tab switch scope. Ranking is fuzzy and typo-tolerant (`src/lib/fuzzy.ts`, no dependencies) with a small boost for recent items (kept in `localStorage`).
  - Providers and Get started have a filter box (provider names, ids and the models each serves: type `gemini-2.5-flash` to see which providers have it) and chips for status, tier, capability and key. Filters live in the URL (`q`, `model`, `status`, `tier`, `cap`, `key`, `all`).
  - Sources and facets are tables in `src/lib/search.ts`. Nothing typed into a search box is executed or sent anywhere.
- **Theme:** design tokens are CSS variables in `src/styles.css`, light and dark via `data-theme`. The Tailwind default palette is disabled, so only those tokens can be used.
- **Brand guard:**
  - `scripts/brand-guard.mjs` runs as a Vite plugin after every build.
  - It hashes every token in `dist/` and compares it with the deny-list hashes in `scripts/check-public.mjs`. Any hit fails the build.
  - Run it alone with `npm run check:brand -w @suprov/ui`.
