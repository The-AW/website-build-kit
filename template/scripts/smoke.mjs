#!/usr/bin/env node
/**
 * Smoke test a LIVE URL list: every page answers 200 and has a title, one H1, JSON-LD that parses,
 * no theme leftovers, and (on an Amazon site) its affiliate tag on every Amazon link.
 *
 *   npm run smoke -- https://example.com
 *   npm run smoke -- https://example.com --paths /,/melhor-x/ --affiliate-tag exemplo-20
 *   npm run smoke -- https://<alias>-<worker>.<account>.workers.dev --expect-noindex    # a preview
 *
 * URL list: `--paths a,b`, else the live sitemap, else the pages in dist/. Optional `smoke.json` at the
 * site root: { "affiliateTag": "exemplo-20", "paths": ["/", "/melhor-x/"] }; a flag wins over the file.
 * `--require-tag` fails (instead of warning) when Amazon links exist and no tag is configured.
 * Exits 1 on any failure and prints each, by URL.
 *
 * ── WHY THIS IS NOT `verify` ───────────────────────────────────────────────
 * `verify` is the go-live audit: eleven sections, a browser-grade look at one origin. This is the
 * ten-second check that runs after EVERY publish, on EVERY page, with no one reading it: a deploy
 * that returns 200 on the home page and a theme-less 500 everywhere else is green without it.
 *
 * ── a preview must be noindex; a live site must not ────────────────────────
 * `--expect-noindex` demands the X-Robots-Tag header (a preview that can be indexed is a duplicate of
 * the site). Without it, a noindex header or meta robots on the page FAILS: the silent way a staging
 * build ends up on a production host.
 */
import { existsSync, readFileSync } from 'node:fs';
import { discoverRoutes } from './lib/routes.mjs';
import { judgePage, judgeRun, parsePage, untaggedAmazonSite } from './lib/ship.mjs';

const RESET = '\x1b[0m';
const RED = '\x1b[31m';
const YELLOW = '\x1b[33m';
const GREEN = '\x1b[32m';
const DIM = '\x1b[2m';

const argv = process.argv.slice(2);
const flag = (name) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : undefined);
const origin = argv.find((a) => /^https?:\/\//.test(a))?.replace(/\/$/, '');
if (!origin) {
  console.error('usage: npm run smoke -- <https://live-host> [--paths /a/,/b/] [--affiliate-tag <tag>] [--expect-noindex] [--require-tag] [--limit N]');
  process.exit(1);
}

let file = {};
if (existsSync('smoke.json')) {
  try { file = JSON.parse(readFileSync('smoke.json', 'utf8')); } catch { console.error(`${RED}✗ smoke.json is not valid JSON${RESET}`); process.exit(1); }
}
const affiliateTag = flag('affiliate-tag') ?? file.affiliateTag;
const expectNoindex = argv.includes('--expect-noindex');
const limit = Number(flag('limit') ?? 0) || Infinity;
const explicit = (flag('paths')?.split(',').map((p) => p.trim()).filter(Boolean)) ?? file.paths;

let paths = explicit;
if (!paths?.length) {
  const { routes, source } = await discoverRoutes(origin);
  if (!source.startsWith('the deployed sitemap')) {
    console.warn(`${YELLOW}! no sitemap answered at ${origin}: checking ${routes.length ? `${routes.length} page(s) from ${source}` : 'only / (nothing else to list)'}. Pass --paths to check more.${RESET}`);
  }
  paths = routes.map((r) => (r.startsWith('http') ? new URL(r).pathname : r));
}
paths = [...new Set(['/', ...paths])].slice(0, limit);

async function get(path) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(origin + path, { redirect: 'manual', signal: AbortSignal.timeout(20000) });
      const out = { status: res.status, headers: res.headers, html: res.status === 200 ? await res.text() : '' };
      if (res.status === 200 || attempt) return out;
    } catch (error) {
      if (attempt) return { status: 0, headers: new Headers(), html: '', error: String(error.cause?.code ?? error.message) };
    }
    await new Promise((r) => setTimeout(r, 2000)); // a fresh deploy can lag at the edge for a moment
  }
}

console.log(`${DIM}smoke ${origin}: ${paths.length} page(s)${affiliateTag ? `, affiliate tag ${affiliateTag}` : ''}${expectNoindex ? ', expecting noindex (preview)' : ''}${RESET}`);
const parsed = [];
const failures = [];
let next = 0;
await Promise.all(Array.from({ length: 6 }, async () => {
  while (next < paths.length) {
    const path = paths[next++];
    const res = await get(path);
    const fails = judgePage(res, { affiliateTag, expectNoindex });
    if (res.status === 200) parsed.push(parsePage(res.html));
    for (const f of fails) failures.push({ path, f });
  }
}));
for (const f of judgeRun(parsed, { affiliateTag })) failures.push({ path: '(whole run)', f });

if (untaggedAmazonSite(parsed, { affiliateTag })) {
  const msg = 'Amazon links were found but no affiliate tag is configured (no smoke.json "affiliateTag" and no --affiliate-tag): the tag check did NOT run.';
  if (argv.includes('--require-tag')) failures.push({ path: '(whole run)', f: msg });
  else console.warn(`${YELLOW}! ${msg}${RESET}`);
}

if (failures.length) {
  console.error(`\n${RED}✗ smoke failed: ${failures.length} problem(s) on ${new Set(failures.map((x) => x.path)).size} page(s)${RESET}`);
  for (const { path, f } of failures.sort((a, b) => a.path.localeCompare(b.path)).slice(0, 60)) console.error(`  - ${path}  ${f}`);
  if (failures.length > 60) console.error(`  … and ${failures.length - 60} more`);
  /* exitCode, not process.exit: on Windows exiting with fetch sockets still closing aborts node (0xC0000409), so the exit code is lost. */
  process.exitCode = 1;
} else {
console.log(`${GREEN}✓ smoke passed${RESET} ${DIM}${paths.length} page(s): 200, title, one H1, JSON-LD parses, no theme leftovers${affiliateTag ? ', tag present' : ''}${RESET}`);
}
