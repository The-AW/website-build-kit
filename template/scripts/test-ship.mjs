/**
 * Proves the publish path decides correctly: the production lock refuses what it must, the preview
 * alias and noindex rules hold, and `smoke` fails on the pages it must fail on.
 *
 *   npm run test:ship
 *
 * Every smoke case asserts BOTH directions (the good page passes, the same page with one fault fails):
 * a check that only ever sees a broken page cannot tell "works" from "always fires". The lock cases run
 * against real git repositories in a temp directory, with a local bare repo as `origin`.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { describeGate, recordSmokeSkipped, releaseGate } from './lib/release-gate.mjs';
import { headersSendNoindex, judgePage, judgeRun, parsePage, previewAlias, previewUrlFrom, untaggedAmazonSite, withNoindexHeader } from './lib/ship.mjs';

const SCRIPTS = fileURLToPath(new URL('.', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'kit-ship-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

/* ── the production lock (release-gate.mjs, what deploy:production calls first) ───────────────── */

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const GIT_ID = ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false'];
const commit = (cwd, file, text) => { writeFileSync(join(cwd, file), text); git(cwd, 'add', '-A'); git(cwd, ...GIT_ID, 'commit', '-qm', `edit ${file}`); };

function repo(name) {
  const origin = join(scratch, `${name}.git`);
  const work = join(scratch, name);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, work], { stdio: 'ignore' });
  git(work, 'checkout', '-q', '-b', 'main');
  commit(work, 'a.txt', 'one');
  git(work, 'push', '-q', '-u', 'origin', 'main');
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  return work;
}
const gateIn = (cwd) => { const was = process.cwd(); process.chdir(cwd); try { return releaseGate(); } finally { process.chdir(was); } };

describe('deploy:production lock (HEAD must equal origin/<default> and the tree must be clean)', () => {
  it('passes on a clean checkout of origin/main', () => {
    const g = gateIn(repo('ok'));
    assert.equal(g.ok, true, JSON.stringify(g.problems));
    assert.equal(g.defaultBranch, 'main');
  });

  it('refuses a dirty tree: a modified file, and an untracked one', () => {
    const w = repo('dirty');
    writeFileSync(join(w, 'a.txt'), 'changed');
    assert.match(gateIn(w).problems[0].what, /working tree is not clean: 1 uncommitted/);
    git(w, 'checkout', '--', 'a.txt');
    writeFileSync(join(w, 'new.txt'), 'x');
    assert.equal(gateIn(w).ok, false);
  });

  it('refuses a commit that is not pushed (ahead of origin/main)', () => {
    const w = repo('ahead');
    commit(w, 'b.txt', 'two');
    const g = gateIn(w);
    assert.equal(g.ok, false);
    assert.match(g.problems[0].what, /not pushed/);
  });

  it('refuses a checkout that is behind origin/main (a rollback past merged work)', () => {
    const w = repo('behind');
    commit(w, 'b.txt', 'two');
    git(w, 'push', '-q', 'origin', 'main');
    git(w, 'reset', '-q', '--hard', 'HEAD~1');
    const g = gateIn(w);
    assert.equal(g.ok, false);
    assert.match(g.problems[0].what, /1 commit\(s\) behind/);
  });

  it('refuses an unmerged branch (beside origin/main)', () => {
    const w = repo('beside');
    git(w, 'checkout', '-q', '-b', 'feature');
    commit(w, 'b.txt', 'two');
    git(w, 'push', '-q', 'origin', 'feature');
    const g = gateIn(w);
    assert.equal(g.ok, false);
    assert.match(g.problems[0].what, /branch feature\) is not origin\/main/);
    assert.match(describeGate(g).headline, /production deploys only from origin\/main/);
  });

  it('refuses a directory that is not a git repository', () => {
    const dir = join(scratch, 'plain');
    mkdirSync(dir);
    assert.match(gateIn(dir).problems[0].what, /not a git repository/);
  });
});

/* ── preview alias and noindex ───────────────────────────────────────────────────────────────── */

describe('preview:share alias and noindex', () => {
  it('turns a task code into a DNS-safe alias', () => {
    assert.deepEqual(previewAlias('ORG-SHIP-KIT', 'site-staging'), { ok: true, alias: 'org-ship-kit', error: null });
    assert.equal(previewAlias('org_ship.kit').alias, 'org-ship-kit');
  });
  it('refuses an empty code, an unsafe code, and one too long for the hostname label', () => {
    assert.equal(previewAlias('').ok, false);
    assert.equal(previewAlias('ORG/SHIP').ok, false);
    assert.equal(previewAlias('-bad').ok, false);
    assert.equal(previewAlias('a'.repeat(40), 'w'.repeat(30)).ok, false);
    assert.equal(previewAlias('a'.repeat(30), 'w'.repeat(30)).ok, true);
  });
  it('adds a catch-all noindex only when the _headers file lacks one', () => {
    const none = '/fonts/*\n  Cache-Control: x\n';
    assert.equal(headersSendNoindex(none), false);
    const added = withNoindexHeader(none);
    assert.equal(headersSendNoindex(added), true);
    assert.equal(withNoindexHeader(added), added, 'idempotent');
    assert.equal(headersSendNoindex('/*\n  X-Robots-Tag: noindex\n'), true);
    assert.equal(headersSendNoindex('/blog/*\n  X-Robots-Tag: noindex\n'), false, 'a noindex on one path is not on every path');
  });
  it('reads the preview URL out of Wrangler output', () => {
    assert.equal(previewUrlFrom('Version Preview Alias URL: https://org-ship-kit-site-staging.acct.workers.dev\n'), 'https://org-ship-kit-site-staging.acct.workers.dev');
    assert.equal(previewUrlFrom('no url'), null);
  });
});

/* ── smoke: parsing and judging ──────────────────────────────────────────────────────────────── */

const TAG = 'exemplo-20';
const page = ({ title = '<title>Melhor X</title>', h1 = '<h1>Melhor X</h1>', ld = '<script type="application/ld+json">{"@type":"WebSite"}</script>', body = `<a href="https://www.amazon.com.br/dp/B0TEST?tag=${TAG}">comprar</a>` } = {}) =>
  `<!doctype html><html><head>${title}${ld}</head><body>${h1}${body}</body></html>`;
const res = (html, { status = 200, headers = {} } = {}) => ({ status, html, headers: new Headers(headers) });
const opts = { affiliateTag: TAG };

describe('smoke: one page', () => {
  it('passes a good page', () => assert.deepEqual(judgePage(res(page()), opts), []));
  it('fails a non-200', () => assert.match(judgePage(res('', { status: 500 }), opts)[0], /HTTP 500/));
  it('fails a missing title', () => assert.match(judgePage(res(page({ title: '' })), opts).join(), /no <title>/));
  it('fails no H1, two H1s and an empty H1', () => {
    assert.match(judgePage(res(page({ h1: '' })), opts).join(), /no <h1>/);
    assert.match(judgePage(res(page({ h1: '<h1>a</h1><h1>b</h1>' })), opts).join(), /2 <h1>/);
    assert.match(judgePage(res(page({ h1: '<h1> <span></span> </h1>' })), opts).join(), /empty/);
  });
  it('fails JSON-LD that is missing or does not parse', () => {
    assert.match(judgePage(res(page({ ld: '' })), opts).join(), /no JSON-LD/);
    assert.match(judgePage(res(page({ ld: '<script type="application/ld+json">{"@type": }</script>' })), opts).join(), /does not parse/);
  });
  it('fails an Amazon link without the tag, or with another one; ignores non-Amazon links', () => {
    assert.match(judgePage(res(page({ body: '<a href="https://www.amazon.com.br/dp/B0TEST">x</a>' })), opts).join(), /without tag=exemplo-20/);
    assert.match(judgePage(res(page({ body: '<a href="https://www.amazon.com.br/dp/B0TEST?tag=outro-20">x</a>' })), opts).join(), /without tag/);
    assert.deepEqual(judgePage(res(page({ body: '<a href="https://example.org/amazon.com.br">x</a>' })), opts), []);
    assert.deepEqual(judgePage(res(page({ body: '<a href="https://www.amazon.com.br/dp/B0TEST">x</a>' })), {}), [], 'no tag configured = not an Amazon site');
  });
  it('fails theme leftovers but not migrated uploads', () => {
    assert.match(judgePage(res(page({ body: '<link href="/wp-content/themes/generatepress/style.css">' })), opts).join(), /theme leftover/);
    assert.match(judgePage(res(page({ body: '<div class="gb-container gb-container-1a2b">x</div>' })), opts).join(), /theme leftover/);
    assert.deepEqual(judgePage(res(page({ body: '<img src="/wp-content/uploads/2024/a.webp">' })), opts), []);
  });
  it('a live page must not be noindex; a preview must be', () => {
    assert.match(judgePage(res(page(), { headers: { 'x-robots-tag': 'noindex' } }), opts).join(), /must be indexable/);
    assert.match(judgePage(res(page({ ld: '<meta name="robots" content="noindex"><script type="application/ld+json">{}</script>' })), opts).join(), /must be indexable/);
    const preview = { ...opts, expectNoindex: true };
    assert.deepEqual(judgePage(res(page(), { headers: { 'x-robots-tag': 'noindex, nofollow' } }), preview), []);
    assert.match(judgePage(res(page()), preview).join(), /header on a preview/);
  });
});

describe('smoke: Amazon links with no tag configured', () => {
  it('is detected, and is not when a tag is configured or no Amazon link exists', () => {
    const withLink = [parsePage(page())];
    assert.equal(untaggedAmazonSite(withLink, {}), true);
    assert.equal(untaggedAmazonSite(withLink, { affiliateTag: TAG }), false);
    assert.equal(untaggedAmazonSite([parsePage(page({ body: '<p>x</p>' }))], {}), false);
  });
});

describe('--skip-smoke record', () => {
  it('appends the reason, commit and date to BUILD-STATE.md', () => {
    const dir = mkdtempSync(join(scratch, 'skip-'));
    const file = join(dir, 'BUILD-STATE.md');
    writeFileSync(file, '# Build state');
    recordSmokeSkipped({ reason: 'edge  down\nretry later', worker: 'w', siteUrl: 'https://x.example', commit: { sha: 'abc123' }, file, now: new Date('2026-12-17T00:00:00Z') });
    const text = readFileSync(file, 'utf8');
    for (const part of ['# Build state\n', 'without the live smoke check · 2026-12-17T00:00:00.000Z', 'abc123', 'edge down retry later', 'npm run smoke -- https://x.example']) assert.ok(text.includes(part), part);
  });
});

describe('smoke: the whole run', () => {
  it('fails an empty URL list and a site where no page carries the tag', () => {
    assert.match(judgeRun([], opts)[0], /empty/);
    assert.match(judgeRun([parsePage(page({ body: '<p>none</p>' }))], opts)[0], /tag is gone from the whole site/);
    assert.deepEqual(judgeRun([parsePage(page())], opts), []);
  });
});

/* ── smoke.mjs end to end, against a local server ────────────────────────────────────────────── */

const run = (script, args, cwd) => new Promise((resolve) => {
  const child = spawn(process.execPath, [join(SCRIPTS, script), ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  child.on('close', (code) => resolve({ code, out }));
});

describe('smoke.mjs against a server', () => {
  const pages = { '/': page(), '/a/': page(), '/bad/': page({ h1: '' }) };
  const server = createServer((req, res2) => {
    const html = pages[req.url];
    res2.writeHead(html ? 200 : 404, { 'content-type': 'text/html', ...(req.headers.host.startsWith('preview') ? { 'x-robots-tag': 'noindex' } : {}) });
    res2.end(html ?? 'no');
  });
  const ready = new Promise((r) => server.listen(0, '127.0.0.1', r));
  after(() => server.close());
  const cwd = join(scratch, 'smoke-cwd');
  mkdirSync(cwd, { recursive: true });

  it('exits 0 when every listed page is good, and 1 naming the page when one is not', async () => {
    await ready;
    const base = `http://127.0.0.1:${server.address().port}`;
    const ok = await run('smoke.mjs', [base, '--paths', '/,/a/', '--affiliate-tag', TAG], cwd);
    assert.equal(ok.code, 0, ok.out);
    const bad = await run('smoke.mjs', [base, '--paths', '/,/a/,/bad/', '--affiliate-tag', TAG], cwd);
    assert.equal(bad.code, 1);
    assert.match(bad.out, /\/bad\/\s+no <h1>/);
    const missing = await run('smoke.mjs', [base, '--paths', '/,/nope/'], cwd);
    assert.equal(missing.code, 1);
    assert.match(missing.out, /\/nope\/\s+HTTP 404/);
  });

  it('warns when the sitemap is missing and when Amazon links have no tag; --require-tag makes the second fail', async () => {
    await ready;
    const base = `http://127.0.0.1:${server.address().port}`;
    const warned = await run('smoke.mjs', [base], cwd);
    assert.equal(warned.code, 0, warned.out);
    assert.match(warned.out, /no sitemap answered/);
    assert.match(warned.out, /no affiliate tag is configured/);
    const strict = await run('smoke.mjs', [base, '--paths', '/', '--require-tag'], cwd);
    assert.equal(strict.code, 1);
    assert.match(strict.out, /tag check did NOT run/);
  });

  it('exits 1 on a usage error and when the host cannot be reached', async () => {
    assert.equal((await run('smoke.mjs', [], cwd)).code, 1);
    assert.equal((await run('smoke.mjs', ['http://127.0.0.1:9', '--paths', '/'], cwd)).code, 1);
  });

  it('preview:share refuses without a task code', async () => {
    const r = await run('preview-share.mjs', [], cwd);
    assert.equal(r.code, 1);
    assert.match(r.out, /usage: npm run preview:share/);
  });
});
