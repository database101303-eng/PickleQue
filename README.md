# PickleQue

Player check-in and live court queue for a pickleball venue. Plain HTML, CSS and JavaScript with Supabase for data, photos and admin login.

## Setup

1. Put your project URL and publishable key in `supabase-config.js`. Never use the `service_role` key here.
2. In the Supabase SQL Editor, run these in order:
   - `supabase-schema.sql`
   - `supabase-fix.sql` (change the admin email near the middle of the file first)
   - `supabase-4hour.sql`
   - `supabase-queue1.sql`
   - `supabase-validate.sql`
3. Create the admin user under Authentication > Users. If you create it after step 2, run the `update auth.users` statement from `supabase-fix.sql` again.
4. Upload the files to any HTTPS host.

Already set up? Just run `supabase-validate.sql` and upload the new files.

`supabase-device.sql` and `supabase-queue-protection.sql` are older versions that the files above replace. Don't run them again on a live project, because they overwrite the newer registration function.

## Pages

- `index.html#/register` player check-in
- `index.html#/live` live courts and queue
- `index.html#/status` player status
- `admin.html` admin dashboard and queue operations

## How the queue works

- New players join the first queue with fewer than 4.
- Finished players are shuffled and go to the back of the line.
- Matches last 20 minutes. Courts are assigned by the admin.
- A device can check in again after 4 hours.

Timed matches end only while some page is open. Add a scheduled function that calls `pq_process_queue()` if you need it to run unattended.

## Run locally

    python -m http.server 8080
