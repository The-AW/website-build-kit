/**
 * The pure parts of the publish path: `preview:share`, `smoke`, `check:all`.
 *
 * Kept free of network, git and the filesystem so `scripts/test-ship.mjs` can prove the
 * decisions (is this alias valid, did this page pass) without a Worker or a live site.
 *
 * ── WHY THE PAGE CHECKS ARE REGEX, NOT A DOM ───────────────────────────────
 * The kit has no HTML-parser dependency and a smoke test must run on a bare clone. The
 * checks read four things that are plain text in the markup: <title>, <h1>, the
 * ld+json script bodies and the hrefs. Anything a regex cannot see reliably belongs in
 * `verify` or `check:money`, which drive a real browser.
 */

const ALIAS_MAX_LABEL = 63; // a DNS label: "<alias>-<worker>" must fit in it

/**
 * The task code becomes the preview alias: `ORG-SHIP-KIT` → `org-ship-kit`.
 * Returns { ok, alias, error }. Wrangler needs a DNS-label-safe name, and the preview
 * hostname is `<alias>-<worker>.<account>.workers.dev`, so the pair shares 63 characters.
 */
export function previewAlias(code, worker = '') {
  const alias = String(code ?? '').trim().toLowerCase().replace(/[_\s.]+/g, '-');
  if (!alias) return { ok: false, alias, error: 'the task code is empty: preview:share <CODE> (the Tarefas code, e.g. ORG-SHIP-KIT).' };
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(alias)) {
    return { ok: false, alias, error: `"${code}" cannot be a preview alias: use letters, digits and hyphens only.` };
  }
  const room = ALIAS_MAX_LABEL - (worker ? worker.length + 1 : 0);
  if (alias.length > room) {
    return { ok: false, alias, error: `alias "${alias}" is ${alias.length} characters; with the Worker name "${worker}" at most ${room} fit in one hostname label.` };
  }
  return { ok: true, alias, error: null };
}

export const NOINDEX = 'noindex, nofollow';

/** True when a `_headers` file already sends `X-Robots-Tag: noindex` for every path. */
export function headersSendNoindex(text) {
  let all = false;
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    if (/^\S/.test(raw) && !raw.startsWith('#')) all = raw.trim() === '/*';
    else if (all && /^\s+x-robots-tag\s*:.*noindex/i.test(raw)) return true;
  }
  return false;
}

/** The `_headers` text with a catch-all noindex added when it has none. */
export function withNoindexHeader(text) {
  const body = String(text ?? '');
  if (headersSendNoindex(body)) return body;
  return `${body}${body && !body.endsWith('\n') ? '\n' : ''}\n/*\n  X-Robots-Tag: ${NOINDEX}\n`;
}

/** The first https URL on a workers.dev host in Wrangler's output (the preview URL), or null. */
export function previewUrlFrom(output) {
  const m = String(output ?? '').match(/https:\/\/[a-z0-9.-]+\.workers\.dev\/?/gi);
  return m ? m[m.length - 1].replace(/\/$/, '') : null;
}

/* What a WordPress theme or builder leaves in the markup of a migrated page. An upload
   (/wp-content/uploads/) is legitimate migrated media and is deliberately not listed. */
export const THEME_LEFTOVERS = [
  [/\/wp-content\/(?:themes|plugins|cache)\//i, 'a /wp-content/themes|plugins|cache/ URL'],
  [/\/wp-includes\//i, 'a /wp-includes/ URL'],
  [/\/wp-json\//i, 'a /wp-json/ link'],
  [/\bclass=["'][^"']*\b(?:wp-block-[a-z-]+|gb-container|gb-headline|kb-row-layout-wrap|generate-columns|elementor-[a-z-]+|et_pb_[a-z_]+)\b/i, 'a theme or page-builder class (wp-block-*, gb-*, kb-*, elementor-*, et_pb_*)'],
  [/<meta[^>]+name=["']generator["'][^>]+content=["'][^"']*(?:WordPress|Elementor|Divi|Kadence)/i, 'a WordPress generator meta tag'],
];

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&#0?38;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'");
const strip = (s) => decode(s.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

/** Amazon store hosts whose links carry the Associates tag as `?tag=`. `amzn.to` carries it inside the short link. */
const AMAZON_HOST = /^(?:www\.|smile\.)?amazon\.(?:com(?:\.br|\.mx|\.au)?|co\.(?:uk|jp)|de|fr|it|es|ca|in|nl|se|pl|ae|sa|sg|eg|tr)$/i;

/** Read the facts a smoke check needs out of one page's HTML. */
export function parsePage(html) {
  const src = String(html ?? '');
  const title = (src.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').trim();
  const h1 = [...src.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)].map((m) => strip(m[1]));
  const jsonld = [];
  for (const m of src.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try { jsonld.push({ ok: true, data: JSON.parse(m[1]) }); } catch (error) { jsonld.push({ ok: false, error: String(error.message).slice(0, 80) }); }
  }
  const amazon = [];
  for (const m of src.matchAll(/<a\b[^>]*\bhref=["']([^"']+)["']/gi)) {
    let url;
    try { url = new URL(decode(m[1])); } catch { continue; }
    if (!/^https?:$/.test(url.protocol) || !AMAZON_HOST.test(url.hostname)) continue;
    /* A store front, search or help page is not a product link; the tag matters on /dp/, /gp/product and /s?. Be simple: every Amazon link. */
    amazon.push({ href: url.href, tag: url.searchParams.get('tag') });
  }
  const noindex = /<meta[^>]+name=["']robots["'][^>]+content=["'][^"']*noindex/i.test(src);
  const leftovers = THEME_LEFTOVERS.filter(([re]) => re.test(src)).map(([, what]) => what);
  return { title, h1, jsonld, amazon, noindex, leftovers };
}

/**
 * Judge one fetched page. Returns the list of failures (empty = pass).
 * `res`: { status, headers: { get() } , html }. `opts`: { affiliateTag, expectNoindex }.
 */
export function judgePage(res, opts = {}) {
  if (res.status !== 200) return [`HTTP ${res.status || 'no response'}${res.error ? ` (${res.error})` : ''}, expected 200`];
  const fails = [];
  const page = parsePage(res.html);
  if (!page.title) fails.push('no <title>');
  if (page.h1.length === 0) fails.push('no <h1>');
  else if (page.h1.length > 1) fails.push(`${page.h1.length} <h1> elements, expected 1`);
  else if (!page.h1[0]) fails.push('the <h1> is empty');
  if (page.jsonld.length === 0) fails.push('no JSON-LD block');
  for (const block of page.jsonld) if (!block.ok) fails.push(`JSON-LD does not parse (${block.error})`);
  if (opts.affiliateTag) {
    const bare = page.amazon.filter((a) => a.tag !== opts.affiliateTag);
    if (bare.length) fails.push(`${bare.length} Amazon link(s) without tag=${opts.affiliateTag}, e.g. ${bare[0].href.slice(0, 90)}`);
  }
  for (const what of page.leftovers) fails.push(`theme leftover: ${what}`);
  const header = (res.headers?.get?.('x-robots-tag') ?? '');
  const headerNoindex = /noindex/i.test(header);
  if (opts.expectNoindex) {
    if (!headerNoindex) fails.push('expected the X-Robots-Tag: noindex header on a preview, it is missing');
  } else if (headerNoindex || page.noindex) {
    fails.push(`the page is noindex (${headerNoindex ? `X-Robots-Tag: ${header}` : 'meta robots'}) on a URL that must be indexable`);
  }
  return fails;
}

/** Whole-run judgement on top of the per-page ones: an Amazon site must show its tag somewhere. */
export function judgeRun(pages, opts = {}) {
  const fails = [];
  if (!pages.length) fails.push('no pages were checked: the URL list is empty');
  if (opts.affiliateTag && pages.length && !pages.some((p) => p.amazon?.some((a) => a.tag === opts.affiliateTag))) {
    fails.push(`no page carries a link with tag=${opts.affiliateTag}: the affiliate tag is gone from the whole site`);
  }
  return fails;
}

/** Pages with Amazon links on a run that has no affiliate tag configured: the tag check did not run, which must be said. */
export function untaggedAmazonSite(pages, opts = {}) {
  return !opts.affiliateTag && pages.some((p) => p.amazon?.length > 0);
}
