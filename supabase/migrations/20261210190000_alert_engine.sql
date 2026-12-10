-- The alert engine: the check-alerts Edge Function, run by pg_cron.
--
-- * market_cache: public market data the run fetched (daily bars, the next
--   earnings date) so it is asked once a day per symbol, whoever's key asked.
--   It holds no one's personal data and only the service role can read it.
-- * service_market_keys(): every person's keys, decrypted, for the run only.
--   Executable by the service role alone, never by a signed-in person.
-- * A shared secret in Vault that the cron job sends and the function checks,
--   so nobody else can start a run. It is generated here, inside the
--   database, and never appears in the repo or a log.
-- * The schedule: every fifteen minutes, 13:00-21:45 UTC on weekdays. That
--   covers the US session in summer and winter alike; the function itself
--   returns at once outside 9:30-16:10 New York time, and asks the market
--   status (holidays) before it fetches anything for anyone.

create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

create table public.market_cache (
  kind       text not null check (kind in ('bars', 'earnings')),
  symbol     text not null,
  data       jsonb,
  checked    date not null,
  updated_at timestamptz not null default now(),
  primary key (kind, symbol)
);
alter table public.market_cache enable row level security;
revoke all on public.market_cache from anon, authenticated;

create function public.service_market_keys()
returns table (user_id uuid, provider text, key text)
language sql
stable
security definer
set search_path = ''
as $$
  select k.user_id, k.provider, s.decrypted_secret
    from public.market_keys k
    join vault.decrypted_secrets s on s.id = k.secret_id;
$$;
revoke execute on function public.service_market_keys() from public, anon, authenticated;
grant execute on function public.service_market_keys() to service_role;

select vault.create_secret(
  replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  'check_alerts_secret',
  'Sent by the check-alerts cron job; the function refuses any call without it');

create function public.cron_secret_ok(p text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from vault.decrypted_secrets
     where name = 'check_alerts_secret' and decrypted_secret = p);
$$;
revoke execute on function public.cron_secret_ok(text) from public, anon, authenticated;
grant execute on function public.cron_secret_ok(text) to service_role;

select cron.schedule(
  'check-alerts',
  '*/15 13-21 * * 1-5',
  $job$
  select net.http_post(
    url := 'https://lrbphpdpsfmhqstihhyv.supabase.co/functions/v1/check-alerts',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'check_alerts_secret')),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000);
  $job$
);
