# Cloud sync (Supabase)

pepdose syncs protocols, doses, vials, and health markers across devices via a free
Supabase project. Without the two env vars below the app stays 100% local (no login) —
exactly as before. Nothing breaks if sync is off.

**Status: configured and live (2026-07-08).** Project ref `zqoehancrvcrkzuyrtrn`. The
`records` table + Row-Level Security exist, repo secrets are set, the live build carries
the config, and email auto-confirm is on. End-to-end write/read/isolation was verified.

**Your existing data is never at risk.** Sync is a *union-merge* (`planMerge` in
`src/db/sync.ts`): it only ever copies rows between devices, never wipes a side. The first
device you sign in on pushes its data up; other devices pull it down. Newer edit wins on
conflict. Belt-and-suspenders before first sync: **More → Export/Import → Export Backup**.

## Using it (the only step left)

1. **On the device that has your data first** (e.g. your phone) → open the live site →
   **Create account** with an email + password you share → you're signed in immediately →
   it syncs your local data up.
2. On any other device → same URL → **Sign in** → your data pulls down.

Sync runs on login, on window focus, every 30s while open, and on close. Manual **Sync
now** + **Sign out** live on the Export/Import page.

## Behaviour & limits
- One shared account holds both people's data; the in-app Victor/Nadia filter separates it.
- Newer `updatedAt` wins on conflict (every in-place mutation stamps it).
- **Deletes do not propagate** across devices yet (a row deleted on one device can reappear
  from another). Deliberately-safe direction: resurrection beats data loss. Tombstones are a
  future fast-follow — the `deleted` column already exists.

## Re-provisioning from scratch (reference)

Only needed if you ever recreate the Supabase project.

1. **Create project** at https://supabase.com (free tier).
2. **Run the migrations in order**: SQL Editor → paste each file in
   `supabase/migrations/` (`0001_init.sql`, then `0002_reject_extra_signups.sql`, `0003_clamp_updated_at.sql`, `0004_server_now.sql`) → Run.
   0002 enforces the single-shared-account model server-side: the first account created
   is allowed, every later signup is rejected even if the dashboard signup toggle is on.
   (Or via Management API with a personal access token:
   `POST https://api.supabase.com/v1/projects/<ref>/database/query`.)
3. **Keys**: Project Settings → API. Use the **publishable** key (`sb_publishable_…`) or the
   legacy `anon` JWT for the frontend — **never the `sb_secret_` / service-role key** (it
   bypasses RLS and would ship in the public bundle).
   The publishable/anon key is inlined into `dist/` at build time, so treat it as public: it is
   safe only because the sole table (`records`) has RLS with `auth.uid() = user_id` policies, so
   a caller without the shared login sees nothing. Keep RLS enabled on every table you add to
   `public`, and don't expose more tables/columns to the API than sync needs.
   **Rotation constraint:** the URL and key are baked into the JS bundle at build time, so
   rotating the key does not reach installed clients — any cached bundle or service-worker copy
   keeps using the old key until it is rebuilt, redeployed (`scripts/deploy.sh`) so the
   `CACHE_NAME` in `public/sw.js` is bumped. Rotate the key and redeploy in the same sitting,
   and rotate the shared password too if the project itself is ever compromised.
   **Rotation runbook:** (1) create the new publishable key in Supabase → Project Settings →
   API; (2) put it in `.env.local` as `VITE_SUPABASE_ANON_KEY` (and in the GitHub repo secret if
   the Pages workflow is ever revived); (3) bump `CACHE_NAME` in `public/sw.js`, then run
   `scripts/deploy.sh` (builds, rsyncs to `/srv/pepdose`); (4) confirm the live bundle carries the new
   key; (5) only then revoke the old key — revoking first locks out every installed client until
   it reloads; (6) change the shared password in Supabase Auth and tell both users to re-login.
   The key is never committed: it lives only in the gitignored `.env.local` on the build host.
4. **Local dev**: create `.env.local` (gitignored):
   ```
   VITE_SUPABASE_URL=https://<ref>.supabase.co
   VITE_SUPABASE_ANON_KEY=sb_publishable_...
   ```
5. **Live site**: add the same two as GitHub repo secrets (Settings → Secrets → Actions).
   The deploy workflow already injects them at build time.
6. **Auth**: to skip the email-confirmation step, Authentication → Providers → Email → turn
   off "Confirm email" (or set `mailer_autoconfirm: true` via the Management API).

## Architecture
- `src/db/supabase.ts` — client; `cloudEnabled` is false when env vars are unset (→ local-only).
- `src/db/sync.ts` — `planMerge` (pure, unit-tested in `sync.test.ts`) + `syncNow`.
- `src/components/AuthGate.tsx` — login gate + sync triggers; wraps the app in `App.tsx`.
- `supabase/migrations/0001_init.sql` — generic `records` table (jsonb payload) + RLS policies.
- `supabase/migrations/0002_reject_extra_signups.sql` — `auth.users` trigger rejecting every
  signup after the first account (server-side enforcement of the single shared account).

**Known limitation:** security rests on one shared password, not two accounts — if it leaks,
both people's data is exposed with no per-user recovery path. Rotate the shared password
periodically; moving to per-user auth is a future option, not currently planned.

**Hardening checklist (Supabase dashboard — none of this is enforced by the app):**
- Authentication → Rate Limits: keep the sign-in / token-refresh limits at their defaults or lower.
- Use a long random password (20+ chars, password manager) and set a minimum length of 12 under
  Authentication → Providers → Email.
- Signups are already capped by `0002`; also switch off "Allow new users to sign up" once the
  shared account exists.
- If the account holds sensitive health data, enable MFA (TOTP) on the Supabase project owner
  account; the app itself has no MFA step, so the shared login stays single-factor.

**Victor/Nadia isolation is client-side only.** Both profiles share one login, so `auth.uid()`
is identical and RLS cannot tell them apart; `0002` only caps account creation, not row access.
Anyone holding the shared login (or the anon key plus that login) can read both profiles' rows
via the API. Isolation is the `owner` field, enforced in `src/context/ownerFilter.ts` and
guarded by `src/db/ownerFilterWiring.test.ts`. A DB-level fix needs one login per profile plus a
`user_id` backfill from `data->>'owner'` — a data-model change, not a patch.

**Shared password rotation cadence (suggested, not enforced by the app):** every 6 months, and
immediately after a lost or sold device, or any suspected leak. Change the password in Supabase
Auth, then use **Sign out** on the Export/Import page of one device: it ends every session, though
an already-issued access token stays valid until it expires. Sign back in on each device with the
new password. Settings shows a shared-account warning whenever cloud sync is enabled.
