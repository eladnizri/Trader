-- Open sign-up, with a ceiling: anyone with the link can create an account,
-- but no more than MAX accounts can exist. This keeps a leaked link from
-- filling the free project. Raise the number here to allow more.
-- (The two automated-test accounts count too: 12 leaves room for 10 people.)
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create function private.limit_users()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select count(*) from auth.users) >= 12 then
    raise exception 'user limit reached';
  end if;
  return new;
end;
$$;

revoke execute on function private.limit_users() from public, anon, authenticated;

create trigger limit_users
  before insert on auth.users
  for each row execute function private.limit_users();
