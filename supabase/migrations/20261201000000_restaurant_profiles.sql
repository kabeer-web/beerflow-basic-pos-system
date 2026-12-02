-- BeerFlow Cloud POS: per-restaurant branding configuration.
--
-- NOT applied by this app's own migration runner (that targets Neon / PGLite).
-- Apply it to a Supabase project with `supabase db push` or the SQL editor.
--
-- Isolation model: every row belongs to ONE restaurant; access is granted only to that
-- restaurant's members through Row Level Security. The browser uses the public anon key and the
-- signed-in user's session. The service-role key must NEVER be placed in client code.

create table if not exists public.restaurants (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 80),
  created_at timestamptz not null default now()
);

create table if not exists public.restaurant_members (
  restaurant_id uuid not null references public.restaurants (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null check (role in ('owner', 'manager', 'cashier')),
  primary key (restaurant_id, user_id)
);

-- Branding + receipt layout only. Printer choices (printer name / IP) are per-till and stay local.
create table if not exists public.restaurant_profiles (
  restaurant_id uuid primary key references public.restaurants (id) on delete cascade,
  shop_name text not null check (char_length(shop_name) between 1 and 80),
  profile jsonb not null default '{}'::jsonb,
  receipt_layout jsonb not null default '{}'::jsonb,
  receipt_width text not null default '80' check (receipt_width in ('58', '80')),
  logo_path text,
  version integer not null default 1,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users (id)
);

alter table public.restaurants enable row level security;
alter table public.restaurant_members enable row level security;
alter table public.restaurant_profiles enable row level security;

create or replace function public.is_restaurant_member(r uuid, roles text[] default array['owner', 'manager', 'cashier'])
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.restaurant_members m
    where m.restaurant_id = r and m.user_id = auth.uid() and m.role = any (roles)
  );
$$;

create policy "members read their restaurant" on public.restaurants
  for select using (public.is_restaurant_member(id));

create policy "members see own membership" on public.restaurant_members
  for select using (user_id = auth.uid());

create policy "members read profile" on public.restaurant_profiles
  for select using (public.is_restaurant_member(restaurant_id));

create policy "owners and managers create profile" on public.restaurant_profiles
  for insert with check (public.is_restaurant_member(restaurant_id, array['owner', 'manager']));

create policy "owners and managers update profile" on public.restaurant_profiles
  for update using (public.is_restaurant_member(restaurant_id, array['owner', 'manager']))
  with check (public.is_restaurant_member(restaurant_id, array['owner', 'manager']));
-- No delete policy: a profile is never deleted from the client.

create or replace function public.bump_profile_version()
returns trigger
language plpgsql
as $$
begin
  new.version := old.version + 1;
  new.updated_at := now();
  new.updated_by := auth.uid();
  return new;
end;
$$;

drop trigger if exists restaurant_profiles_bump on public.restaurant_profiles;
create trigger restaurant_profiles_bump
  before update on public.restaurant_profiles
  for each row execute function public.bump_profile_version();

-- Private logo bucket: one folder per restaurant, e.g. "<restaurant_id>/logo.png".
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('restaurant-logos', 'restaurant-logos', false, 1500000, array['image/png', 'image/jpeg', 'image/webp'])
on conflict (id) do nothing;

create policy "members read their logo" on storage.objects
  for select using (
    bucket_id = 'restaurant-logos'
    and public.is_restaurant_member(((storage.foldername(name))[1])::uuid)
  );

create policy "owners and managers write their logo" on storage.objects
  for insert with check (
    bucket_id = 'restaurant-logos'
    and public.is_restaurant_member(((storage.foldername(name))[1])::uuid, array['owner', 'manager'])
  );

create policy "owners and managers replace their logo" on storage.objects
  for update using (
    bucket_id = 'restaurant-logos'
    and public.is_restaurant_member(((storage.foldername(name))[1])::uuid, array['owner', 'manager'])
  );
