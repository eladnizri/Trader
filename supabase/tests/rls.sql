-- Row level security check: user A must not read or change anything of
-- user B's, in any table, and the anon role must not read anything at all.
-- Runs inside a transaction and rolls back, so it leaves nothing behind.
-- Needs two existing users; set their emails below. Raises on any leak and
-- returns 'rls ok' otherwise.
begin;

select set_config('test.a', (select id::text from auth.users where email = 'swingplus-test-a@example.com'), true);
select set_config('test.b', (select id::text from auth.users where email = 'swingplus-test-b@example.com'), true);

-- B's rows, written as the service role would.
insert into public.user_state (user_id, state) values (current_setting('test.b')::uuid, '{"secret": 1}')
  on conflict (user_id) do nothing;
insert into public.push_subs (user_id, endpoint, p256dh, auth)
  values (current_setting('test.b')::uuid, 'https://push.example/rls-test-b', 'k', 'a');
insert into public.alert_state (user_id, key, value) values (current_setting('test.b')::uuid, 'rls|test', '{}');
insert into public.quotes (user_id, symbol, price, prev_close, at) values (current_setting('test.b')::uuid, 'RLS', 1, 1, now());

-- ---------------------------------------------------------------- as A
set local role authenticated;
select set_config('request.jwt.claims',
  json_build_object('sub', current_setting('test.a'), 'role', 'authenticated')::text, true);

do $$
declare
  b uuid := current_setting('test.b')::uuid;
  n int;
begin
  if auth.uid() is distinct from current_setting('test.a')::uuid then raise exception 'not acting as A'; end if;

  -- read
  select count(*) into n from public.user_state  where user_id = b; if n > 0 then raise exception 'LEAK: A reads B user_state'; end if;
  select count(*) into n from public.push_subs   where user_id = b; if n > 0 then raise exception 'LEAK: A reads B push_subs'; end if;
  select count(*) into n from public.alert_state where user_id = b; if n > 0 then raise exception 'LEAK: A reads B alert_state'; end if;
  select count(*) into n from public.quotes      where user_id = b; if n > 0 then raise exception 'LEAK: A reads B quotes'; end if;

  -- update and delete: silently match nothing
  update public.user_state set state = '{}' where user_id = b; get diagnostics n = row_count;
  if n > 0 then raise exception 'LEAK: A updates B user_state'; end if;
  delete from public.user_state where user_id = b; get diagnostics n = row_count;
  if n > 0 then raise exception 'LEAK: A deletes B user_state'; end if;
  update public.push_subs set fail_count = 9 where user_id = b; get diagnostics n = row_count;
  if n > 0 then raise exception 'LEAK: A updates B push_subs'; end if;
  delete from public.push_subs where user_id = b; get diagnostics n = row_count;
  if n > 0 then raise exception 'LEAK: A deletes B push_subs'; end if;

  -- insert as B: refused
  begin
    insert into public.push_subs (user_id, endpoint, p256dh, auth) values (b, 'https://push.example/rls-test-a', 'k', 'a');
    raise exception 'LEAK: A inserts a push_subs row as B';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.alert_state (user_id, key) values (auth.uid(), 'x');
    raise exception 'LEAK: A writes alert_state';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.quotes (user_id, symbol, price, at) values (auth.uid(), 'X', 1, now());
    raise exception 'LEAK: A writes quotes';
  exception when insufficient_privilege then null;
  end;

  -- save_state writes A's own row only
  perform public.save_state('{"mine": 1}'::jsonb, coalesce((select version from public.user_state where user_id = auth.uid()), 0));
end $$;

reset role;
do $$
begin
  if (select state from public.user_state where user_id = current_setting('test.b')::uuid) <> '{"secret": 1}'::jsonb then
    raise exception 'LEAK: B state changed';
  end if;
  if (select state from public.user_state where user_id = current_setting('test.a')::uuid) <> '{"mine": 1}'::jsonb then
    raise exception 'save_state did not write A';
  end if;
end $$;

-- ---------------------------------------------------------------- as anon
set local role anon;
do $$
begin
  begin perform 1 from public.user_state;  raise exception 'LEAK: anon reads user_state';  exception when insufficient_privilege then null; end;
  begin perform 1 from public.push_subs;   raise exception 'LEAK: anon reads push_subs';   exception when insufficient_privilege then null; end;
  begin perform 1 from public.alert_state; raise exception 'LEAK: anon reads alert_state'; exception when insufficient_privilege then null; end;
  begin perform 1 from public.quotes;      raise exception 'LEAK: anon reads quotes';      exception when insufficient_privilege then null; end;
  begin perform public.save_state('{}'::jsonb, 0); raise exception 'LEAK: anon calls save_state'; exception when insufficient_privilege then null; end;
end $$;

reset role;
select 'rls ok' as result;
rollback;
