# Shipping changes

## Standing instruction

Any change to the site is expected to go live, not just land in a branch.
Unless told otherwise, finish every piece of work by pushing it and confirming
it is serving on the real domain. Do not stop at "committed".

## How this project deploys

There are **two Cloudflare Workers serving the same build** on two origins:

| Worker | Origins | Config |
| --- | --- | --- |
| `jeevon-com` | `jeevon.shop`, `www.jeevon.shop` | `wrangler.jsonc` |
| `jeevon-admin` | `admin.jeevon.shop` | `wrangler.admin.jsonc` |

Both serve `./dist` and reverse-proxy the Supabase paths. It is one build:
`src/config/appRole.js` decides member versus admin **from the hostname at
runtime**, so there is no separate admin build and `VITE_APP_ROLE` must stay
unset in CI.

**A push to `main` deploys both, via `.github/workflows/deploy.yml`.** The
workflow runs `npm ci`, builds once, then runs `wrangler deploy` twice — once
with the default config and once with `--config wrangler.admin.jsonc` — and
finally re-fetches both origins to confirm they are serving the bundle that run
produced.

- **`main` is production.** A push to any other branch deploys nothing at all.
- `npm run deploy` and `npm run deploy:admin` remain the manual fallback. If you
  use them, you are deploying your WORKING TREE, not `main` — check
  `git status` first.

### Why not Cloudflare Workers Builds

**It was firing all along. It was publishing a broken build.** That is worth
stating plainly because the symptom reads as "the deploy is not running", and
it sent one investigation down the wrong path entirely.

What it actually does for `jeevon-com`: builds on push to `main`, succeeds, and
deploys a bundle **with no `VITE_SUPABASE_ANON_KEY`**, because its build
environment does not have one. The tell is the bundle size. With no anon key
`isSupabaseConfigured` is false, `supabase` is `null`, and Vite then tree-shakes
`@supabase/supabase-js` out of the graph entirely — about 208 kB of it. So:

| entry bundle | what it is |
| --- | --- |
| ~525 kB, contains `createClient` and a `eyJ…` JWT | correctly configured |
| ~316 kB, neither | **built without the anon key — auth is dead** |

A quick check on any suspect deployment:

```powershell
curl.exe -s https://jeevon.shop/assets/index-<hash>.js -o "$env:TEMP\b.js"
Select-String -Path "$env:TEMP\b.js" -Pattern 'createClient' -SimpleMatch -Quiet
```

`false` means the member site has no working sign-in, and the landing page still
renders perfectly, which is why nobody notices.

It also only ever deploys ONE of the two Workers. Workers Builds attaches one
build configuration to one Worker and its deploy step runs `wrangler deploy`
with the default config file; there is no way to make it also run
`--config wrangler.admin.jsonc`. So `admin.jeevon.shop` never updates from it at
all.

**So the dashboard integration must be disconnected** — Workers & Pages →
`jeevon-com` → Settings → Build → disconnect the repository. Until it is, every
push to `main` republishes the broken member bundle and clobbers whatever the
workflow or a manual deploy just published. The two paths race and the later one
wins.

### The secrets the workflow needs

Repository secrets, under **Settings → Secrets and variables → Actions**:

| Secret | What it is |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | API token, "Edit Cloudflare Workers" template |
| `CLOUDFLARE_ACCOUNT_ID` | the account the two Workers live in |
| `VITE_SUPABASE_ANON_KEY` | **inlined into the bundle at build time** |
| `VITE_SUPABASE_URL` | optional; only used outside the browser |

`VITE_SUPABASE_ANON_KEY` is the one that bites. `src/lib/supabase.js` takes its
URL from `window.location.origin` at runtime, so the URL is not needed in the
browser — but the anon key is read through `import.meta.env` and is baked in
when Vite builds. Omit it and `isSupabaseConfigured` is false, `supabase` is
`null`, and every signed-in screen is dead **while the build and the deploy both
report success**. The workflow therefore checks for it twice: once on the inputs
before building, and once on the built bundle before publishing.

The anon key is public by design (it ships in the client bundle; the real
protection is the RLS policies). It lives in a secret so it is not committed and
stays rotatable.

### What the workflow deliberately does not do

It does not run the tests. `tests/dom/landing-page.test.jsx` and
`tests/dom/app-shell.test.jsx` have **13 pre-existing failures on `main`** —
the order form and the Join Now buttons were removed without updating those
tests and their snapshot, and the fixes live only on `phone-auth`. Gating the
deploy on `npm run test` today would block every deploy. The `db` project could
not run in CI anyway: it needs a reachable Postgres and
`ALLOW_DESTRUCTIVE_DB_TESTS`.

Run the suite locally before pushing, and compare against that baseline rather
than expecting green. Once those stale tests are fixed, add
`npm run test:unit` to the workflow between build and deploy.

## The branch trap

Day-to-day work often sits on a feature branch (`phone-auth`, etc.) that is
**ahead of `main` with large unreleased changes** — in `phone-auth`'s case the
phone-OTP auth rework plus two unapplied database migrations.

So never merge a feature branch into `main` just to ship a small fix. That
would drag the entire unreleased feature into production with it.

Instead:

1. Commit the change on whatever branch you are on.
2. `git checkout main` (confirm it matches `origin/main` first).
3. `git cherry-pick <sha>` — copies only that commit.
4. Verify `git diff --stat origin/main main` lists **only** the files you meant
   to touch, and spot-check that feature-branch artefacts did not come along.
5. `npm run build` on `main` and confirm it exits 0.
6. `git push origin main`, then push the feature branch too so it keeps the fix.
7. `git checkout` back to the branch you started on.

## Verifying it is actually live

A green build is not evidence the site updated. Check **both** real domains:

```powershell
# Which JS bundle is the page loading?
curl.exe -s https://jeevon.shop/       | Select-String -Pattern 'assets/index-[^"]+\.js'
curl.exe -s https://admin.jeevon.shop/ | Select-String -Pattern 'assets/index-[^"]+\.js'

# Does it contain the new code?
curl.exe -s https://jeevon.shop/assets/index-<hash>.js -o "$env:TEMP\b.js"
Select-String -Path "$env:TEMP\b.js" -Pattern '<some new string>'
```

**A 200 proves nothing on its own.** `not_found_handling:
"single-page-application"` means an asset that does NOT exist is answered with
`index.html` — HTTP 200, about 2.3 kB. Always check the size too: the real entry
bundle is hundreds of kilobytes. This is what made a failed deploy look like a
successful one.

Two more traps worth knowing, both of which cost real time once:

- **The CSS hash can match while the JS is stale.** This codebase introduces no
  new Tailwind classes for most features, so `index-*.css` is often byte
  identical between builds. A matching CSS hash is not evidence of anything.
- **A string can be missing from `index-*.js` and still be deployed.** Shared
  modules are split into their own chunks — `my_wallet_summary` lives in
  `assets/api-*.js`, not in the entry bundle. Check which local chunk holds the
  string before searching for it on the live site:

  ```powershell
  Select-String -Path "dist/assets/*.js" -Pattern '<some new string>' -SimpleMatch
  ```

If the strings are live but the user cannot see the change, it is their browser
holding the previous HTML, which points at the old hashed bundle. A hard reload
(Ctrl+Shift+R) or a private window settles it. There is no service worker in
this project, so nothing else caches.

## Assets

Static files must live in `public/` — Vite copies it to `dist/` verbatim and it
is referenced by absolute URL (`/logo.png`, `/team/naik-takri.jpg`). Files
dropped anywhere else in the repo, such as a top-level `images/` folder, are
**not** served and will 404 in production. Use lowercase, hyphenated filenames.

## Never commit

`.env` and `.env.credentials.local` hold real keys and are gitignored. Stage
files by name rather than `git add -A` so they cannot slip in.
