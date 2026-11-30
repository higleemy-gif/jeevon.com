# Shipping changes

## Standing instruction

Any change to the site is expected to go live, not just land in a branch.
Unless told otherwise, finish every piece of work by pushing it and confirming
it is serving on the real domain. Do not stop at "committed".

## How this project deploys

`jeevon.shop` and `www.jeevon.shop` are served by a Cloudflare Worker
(`wrangler.jsonc`, Worker name `jeevon-com`) that serves `./dist` and proxies
the Supabase paths. Cloudflare **Workers Builds** watches the GitHub repo
`higleemy-gif/jeevon.com` and deploys the **`main`** branch to production.

Consequences:

- **`main` is production.** A push to any other branch gets a preview build at
  most; it never reaches `jeevon.shop`.
- There is no GitHub Actions workflow. The deploy is Cloudflare's Git
  integration, so a push to `main` is what triggers it.
- `npm run deploy` (`vite build && wrangler deploy`) is the manual fallback if
  the Git integration is not firing.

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

A green build is not evidence the site updated. Check the real domain:

```powershell
# Does the asset exist and is it the right size?
curl.exe -s -o NUL -w "%{http_code} %{content_type} %{size_download}\n" https://jeevon.shop/<path>

# Which JS bundle is the page loading, and does it contain the new code?
curl.exe -s https://jeevon.shop/ | Select-String -Pattern 'assets/index-[^"]+\.js'
curl.exe -s https://jeevon.shop/assets/index-<hash>.js -o "$env:TEMP\b.js"
Select-String -Path "$env:TEMP\b.js" -Pattern '<some new string>'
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
