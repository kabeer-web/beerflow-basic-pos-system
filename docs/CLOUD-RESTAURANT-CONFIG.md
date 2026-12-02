# Cloud restaurant configuration (Supabase) — preparation notes

Status: **prepared, not wired to a live Supabase project.** This repository contains the database
schema and the pure mapping code; it does not contain Supabase client code, keys, or a sync loop.

- `supabase/migrations/20261201000000_restaurant_profiles.sql`: restaurants, members, profiles,
  private `restaurant-logos` bucket, all with Row Level Security (members only; owners/managers write).
- `src/lib/pos/restaurant-config.ts`: `toCloudProfile` / `applyCloudProfile` map local settings to a cloud row.
  Printer name / IP and all financial data are deliberately **not** synced.

Security rules:
1. The browser uses only the public **anon** key plus the signed-in user's session.
2. The **service-role key must never** appear in client code or in `VITE_*` / public env variables.
   Use it only in a trusted server (an Edge Function) if admin work is ever needed.
3. Every table is isolated by `restaurant_id` through `restaurant_members`; Restaurant A cannot read B.

Offline installs keep the same data in the local database and do not need Supabase.
