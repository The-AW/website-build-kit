<!-- One PR, one change. The preview and the smoke check are how a reviewer sees the result without
     reading the code; fill the lines below, delete the ones that do not apply. -->

## What changes and why

<!-- One or two sentences, and the Tarefas code (dashboard.theamazingworks.com) if there is one. -->

Task code: 

## Preview

<!-- `npm run preview:share -- <CODE>` uploads this branch as a noindex Worker version that is never deployed,
     smoke-checks it, and prints the URL. Paste it. A PR with no preview says why (e.g. docs only). -->

Preview: 

## Checks (run on this branch, from the repo root)

- [ ] `npm run check:all` passed (production build and every gate it carries)
- [ ] `npm run preview:share -- <CODE>` passed its smoke check (200, title, one H1, JSON-LD, no theme leftovers, affiliate tag)
- [ ] Pages touched are listed below by URL path, and each was opened in the preview

Pages (URL paths): 

## Money pages and conversions

- [ ] No affiliate link, tag, price, product image or table changed, or the change is the point of this PR and is described above
- [ ] Not a loan or client site, or the owner has approved this change

## Shipping

- [ ] I will not deploy this branch. After the merge: `git switch <default> && git pull --ff-only`, then `npm run deploy:production -- --confirm-production` (the lock refuses anything that is not `origin/<default>`), which runs `npm run smoke` on the live site and exits 1 if it fails
- [ ] Rollback if the smoke check fails: `npx wrangler rollback --name <production Worker>`
