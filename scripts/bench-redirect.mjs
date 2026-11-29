#!/usr/bin/env node
// Measures how long a reqq.cc short link takes to answer with its redirect,
// next to two pages that skip the slug lookup, so the lookup's share can be
// told apart from the network's.
//
//   node scripts/bench-redirect.mjs https://reqq.cc/<slug> [--runs 40] [--gap 700] [--out file.md]
//
// Targets, asked in turn so they see the same network conditions:
//   cdn        /favicon.ico   served by Vercel's CDN; the proxy doesn't run
//   page       /about         the proxy runs but skips the slug work
//   redirect   /<slug>        rate limit + slug lookup + 302
//
// Each target is timed twice per run:
//   cold   a new connection, as for a visitor's first click: DNS, TCP and
//          TLS, then the wait for the response headers
//   warm   over a kept-alive connection: just the request and its answer
//
// Requests are HEAD, which the proxy never counts as a click, so nothing is
// written to the database. The gap keeps redirects well under the limit of
// 100 a minute per address (src/lib/rateLimit.ts).

import https from 'node:https';
import http from 'node:http';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { execSync } from 'node:child_process';

const USAGE =
  'usage: node scripts/bench-redirect.mjs <short link URL> [--runs 40] [--gap 700] [--out file.md]';

function parseArgs(argv) {
  const opts = { runs: 40, gap: 700, out: null, url: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--runs') opts.runs = Number(argv[++i]);
    else if (arg === '--gap') opts.gap = Number(argv[++i]);
    else if (arg === '--out') opts.out = argv[++i];
    else if (!arg.startsWith('--') && !opts.url) opts.url = arg;
    else throw new Error(`unknown option ${arg}\n${USAGE}`);
  }
  if (!opts.url) throw new Error(USAGE);
  if (!(opts.runs > 0) || !(opts.gap >= 0)) throw new Error(USAGE);
  return opts;
}

/** One HEAD request, with when each phase ended (ms after the start). */
function timedHead(url, agent) {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const start = performance.now();
    const at = () => performance.now() - start;
    const phases = { dns: null, tcp: null, tls: null };
    let reused = false;

    const req = lib.request(url, {
      method: 'HEAD',
      agent,
      headers: { 'user-agent': 'reqq-bench (scripts/bench-redirect.mjs)' },
    });
    req.setTimeout(15000, () => req.destroy(new Error('timed out')));
    req.on('socket', (socket) => {
      if (!socket.connecting) {
        reused = true;
        return;
      }
      socket.once('lookup', () => (phases.dns = at()));
      socket.once('connect', () => (phases.tcp = at()));
      socket.once('secureConnect', () => (phases.tls = at()));
    });
    req.on('response', (res) => {
      const headers = at(); // time to the response headers
      res.resume();
      res.on('end', () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          ms: headers,
          reused,
          phases,
        }),
      );
    });
    req.on('error', reject);
    req.end();
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Nearest-rank percentile of numbers. */
function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1];
}

/** "rl;dur=12.3, db;dur=4" → { rl: 12.3, db: 4 } */
function serverTiming(header) {
  const out = {};
  for (const part of String(header ?? '').split(',')) {
    const [name, ...params] = part.trim().split(';');
    const dur = params.map((p) => p.trim()).find((p) => p.startsWith('dur='));
    if (name && dur) out[name] = Number(dur.slice(4));
  }
  return out;
}

const fmt = (ms) => (ms == null ? '' : ms.toFixed(0));

function summarise(samples) {
  const ms = samples.map((s) => s.ms);
  if (ms.length === 0) return { n: 0 };
  return {
    n: ms.length,
    p50: percentile(ms, 50),
    p95: percentile(ms, 95),
    min: Math.min(...ms),
    max: Math.max(...ms),
  };
}

function median(values) {
  const present = values.filter((v) => v != null);
  return present.length ? percentile(present, 50) : null;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const shortLink = new URL(opts.url);
  const origin = shortLink.origin;
  const targets = [
    { name: 'cdn', url: new URL('/favicon.ico', origin) },
    { name: 'page', url: new URL('/about', origin) },
    { name: 'redirect', url: shortLink },
  ];

  // check the short link once before timing anything
  const probe = await timedHead(shortLink, false);
  if (probe.status === 429) throw new Error('rate limited (429): wait a minute');
  if (![301, 302, 307, 308].includes(probe.status)) {
    throw new Error(
      `${shortLink.href} answered ${probe.status}, not a redirect: is it a live short link?`,
    );
  }

  const results = new Map(
    targets.map((t) => [t.name, { cold: [], warm: [], meta: null }]),
  );
  // one kept-alive connection per target, opened before the timed runs
  const warmAgents = new Map(
    targets.map((t) => {
      const Agent = t.url.protocol === 'https:' ? https.Agent : http.Agent;
      return [t.name, new Agent({ keepAlive: true, maxSockets: 1 })];
    }),
  );
  for (const t of targets) await timedHead(t.url, warmAgents.get(t.name));

  process.stderr.write(`timing ${opts.runs} runs of ${targets.length} targets `);
  for (let run = 0; run < opts.runs; run++) {
    for (const t of targets) {
      const result = results.get(t.name);
      const cold = await timedHead(t.url, false);
      await sleep(opts.gap);
      const warm = await timedHead(t.url, warmAgents.get(t.name));
      await sleep(opts.gap);
      for (const sample of [cold, warm]) {
        if (sample.status === 429) {
          throw new Error('rate limited (429): raise --gap or lower --runs');
        }
      }
      result.cold.push(cold);
      if (warm.reused) result.warm.push(warm);
      result.meta ??= cold.headers;
    }
    process.stderr.write('.');
  }
  process.stderr.write('\n');
  for (const agent of warmAgents.values()) agent.destroy();

  // ── report ────────────────────────────────────────────────────────────
  const lines = [];
  const commit = (() => {
    try {
      return execSync('git rev-parse --short HEAD').toString().trim();
    } catch {
      return 'unknown';
    }
  })();
  lines.push(`# Redirect benchmark, ${new Date().toISOString().slice(0, 16)}Z`);
  lines.push('');
  lines.push(
    `\`node scripts/bench-redirect.mjs ${shortLink.origin}/<slug> --runs ${opts.runs} --gap ${opts.gap}\`` +
      ` from commit ${commit}, Node ${process.version}. HEAD requests, ms to the response headers, nearest-rank percentiles.`,
  );
  lines.push('');
  const where = results.get('redirect').meta?.['x-vercel-id'];
  if (where) {
    lines.push(
      `x-vercel-id \`${String(where).split('::').slice(0, -1).join('::')}::…\` (CDN location :: function region)`,
    );
    lines.push('');
  }

  lines.push('| target | connection | n | p50 | p95 | min | max |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: |');
  for (const t of targets) {
    for (const mode of ['cold', 'warm']) {
      const s = summarise(results.get(t.name)[mode]);
      lines.push(
        `| ${t.name} \`${t.url.pathname === shortLink.pathname ? '/<slug>' : t.url.pathname}\` | ${mode} | ${s.n} | ${fmt(s.p50)} | ${fmt(s.p95)} | ${fmt(s.min)} | ${fmt(s.max)} |`,
      );
    }
  }
  lines.push('');

  // where a cold request's time goes, medians
  lines.push(
    'Cold requests, median ms at the end of each phase (from the start of the request):',
  );
  lines.push('');
  lines.push('| target | DNS | TCP | TLS | headers |');
  lines.push('| --- | ---: | ---: | ---: | ---: |');
  for (const t of targets) {
    const cold = results.get(t.name).cold;
    lines.push(
      `| ${t.name} | ${fmt(median(cold.map((s) => s.phases.dns)))} | ${fmt(median(cold.map((s) => s.phases.tcp)))} | ${fmt(median(cold.map((s) => s.phases.tls)))} | ${fmt(median(cold.map((s) => s.ms)))} |`,
    );
  }
  lines.push('');

  // the proxy's own timings, when it sends a Server-Timing header
  const timings = results
    .get('redirect')
    .cold.concat(results.get('redirect').warm)
    .map((s) => serverTiming(s.headers['server-timing']));
  const names = [...new Set(timings.flatMap((t) => Object.keys(t)))];
  if (names.length) {
    lines.push('Server-Timing from the proxy (ms):');
    lines.push('');
    lines.push('| step | n | p50 | p95 |');
    lines.push('| --- | ---: | ---: | ---: |');
    for (const name of names) {
      const values = timings.map((t) => t[name]).filter((v) => v != null);
      lines.push(
        `| ${name} | ${values.length} | ${fmt(percentile(values, 50))} | ${fmt(percentile(values, 95))} |`,
      );
    }
    lines.push('');
  }

  const report = lines.join('\n');
  process.stdout.write(report + '\n');
  if (opts.out) {
    fs.writeFileSync(opts.out, report + '\n');
    process.stderr.write(`written to ${opts.out}\n`);
  }
}

main().catch((err) => {
  process.stderr.write(`${err.message}\n`);
  process.exit(1);
});
