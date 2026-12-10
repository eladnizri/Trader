-- Web Push: devices, and the VAPID key pair that signs every message.
--
-- * save_push_sub(): the app registers this device for the signed-in person.
--   A device belongs to whoever registered it last, so signing in to another
--   account on the same phone moves it rather than failing. At most ten
--   devices a person.
-- * push_sub_failed(): the sender counts a failed delivery; a device that
--   keeps failing (twenty in a row) is dropped. 404/410 drop it at once.
-- * The VAPID private key is generated inside an Edge Function on first use
--   and kept in Vault (service_set_vapid). Only the service role can read it
--   back (service_vapid). The public key is not a secret: the app carries it,
--   and vapid_public_key() lets anyone check which one is current.

create function public.save_push_sub(p_endpoint text, p_p256dh text, p_auth text, p_ua text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
begin
  if uid is null then raise exception 'not signed in'; end if;
  if p_endpoint !~ '^https://' or length(p_endpoint) > 1000
     or length(coalesce(p_p256dh, '')) not between 80 and 100
     or length(coalesce(p_auth, '')) not between 16 and 32 then
    raise exception 'bad subscription';
  end if;
  delete from public.push_subs where endpoint = p_endpoint and user_id <> uid;
  insert into public.push_subs (user_id, endpoint, p256dh, auth, ua)
  values (uid, p_endpoint, p_p256dh, p_auth, left(p_ua, 200))
  on conflict (endpoint) do update
    set p256dh = excluded.p256dh, auth = excluded.auth, ua = excluded.ua, fail_count = 0;
  delete from public.push_subs
   where user_id = uid and id not in (
     select id from public.push_subs where user_id = uid order by created_at desc limit 10);
end;
$$;
revoke execute on function public.save_push_sub(text, text, text, text) from public, anon;
grant execute on function public.save_push_sub(text, text, text, text) to authenticated;

create function public.push_sub_failed(p_id bigint)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.push_subs set fail_count = fail_count + 1 where id = p_id;
  delete from public.push_subs where id = p_id and fail_count >= 20;
$$;
revoke execute on function public.push_sub_failed(bigint) from public, anon, authenticated;
grant execute on function public.push_sub_failed(bigint) to service_role;

create function public.service_vapid()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'vapid_private_jwk';
$$;
revoke execute on function public.service_vapid() from public, anon, authenticated;
grant execute on function public.service_vapid() to service_role;

create function public.service_set_vapid(p_jwk text, p_public text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (select 1 from vault.secrets where name = 'vapid_private_jwk') then return; end if;
  perform vault.create_secret(p_jwk, 'vapid_private_jwk', 'Web Push signing key (VAPID), private');
  perform vault.create_secret(p_public, 'vapid_public_key', 'Web Push signing key (VAPID), public');
end;
$$;
revoke execute on function public.service_set_vapid(text, text) from public, anon, authenticated;
grant execute on function public.service_set_vapid(text, text) to service_role;

create function public.vapid_public_key()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'vapid_public_key';
$$;
grant execute on function public.vapid_public_key() to anon, authenticated;
