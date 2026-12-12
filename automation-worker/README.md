# Foreman OS — Unattended Automation (optional)

Standing instructions (set in Supervisor → Standing instructions) normally
only apply the moment you actually ask a bot something — nothing runs while
the tab is closed, by design. This folder adds one opt-in exception: a
scheduled check that compares your standing instructions against your
current data on a timer, even when Foreman isn't open, and leaves a note for
you to review next time you open it. **It never changes your data by
itself** — it only ever produces a note.

Everything here runs on free tiers, in **your own** Cloudflare and GitHub
accounts. It is never shared with, or connected to, any other Foreman
customer's copy — not even the one this template came from. If you never
set this up, Foreman works exactly as it always has.

**Time:** about 10 minutes. **Cost:** $0.

## What you're building

```
[your Foreman tab]  --sync (instructions+data)-->  [your Cloudflare Worker]  <--read-- [your GitHub Action, on a timer]
      ^                                                       ^                                 |
      |-------------------- read notes back ------------------|<---------------- write notes ----|
```

- **Your Cloudflare Worker** — a tiny relay holding exactly two small pieces
  of data for you: what to check, and what was found. Protected by a secret
  only you know.
- **Your GitHub Action** — runs on a schedule you choose (e.g. every 6
  hours), using the same free AI model Foreman's on-device AI uses
  in the browser, at zero cost, with no API key.

## Step 1 — Deploy your Worker

1. Go to [dash.cloudflare.com](https://dash.cloudflare.com) and sign up free
   if you don't already have an account (email + password — no card).
2. In the dashboard, go to **Workers & Pages → Create → Create Worker**.
   Give it any name (e.g. `foreman-automation`) and deploy the default
   "Hello World" — you'll replace the code next.
3. Click **Edit code**, delete everything in the editor, and paste in the
   contents of `src/index.js` from this folder. Click **Deploy**.
4. Create the data store: in the Worker's **Settings → Bindings → Add →
   KV Namespace**, click **Create a namespace**, name it anything (e.g.
   `FOREMAN_KV`), and bind it to the variable name `FOREMAN_KV`.
5. Set your secret: still in **Settings**, go to **Variables and Secrets →
   Add → Secret**. Name it `FOREMAN_SECRET`, and for the value, type any
   long random phrase only you know (for example, mash the keyboard for 20+
   characters). Save it somewhere safe — you'll paste the same value into
   Foreman in Step 3.
6. Copy your Worker's URL from the dashboard — it looks like
   `https://foreman-automation.<your-subdomain>.workers.dev`.

## Step 2 — Add the scheduled check to your own site's repo

You need a GitHub repo to run the timer in. It does **not** need your
Foreman file or your business data in it, and it can be private: create a
new, empty, private repo at [github.com/new](https://github.com/new) (free).
Private repos get 2,000 free GitHub Actions minutes a month; each check
takes a few minutes (most of it downloading the model), so the default four
checks a day fit inside that.

1. Copy the whole `automation-kit/` folder (next to this one) into the root
   of that repo.
2. In your repo, go to **Settings → Secrets and variables → Actions →
   New repository secret**, and add two secrets:
   - `FOREMAN_WORKER_URL` — your Worker URL from Step 1.
   - `FOREMAN_SECRET` — the exact same secret value you set in Step 1.
3. Copy the workflow file too: it's
   `automation-worker/foreman-automation.yml`, next to this guide, and it must sit
   at `.github/workflows/foreman-automation.yml` in **your** repo (GitHub only reads workflow files
   from `.github/workflows/`). Read it before you commit it — it's short,
   and it only runs `automation-kit/run-bots.mjs` on a timer.
4. That's it — it now runs on the schedule in the workflow file (every 6
   hours by default; edit the `cron:` line to change that, or use the
   "Run workflow" button on the Actions tab to try it immediately).

## Step 3 — Connect it in Foreman

1. Open your Foreman tab → **Supervisor** → **Unattended automation**.
2. Paste your Worker URL and your secret, check **Enabled**, and click
   **Save connection**.
3. Click **Sync standing instructions now** once, so the Worker has
   something to check against. After that, Foreman re-syncs on its own a
   few seconds after you save anything, whenever this is enabled.
4. From then on, any note the scheduled check finds shows up as a banner on
   that department's own page next time you open the tab — with a button to
   log it to your audit trail, or dismiss it.

## If you ever want to stop

Delete the Worker from your Cloudflare dashboard, delete the workflow file
from your repo, or just uncheck **Enabled** in Foreman. Any of the three
stops it completely.
