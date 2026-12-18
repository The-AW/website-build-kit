#!/usr/bin/env node
/**
 * Upload the current branch as a NON-PRODUCTION Worker version with a preview alias, noindex, and print
 * the URL to put in the pull request.
 *
 *   npm run preview:share -- <CODE>            # CODE = the Tarefas code, e.g. ORG-SHIP-KIT
 *   npm run preview:share -- <CODE> --dry-run  # everything but the upload
 *
 * It runs `wrangler versions upload --preview-alias <code>`: the version is stored and addressable at
 * `https://<alias>-<worker>.<account>.workers.dev`, and it is NEVER deployed, so no visitor of any real
 * host sees it. Anyone with the link can open the branch without a laptop, a build or a login.
 *
 * ── WHY THE STAGING WORKER, NOT THE PRODUCTION ONE ─────────────────────────
 * Preview URLs are served on workers.dev. The kit keeps `preview_urls: false` on every deploy
 * (validateWranglerDeployConfig) so no production version is ever reachable on an alternate hostname,
 * and `versions upload` to the production Worker would have to turn that on. The staging Worker is
 * already a noindex copy of the site (staging-headers.mjs), so a preview is a version of IT: built as
 * `staging`, uploaded to `targets.workers.staging`, uploaded with `preview_urls: true` in a config copy
 * written next to the real one. The deploy scripts never read that copy.
 *
 * ── the noindex header is checked, not assumed ────────────────────────────────────────
 * The staging build writes `X-Robots-Tag: noindex` into `_headers`. This script reads the file back
 * before the upload and adds the header itself if a site's build lost it; then, after the upload, runs
 * `smoke --expect-noindex` against the preview URL, so a preview that could be indexed fails here.
 *
 * Does not change staging or production: the staging Worker keeps its deployed version.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMigrationManifest, validateMigrationManifest, validateWranglerDeployConfig, contactRuntime } from './lib/aw-migration.mjs';
import { readCommit, stampArgs } from './lib/release-gate.mjs';
import { headersSendNoindex, previewAlias, previewUrlFrom, withNoindexHeader } from './lib/ship.mjs';

const RESET = '\x1b[0m';
const RED = '\x1b[31m';
const GREEN = '\x1b[32m';
const DIM = '\x1b[2m';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const code = args.find((a) => !a.startsWith('--'));

function refuse(message, details = []) {
  console.error(`\n${RED}✗ ${message}${RESET}`);
  for (const d of details) console.error(`  - ${d}`);
  console.error('');
  process.exit(1);
}

if (!code) refuse('usage: npm run preview:share -- <CODE> [--dry-run]   (CODE: the Tarefas task code; it becomes the preview alias)');

let manifest;
try { manifest = readMigrationManifest(); } catch (error) { refuse(error.message); }
const target = validateMigrationManifest(manifest, 'staging', { phase: 'deploy' });
if (!target.ok) refuse('invalid staging target in aw-migration.json', target.errors);
if (target.worker === manifest.targets.workers.production) refuse('the staging Worker resolves to the production Worker; refusing.');
const alias = previewAlias(code, target.worker);
if (!alias.ok) refuse(alias.error);

const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const run = (command, argv, label, options = {}) => {
  const result = spawnSync(command, argv, { stdio: options.capture ? ['inherit', 'pipe', 'pipe'] : 'inherit', encoding: 'utf8', shell: process.platform === 'win32' });
  if (options.capture) { process.stdout.write(result.stdout ?? ''); process.stderr.write(result.stderr ?? ''); }
  if (result.status !== 0) refuse(`${label} failed; nothing was uploaded.`);
  return `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
};

console.log(`${DIM}preview ${alias.alias} → Worker ${target.worker} (${target.accountId}), a version that is never deployed${RESET}`);
run(npx, ['--no-install', 'wrangler', 'whoami'], 'Wrangler identity check');
run(process.execPath, [fileURLToPath(new URL('./build.mjs', import.meta.url)), 'staging'], 'staging build');

const base = `.aw/wrangler-staging.jsonc`;
const selected = contactRuntime(manifest) ? 'dist/server/wrangler.json' : base;
if (!existsSync(selected)) refuse(`expected generated config ${selected} is missing after the build.`);
const config = JSON.parse(readFileSync(selected, 'utf8'));
const errors = validateWranglerDeployConfig(config, target, { requireWorkerEntrypoint: true });
if (errors.length) refuse(`${selected} does not match the manifest's staging target.`, errors);

const headersFile = ['dist/client/_headers', 'dist/_headers'].find(existsSync);
if (!headersFile) refuse('no _headers in the build output, so the preview would carry no noindex header.');
const headers = readFileSync(headersFile, 'utf8');
if (!headersSendNoindex(headers)) {
  writeFileSync(headersFile, withNoindexHeader(headers));
  console.log(`${DIM}added X-Robots-Tag: noindex to ${headersFile} (the staging build had not written it)${RESET}`);
}

/* The one change from the deploy config: preview URLs on. Written beside it so its relative paths still resolve. */
const previewConfig = join(dirname(selected), selected.endsWith('.jsonc') ? 'wrangler-preview.jsonc' : 'wrangler-preview.json');
writeFileSync(previewConfig, `${JSON.stringify({ ...config, preview_urls: true }, null, 2)}\n`);

const stamp = stampArgs(readCommit(), { windowsShell: process.platform === 'win32' });
const upload = ['--no-install', 'wrangler', 'versions', 'upload', '--config', previewConfig, '--preview-alias', alias.alias, ...stamp];
if (dryRun) {
  console.log(`${DIM}dry-run: would run npx ${upload.join(' ')}${RESET}`);
  console.log(`${GREEN}✓ preview:share dry-run passed${RESET} ${DIM}nothing was uploaded${RESET}`);
  process.exit(0);
}
const output = run(npx, upload, 'versions upload', { capture: true });
const url = previewUrlFrom(output);
if (!url) refuse('the upload finished but Wrangler printed no workers.dev preview URL.', ['Is preview_urls allowed on this account, and has it a workers.dev subdomain? Read the Wrangler output above.']);

console.log(`\n${GREEN}✓ preview${RESET} ${url}`);
const smoke = spawnSync(process.execPath, [fileURLToPath(new URL('./smoke.mjs', import.meta.url)), url, '--expect-noindex'], { stdio: 'inherit' });
if (smoke.status !== 0) refuse(`the preview at ${url} failed its smoke check; do not share it.`);
console.log(`\nPut this in the PR: Preview: ${url}   (noindex, not deployed; version of ${target.worker}, alias ${alias.alias})`);
