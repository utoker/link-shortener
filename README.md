# reqq.cc

A free URL shortener with custom links, QR codes and click stats, built with Next.js 16 and Supabase.

[![CI](https://github.com/utoker/link-shortener/actions/workflows/ci.yml/badge.svg)](https://github.com/utoker/link-shortener/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Live:** [reqq.cc](https://reqq.cc)

![The reqq.cc home page: a box for a long link and a box for a custom name](docs/screenshot.png)

---

## About

reqq.cc turns long links into short ones. Anyone can shorten a link without an account. Signed-in users can also change where their links lead, delete them and see per-link click stats. It is ad-free, open source and in production at [reqq.cc](https://reqq.cc).

I rebuilt the original Prisma + PlanetScale version from scratch to learn the App Router (React 19 and `useActionState`) and to run Supabase's stack in production.

### v1 and v2

| v1 (2022)                                     | **v2** (rewritten in 2025, current)                      |
| --------------------------------------------- | -------------------------------------------------------- |
| Next.js 12, Pages Router                      | **Next.js 16**, App Router, React 19                     |
| Chakra UI                                     | **Tailwind CSS v4** and CSS modules                      |
| Prisma on PlanetScale (MySQL)                 | **Supabase Postgres**, SQL functions, row-level security |
| API routes and React Query                    | **Server Actions** and a **Proxy** (formerly Middleware) |
| NextAuth with GitHub sign-in                  | **Supabase Auth**: email and password, GitHub, Google    |

---

## Features

- 🔗 **Short links with or without an account.** Signed-in users own their links: they can change where a link leads or delete it. Links made without an account keep working.
- 📈 **Click counts and stats.** The Postgres function `record_click` adds each click in a single `UPDATE`, so simultaneous clicks are never lost. Each owned link has a stats page with the day, referring site, country and device of its clicks. No IP addresses or user agents are stored.
- 🛡️ **Safe Browsing checks.** New and edited links are checked with Google Safe Browsing, and every link is checked again each week. A link Google flags shows a warning page instead of redirecting.
- 🚫 **Link rules.** The form refuses links to local or private network addresses (`127.0.0.1`, `192.168.x.x`, `[::1]`), to other URL shorteners and to reqq.cc itself, and links with a user name or password in them.
- 🚦 **Rate limits** per IP address via Upstash Redis on redirects, link creation, editing and deletion, custom name checks, the link checker, and sign-in, sign-up and password resets.
- 🧰 **Free tools:** a QR code generator (`/qr-code-generator`) and a UTM link builder (`/utm-builder`) that run in the browser, and a link checker (`/link-checker`) that follows a link's redirects and asks Google Safe Browsing about where it ends.
- 🛂 **Row-level security.** Signed-in users act through Supabase with their own login, and RLS lets them read and delete only their own links. Nobody can create or edit a link through Supabase's API: those writes go only through server code that checks the URL first and uses the secret key. Redirect lookups go through `resolve_link`, a function that returns a slug's destination and whether it is blocked, and nothing else.

---

## What happens when someone opens a short link

`src/proxy.ts` (Next.js 16's Proxy, which Vercel runs before its CDN cache) answers every one-segment path like `reqq.cc/abc123` that isn't one of the site's own pages.

```mermaid
sequenceDiagram
    autonumber
    participant V as Visitor
    participant P as src/proxy.ts (Vercel)
    participant R as Upstash Redis
    participant C as Vercel Runtime Cache
    participant D as Supabase Postgres
    V->>P: GET reqq.cc/abc123
    par rate limit
        P->>R: under 100 a minute for this IP?
        R-->>P: yes or no
    and lookup
        P->>C: where does abc123 lead?
        alt cached in this region
            C-->>P: url, blocked
        else not cached
            C-->>P: miss
            P->>D: resolve_link('abc123')
            D-->>P: url, blocked (or no row)
        end
    end
    P-->>V: 302 to the url
    Note over V,P: or 429, /blocked, /404, 503
    P-)C: after the response: cache abc123 for 1 hour (if it was a miss)
    P-)D: after the response: record_click (people only)
```

1. **Rate limit and lookup at the same time.** The proxy asks Upstash whether this IP address is under 100 redirects a minute and, in parallel, looks the slug up, so it waits for the slower of the two rather than both. If Upstash doesn't answer within a second, the request is let through.
2. **Lookup: cache first.** Vercel's Runtime Cache keeps a copy per region, next to where the proxy runs. On a miss the proxy calls `resolve_link` in Supabase and caches the answer after responding. Editing, deleting, blocking or unblocking a link drops its cached copy in every region, and every copy expires after an hour.
3. **Answer.** Over the limit: 429. A link Google Safe Browsing flagged: the `/blocked` warning page. No such slug: the 404 page. Otherwise a `302` to the destination.
4. **Count the click after responding.** `waitUntil` keeps the function alive to call `record_click` with the server's secret key. Bots (link previews included), `HEAD` requests and requests without a user agent aren't counted.

Every short link answer carries a `Server-Timing` header with how long the rate limit (`rl`), the cache and the database (`db`) took.

---

## Performance

Redirect latency is measured, not estimated: `pnpm bench https://reqq.cc/<slug>` times a short link next to `/favicon.ico` (served by the CDN alone) and `/about` (the proxy runs but skips the slug work), each over a new connection and an open one. It sends `HEAD` requests, which are never counted as clicks. Results are in [`bench/`](bench/); they use [reqq.cc/bench](https://reqq.cc/bench), a short link to example.com kept for benchmarking.

A short link, before and after the per-region cache and running the rate limit and lookup at the same time (40 runs each, same machine, same link: [`before`](bench/2026-11-29-before.md), [`after`](bench/2026-11-29-after.md)):

| Short link (`/<slug>`) | New connection p50 / p95 | Open connection p50 / p95 |
| ---------------------- | ------------------------ | ------------------------- |
| Before                 | 442 / 524 ms             | 302 / 361 ms              |
| After                  | **220 / 299 ms**         | **71 / 91 ms**            |

For comparison, after: `/about` (the proxy runs but skips the lookup) took 194 / 307 ms and 70 / 115 ms, and `/favicon.ico` (the CDN alone) 170 / 312 ms and 46 / 64 ms.

- About 115 ms of a new connection goes to DNS, TCP and TLS before the request is even sent, which no server change can remove.
- The slug work (rate limit plus lookup) used to add about 230 ms at p50. Now a short link answers as fast as `/about`: the proxy's own `Server-Timing` total is 10 ms at p50 and 37 ms at p95.
- `Server-Timing` also showed where the proxy runs: in `iad1` (Washington, D.C.) for these requests, next to the Upstash database (us-east-1) and across the country from Supabase (us-west-1). That is why the lookup, not the rate limit, was the slow part.
- These numbers are for a link that is already cached in the region. A link's first visit in a region, or one after its copy expires, still asks Supabase: the first request after the deploy took 260 ms in the proxy (132 ms of it the database). Visitors whose nearest region is on the West Coast are now the far ones from Upstash; that hasn't been measured.

---

## Tech stack

| Layer      | Library or service                                                  |
| ---------- | ------------------------------------------------------------------- |
| Front end  | **React 19**, **Next.js 16**, **TypeScript**                        |
| Styling    | **Tailwind CSS v4**, CSS modules                                    |
| Components | **Radix UI** primitives                                             |
| Data       | **Supabase Postgres**: `links`, `click_events`, SQL functions, RLS  |
| Auth       | **Supabase Auth**: email and password, GitHub, Google               |
| Validation | **Zod** schemas, shared by the browser and the server               |
| State      | React context for the signed-in user and their links; `useActionState` for forms |
| Cache      | **Vercel Runtime Cache** for short link lookups                     |
| Rate limit | **Upstash Redis**                                                   |
| Checks     | **ESLint**, **Vitest**, **pgTAP**, **GitHub Actions**               |
| Link check | **Google Safe Browsing**                                            |
| Email      | **Resend**                                                          |
| Hosting    | **Vercel** (+ Vercel Cron)                                          |

---

## Local development

You need Node.js 24, pnpm, Docker (for the local Supabase) and the [Supabase CLI](https://supabase.com/docs/guides/local-development/cli/getting-started).

```bash
# 1. install
pnpm install

# 2. start Supabase locally: Postgres, Auth and the API in Docker. This applies
#    supabase/migrations to a fresh database and prints its URL and keys.
supabase start

# 3. copy the settings, then fill in the API URL, the anon (publishable) key and
#    the service_role (secret) key that `supabase start` printed
cp .env.example .env.local

# 4. run the dev server on http://localhost:3000
pnpm dev
```

Rate limiting needs an Upstash Redis database (the free tier is enough): put its REST URL and token in `.env.local`. Sign-up emails from the local Supabase are caught by Mailpit at http://localhost:54324.

### Checks

| Command          | What it does                                                    |
| ---------------- | --------------------------------------------------------------- |
| `pnpm lint`      | ESLint with the Next.js rules                                   |
| `pnpm typecheck` | TypeScript, without writing any files                           |
| `pnpm test`      | Vitest in watch mode                                            |
| `pnpm test:run`  | Vitest once                                                     |
| `pnpm test:db`   | pgTAP tests of the SQL and RLS policies (needs `supabase start`) |
| `pnpm bench`     | Redirect benchmark (see Performance)                            |

GitHub Actions (`.github/workflows/ci.yml`) runs lint, the type check and the tests on every push to `main` and on every pull request, and in a second job starts Supabase's Postgres, applies the migrations and runs the database tests.

### Database

`supabase/migrations/` builds the whole schema from an empty database: `20261026000000_baseline.sql` creates the tables, policies and functions as they were before the first tracked change, and the later migrations apply each change since.

`supabase/tests/database/` checks who can do what: anonymous visitors see no links, signed-in users read and delete only their own, nobody can create or edit links through the API, and only the server can count clicks.

### Environment variables

`.env.example` lists them all with comments.

**Needed to run**

| Variable                        | Example                   | Description                                       |
| ------------------------------- | ------------------------- | ------------------------------------------------- |
| `NEXT_PUBLIC_SUPABASE_URL`      | `https://xyz.supabase.co` | Your Supabase URL                                 |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | `eyJhbGciOi...`           | Public anon key                                   |
| `SUPABASE_SECRET_KEY`           | _(server only)_           | Secret key; the server saves links, counts clicks |
| `UPSTASH_REDIS_REST_URL`        | `https://xyz.upstash.io`  | Upstash Redis for rate limiting                   |
| `UPSTASH_REDIS_REST_TOKEN`      | _(server only)_           | Upstash Redis token                               |

**Optional**

| Variable                       | Example                      | Description                                                   |
| ------------------------------ | ---------------------------- | ------------------------------------------------------------- |
| `NEXT_PUBLIC_SITE_URL`         | `https://reqq.cc`            | Fallback origin for sign-up and password-reset email links    |
| `GOOGLE_SAFE_BROWSING_API_KEY` | _(server only)_              | Safe Browsing check on new and edited links; skipped if unset |
| `CRON_SECRET`                  | _(server only)_              | Bearer token Vercel Cron sends to the weekly link check       |
| `RESEND_API_KEY`               | _(server only)_              | Sends owner and alert emails for the weekly link check        |
| `ALERT_EMAIL`                  | `you@example.com`            | Where a link-check run with problems is reported              |
| `HEALTHCHECK_URL`              | `https://hc-ping.com/<uuid>` | healthchecks.io ping URL for the weekly link check            |

### Weekly link check

`vercel.json` schedules `GET /api/cron/link-check` every Monday at 06:00 UTC. It re-checks up to 10,000 links a run with Google Safe Browsing (those checked longest ago first), blocks links that turned unsafe, lifts blocks Google has cleared, and emails the owners of newly blocked links.

---

## Project structure (abridged)

```text
src/
  app/                # routes and pages
    actions/
      auth/           # sign-in, sign-up, password reset …
      data/           # createLink.ts, updateLink.ts, deleteLink.ts …
    api/cron/         # weekly link check endpoint
    auth/             # email-link callback and confirm routes
  lib/
    supabase/         # clients: browser, server (the user's login), public, admin (secret key)
    schemas/          # Zod form schemas
    appRoutes.ts      # the site's own top-level pages, which the proxy skips
    linkCache.ts      # per-region cache of short link destinations
    linkCheck.ts      # weekly Safe Browsing re-check
    publicAddress.ts  # is an IP address on the public internet?
    safeBrowsing.ts   # Google Safe Browsing lookups
    rateLimit.ts      # Upstash rate limiters
    email.ts          # Resend emails
  components/         # Radix-based UI
  styles/
    globals.css
  proxy.ts            # short link redirects (Next.js 16 Proxy, Node.js runtime)
supabase/
  migrations/         # the schema, from the baseline on
  tests/database/     # pgTAP tests of the SQL and RLS policies
  templates/          # sign-up and password reset emails
scripts/
  bench-redirect.mjs  # redirect benchmark
bench/                # benchmark results
.github/workflows/    # CI
```

---

## Contributing

1. Fork the repo
2. Create your feature branch: `git checkout -b feat/amazing-thing`
3. Make sure `pnpm lint`, `pnpm typecheck`, `pnpm test:run` and `pnpm test:db` pass
4. Commit your changes: `git commit -m "feat: amazing thing"`
5. Push to the branch: `git push origin feat/amazing-thing`
6. Open a pull request

---

## License

[MIT](LICENSE)

## Contact

Umut Toker · [utoker@gmail.com](mailto:utoker@gmail.com) · [LinkedIn](https://www.linkedin.com/in/utoker/)
