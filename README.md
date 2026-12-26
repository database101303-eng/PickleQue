# PickleQue — Supabase-connected player registration and live queue

This project keeps the existing vanilla HTML/CSS/JavaScript dashboard and its current queue data shape. Supabase provides shared state, public player registration, photo storage, admin authentication, and Realtime updates.

## Important: backend connection is not yet configured

The source ZIP did not contain a Supabase URL, public key, existing database schema, or deployed-project credentials. The integration is therefore prepared in this project, but it cannot connect to your actual Supabase project until you enter its URL and anon/publishable key in `supabase-config.js` and apply the SQL migration below. Do **not** put a `service_role` key in browser code.

## Supabase setup

1. Open your existing PickleQue Supabase project.
2. In **Project Settings → API**, copy the Project URL and anon/publishable key.
3. Put those values in `supabase-config.js`:

   ```js
   window.PQ_SUPABASE_CONFIG = {
     url: "https://YOUR_PROJECT_REF.supabase.co",
     anonKey: "YOUR_SUPABASE_ANON_OR_PUBLISHABLE_KEY",
     storageBucket: "player-photos"
   };
   ```

4. Open **SQL Editor** in that same Supabase project and run `supabase-schema.sql`.
5. In **Authentication → Users**, create the admin user (email and password).
6. Grant that user the admin application role from the SQL Editor, replacing the email:

   ```sql
   update auth.users
   set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"role":"admin"}'::jsonb
   where email = 'admin@yourdomain.com';
   ```

7. Deploy the static files to your existing web host over HTTPS. Do not publish `supabase-config.js` with a service-role key.
8. Open `/#/admin/login` and sign in with the Supabase admin email/password.
9. Print a QR code that points to the deployed URL plus `#/register` (example: `https://your-domain.example/#/register`). The admin dashboard now generates a registration QR from the current deployed origin/path; verify it after deployment and print it for the venue.

## Routes

- `/#/register` — player self-registration and photo upload
- `/#/live` — public live queue and three-court display
- `/#/queue` — authenticated admin queue operations and manual court assignment
- `/#/status?code=PQ-XXXXXX` — individual player status
- `/#/admin/login` — Supabase admin sign-in
- `/#/admin` — existing admin dashboard

## What the integration adds

- Shared `pickleque_state` row with Realtime subscriptions. This preserves the existing app's JSON data shape rather than replacing the existing UI with a new framework.
- Atomic `pq_register_player` RPC with duplicate-name protection.
- Supabase Storage bucket `player-photos`, public image reads, allowed JPG/PNG/WEBP MIME types, and a 5 MB bucket limit.
- Supabase Auth sign-in; dashboard write RPC checks `app_metadata.role = admin`.
- `pq_process_queue()` database function takes a row lock, expires 20-minute court sessions using database time, records completion, and fills free courts with four FIFO players from one category only.
- Realtime subscription so registration and admin changes are reflected across connected devices.
- One-time legacy migration behavior: when the shared state row is still empty, an authenticated admin browser with existing localStorage registrations imports that snapshot. Verify the imported player list before deleting old browser data.

## Court rotation and operational notes

The server stores `startedAt`/`endsAt` timestamps; browser countdowns are displays of those timestamps, not independent timers. Connected clients call the transaction-safe `pq_process_queue()` RPC every five seconds. Multiple clients cannot claim the same court/player in parallel because the function locks the shared state row. A court session is 20 minutes; completion/next assignment is processed within the next polling interval while at least one public/admin client remains connected.

For unattended rotation when **no browser is connected**, configure a Supabase Scheduled Edge Function (or another trusted scheduler) to invoke `pq_process_queue()` periodically. This deployment-specific scheduler is not created automatically by a static frontend. Do not expose a service-role key in the browser; invoke it from a secured Edge Function using server-side secrets.

## Existing project compatibility / limitations to review before production

- The uploaded source was a browser-only demo; it contained no Supabase project ID, database schema, migrations, storage bucket, or remote admin identity. This package does not claim to have deployed changes to your hosted project.
- The migration adds a single JSONB state document because no prior relational schema was present in the uploaded project. If your live Supabase project already has player/match/court tables, inspect and map those first rather than running this migration blindly.
- The existing Paddle Stacking interface remains in the dashboard. Automatic server assignment uses FIFO players in separate Novice/Beginner queues; test any manually stacked batches against your venue's operating rules.
- Admin writes use a full state snapshot to maintain compatibility with the original synchronous app. For multiple simultaneous admin operators, a future relational migration with per-action RPCs and revision checks is recommended to prevent stale snapshot overwrites.
- Public registration deduplicates by case-insensitive full name. If your venue allows two different people with identical names, add a verified contact/unique player identifier and adjust the duplicate rule.
- The public queue exposes player names, categories, and photos to anyone with the site link, as requested. Obtain player consent before publishing personal images.

## Local preview

Run `python -m http.server 8080` in this folder and open `http://localhost:8080`. Without valid Supabase settings the original local demo mode remains available; it is not multi-device or production secure.


## Queue protection and newcomer priority

The queue board now stores a sticky `protected` flag on each queue slot. A queue becomes protected when it reaches four players; it keeps that status and its array position if the owner removes or moves a player. Newcomers are placed in an incomplete newcomer queue, or in a new queue ahead of incomplete returning-player groups. Returning players are placed into an existing incomplete returning group where possible, otherwise a new returning group is appended. Manual drag-and-drop and slot editing remain available and are not automatically reordered.

For an existing Supabase deployment, run `supabase-queue-protection.sql` in the SQL Editor after the original schema. This updates the public registration RPC so a newcomer and their queue placement are written atomically. The browser code handles manual match completion and, from an admin browser, places players returned by the server-side match timer into waiting groups. The existing court timer and queue waiting-time display are not changed.

**Source limitation:** the supplied project did not contain an automatic random-grouping function. Its Paddle Stacking board is a manual queue-slot editor and the public waiting list is FIFO. The updated returning-player placement therefore preserves existing slot order and fills incomplete returning groups in order; it does not invent a new random algorithm.
