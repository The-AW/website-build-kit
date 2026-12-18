#!/usr/bin/env node
/**
 * Every gate the site already has, in one command, exactly as production would run them.
 *
 *   npm run check:all                     # production build (all its gates) + the static-assets file cap
 *   npm run check:all -- --deploy-dry-run # ... and `deploy:production:dry-run`: target validation + Wrangler dry run (needs Wrangler auth)
 *
 * `npm run check` stays `astro check` (types): the docs, CI and `build.mjs` call it by that name.
 *
 * ── WHY IT IS A PRODUCTION BUILD ───────────────────────────────────────────
 * `build.mjs production` is where the gates already live and in the order they must run: tells, astro
 * check, form, CMS, contact, media plan, copy and alt STRICT, env, sitemap, redirects, contrast, drift.
 * A second list here would be a second source of truth that drifts from it, so this only runs the
 * build and the one gate that is not part of it. When a gate is added to `build.mjs`, `check:all` has it.
 * Nothing is written to Cloudflare; the only side effects are `dist/`, `.aw/` and `.astro/`.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const RESET = '\x1b[0m';
const RED = '\x1b[31m';
const GREEN = '\x1b[32m';
const DIM = '\x1b[2m';

const here = (f) => fileURLToPath(new URL(f, import.meta.url));
const steps = [
  ['production build and its gates', [here('./build.mjs'), 'production']],
  ['static-assets file count', [here('./check-file-count.mjs')]],
  ...(process.argv.includes('--deploy-dry-run') ? [['production deploy dry-run', [here('./deploy-aw.mjs'), 'production', '--dry-run']]] : []),
];

for (const [label, argv] of steps) {
  console.log(`\n${DIM}check:all · ${label}${RESET}`);
  const run = spawnSync(process.execPath, argv, { stdio: 'inherit' });
  if (run.status !== 0) {
    console.error(`\n${RED}✗ check:all failed at: ${label}${RESET}\n`);
    process.exit(run.status ?? 1);
  }
}
console.log(`\n${GREEN}✓ check:all passed${RESET} ${DIM}${steps.length} step(s)${RESET}`);
