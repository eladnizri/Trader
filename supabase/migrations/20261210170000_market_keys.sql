-- Market-data keys: each person's own Twelve Data and Finnhub keys.
--
-- The key itself lives encrypted in Supabase Vault; market_keys holds only
-- a pointer to it and the last four characters, so the app can show which
-- key is connected. A person saves, reads and removes their own keys only,
-- through the three functions below. The alert engine (service role) reads
-- them in stage 4. When a row goes - key removed or account deleted - its
-- Vault secret goes with it.
create table public.market_keys (
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  provider   text not null check (provider in ('twelvedata', 'finnhub')),
  secret_id  uuid not null,
  hint       text,
  updated_at timestamptz not null default now(),
  primary key (user_id, provider)
);

alter table public.market_keys enable row level security;
revoke all on public.market_keys from anon;
revoke insert, update, delete on public.market_keys from authenticated;
create policy "read own key status" on public.market_keys for select to authenticated
  using ((select auth.uid()) = user_id);

create function public.set_market_key(p_provider text, p_key text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  k   text := btrim(coalesce(p_key, ''));
  sid uuid;
begin
  if uid is null then raise exception 'not signed in'; end if;
  if p_provider not in ('twelvedata', 'finnhub') then raise exception 'unknown provider'; end if;
  if length(k) not between 8 and 200 then raise exception 'bad key'; end if;
  select secret_id into sid from public.market_keys where user_id = uid and provider = p_provider;
  if sid is null then
    sid := vault.create_secret(k, 'market_key:' || uid || ':' || p_provider, 'market-data key');
    insert into public.market_keys (user_id, provider, secret_id, hint)
    values (uid, p_provider, sid, right(k, 4));
  else
    perform vault.update_secret(sid, k);
    update public.market_keys set hint = right(k, 4), updated_at = now()
     where user_id = uid and provider = p_provider;
  end if;
end;
$$;

create function public.get_market_keys()
returns table (provider text, api_key text)
language sql
stable
security definer
set search_path = ''
as $$
  select k.provider, s.decrypted_secret
    from public.market_keys k
    join vault.decrypted_secrets s on s.id = k.secret_id
   where k.user_id = auth.uid();
$$;

create function public.delete_market_key(p_provider text)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from public.market_keys where user_id = auth.uid() and provider = p_provider;
$$;

revoke execute on function public.set_market_key(text, text), public.get_market_keys(),
  public.delete_market_key(text) from public, anon;
grant execute on function public.set_market_key(text, text), public.get_market_keys(),
  public.delete_market_key(text) to authenticated;

create function private.drop_market_secret()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from vault.secrets where id = old.secret_id;
  return old;
end;
$$;
revoke execute on function private.drop_market_secret() from public, anon, authenticated;

create trigger drop_market_secret
  after delete on public.market_keys
  for each row execute function private.drop_market_secret();
