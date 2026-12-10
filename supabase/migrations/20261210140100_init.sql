-- Swing Plus: one row of state per person, plus the tables the alert engine
-- and push notifications use later.
--
-- Row level security is on for every table: a signed-in person reaches only
-- rows whose user_id is their own. The service role (Edge Functions) bypasses
-- it. Tables the server writes (alert_state, quotes) are read-only to people.
-- Every row goes when its user is deleted (on delete cascade).

-- ------------------------------------------------------------ user_state
-- Setups, trades, alerts, watchlist, lines, drawings, averages and risk, as
-- the app's localState() builds them. Plain JSON: the row is protected by RLS.
create table public.user_state (
  user_id    uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  state      jsonb not null check (pg_column_size(state) < 5000000),
  version    bigint not null default 0,
  updated_at timestamptz not null default now()
);

-- ------------------------------------------------------------ push_subs
create table public.push_subs (
  id         bigint generated always as identity primary key,
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  endpoint   text not null unique,
  p256dh     text not null,
  auth       text not null,
  ua         text,
  created_at timestamptz not null default now(),
  last_ok_at timestamptz,
  fail_count int not null default 0
);
create index push_subs_user_id_idx on public.push_subs (user_id);

-- ------------------------------------------------------------ alert_state
-- What has already been sent, so an alert goes out once. Same keys as the
-- personal app's alert_state.json, e.g. trail|<id> or earnings|SYM|eve|DATE.
create table public.alert_state (
  user_id    uuid not null references auth.users (id) on delete cascade,
  key        text not null,
  value      jsonb,
  updated_at timestamptz not null default now(),
  primary key (user_id, key)
);

-- ------------------------------------------------------------ quotes
-- Prices the alert engine fetched with the person's own key, so the app can
-- show them without spending the key's credits again.
create table public.quotes (
  user_id    uuid not null references auth.users (id) on delete cascade,
  symbol     text not null,
  price      numeric not null,
  prev_close numeric,
  at         timestamptz not null,
  primary key (user_id, symbol)
);

-- ------------------------------------------------------------ security
alter table public.user_state  enable row level security;
alter table public.push_subs   enable row level security;
alter table public.alert_state enable row level security;
alter table public.quotes      enable row level security;

revoke all on public.user_state, public.push_subs, public.alert_state, public.quotes from anon;
revoke insert, update, delete on public.alert_state, public.quotes from authenticated;

create policy "own state" on public.user_state for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

create policy "own push subscriptions" on public.push_subs for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

create policy "read own alert state" on public.alert_state for select to authenticated
  using ((select auth.uid()) = user_id);

create policy "read own quotes" on public.quotes for select to authenticated
  using ((select auth.uid()) = user_id);

-- ------------------------------------------------------------ save_state
-- Optimistic write: succeeds only if the row is still at p_version, and
-- returns the new version. NULL means another device wrote first: the app
-- reads again, merges (mergeState) and retries. p_version 0 creates the row.
create function public.save_state(p_state jsonb, p_version bigint)
returns bigint
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v bigint;
begin
  if auth.uid() is null then
    raise exception 'not signed in';
  end if;
  if p_version = 0 then
    insert into public.user_state (user_id, state, version, updated_at)
    values (auth.uid(), p_state, 1, now())
    on conflict (user_id) do nothing
    returning version into v;
  else
    update public.user_state
       set state = p_state, version = version + 1, updated_at = now()
     where user_id = auth.uid() and version = p_version
    returning version into v;
  end if;
  return v;
end;
$$;

revoke execute on function public.save_state(jsonb, bigint) from public, anon;
grant execute on function public.save_state(jsonb, bigint) to authenticated;
