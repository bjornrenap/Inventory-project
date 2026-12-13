-- Inventaris – database schema voor Supabase
-- Plak dit in Supabase: SQL Editor → New query → Run.

create table if not exists public.collections (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  type        text not null default 'anders',
  created_at  timestamptz not null default now()
);

create table if not exists public.items (
  id             uuid primary key default gen_random_uuid(),
  collection_id  uuid not null references public.collections(id) on delete cascade,
  barcode        text,
  name           text not null,
  brand          text,
  image_url      text,
  quantity       integer not null default 1,
  notes          text,
  extra          jsonb not null default '{}'::jsonb,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  updated_by     text
);

create index if not exists items_collection_idx on public.items(collection_id);
create index if not exists items_barcode_idx on public.items(barcode);

-- Beveiliging: alleen ingelogde gebruikers (jij en je partner) hebben toegang.
-- Zet na het aanmaken van jullie twee accounts "Allow new users to sign up" UIT
-- (Authentication → Sign In / Providers), zodat niemand anders een account kan maken.
alter table public.collections enable row level security;
alter table public.items       enable row level security;

drop policy if exists "ingelogd mag alles" on public.collections;
create policy "ingelogd mag alles" on public.collections
  for all to authenticated using (true) with check (true);

drop policy if exists "ingelogd mag alles" on public.items;
create policy "ingelogd mag alles" on public.items
  for all to authenticated using (true) with check (true);

-- Live updates: wijzigingen van de ene telefoon verschijnen meteen op de andere.
do $$
begin
  begin
    alter publication supabase_realtime add table public.collections;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.items;
  exception when duplicate_object then null;
  end;
end $$;

-- Geheugen voor online opzoekingen (gebruikt door de Edge Function "lookup").
-- Elke barcode wordt maar één keer opgezocht; daarna komt het antwoord uit deze tabel.
-- Geen policies: alleen de Edge Function (service role) kan hierin lezen/schrijven.
create table if not exists public.barcode_cache (
  barcode     text primary key,
  data        jsonb not null,
  created_at  timestamptz not null default now()
);
alter table public.barcode_cache enable row level security;
