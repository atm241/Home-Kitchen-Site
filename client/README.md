# Simmer client

The React front end (Vite, TypeScript, CSS Modules). In Docker it's built and
served by nginx, which also proxies `/api` and `/uploads` to the server
(`nginx.conf`). Needs Node 24 (`nvm use` reads `.nvmrc`).

- `npm run dev`: dev server on http://localhost:3000. It forwards `/api` and
  `/uploads` to the API on :5001 (set `API_PROXY_TARGET` to point elsewhere),
  so no client `.env` is needed.
- `npm run build`: typecheck, then a production build into `build/`.
- `npm test`: unit tests (Vitest). `npm run lint`: ESLint, warnings fail it.
- `npm run preview`: serve the production build locally.

Layout: `src/pages/` (one folder per screen), `src/components/`,
`src/services/api.ts` (every API call), `src/index.css` (design tokens),
`src/service-worker.ts` (offline caching, built by vite-plugin-pwa).

See [DEVELOPMENT.md](../DEVELOPMENT.md) for the full dev setup.
