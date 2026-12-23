-- DRAFT FOR REVIEW. NOT APPLIED ANYWHERE.
--
-- THE HOLE. The browser may update rows in public.users for its own company,
-- and nothing limits WHICH COLUMNS. So any signed-in admin or supervisor can
-- call Supabase directly and set their own role to 'support', and a support
-- user may open any company. Shown on live on 23 Dec 2026 with throwaway
-- accounts in the [TEST] company, since deleted.
--
-- THE FIX. For anybody who is not the server, the columns that decide who a
-- person is and what they may do cannot change. Roles are changed by the API,
-- which checks who is asking and uses the service role.
--
-- What the dashboard does from the browser still works: add a team member,
-- clear a PIN, switch somebody on or off, edit a name.

begin;

create function public.users_guard_privileges()
returns trigger
language plpgsql
-- NOT security definer: current_user has to be the caller's own role.
set search_path = public, pg_temp
as $$
begin
  if current_user not in ('anon', 'authenticated') then
    return new;
  end if;

  if tg_op = 'INSERT' then
    -- An allow-list, so a powerful role added later is refused until listed.
    -- coalesce: a null would otherwise slip past "not in".
    if coalesce(new.role, '') not in ('installer', 'foreman', 'admin', 'field', 'subcontractor')
       or coalesce(new.is_superadmin, false)
       or new.auth_user_id is not null then
      raise exception 'Not allowed to add a user with these privileges'
        using errcode = '42501';
    end if;
    return new;
  end if;

  if new.id is distinct from old.id
     or new.role is distinct from old.role
     or new.is_superadmin is distinct from old.is_superadmin
     or new.auth_user_id is distinct from old.auth_user_id
     or new.company_id is distinct from old.company_id then
    raise exception 'Not allowed to change this user''s role, company or sign-in'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger users_guard_privileges
  before insert or update on public.users
  for each row execute function public.users_guard_privileges();

commit;

-- TO UNDO:
--   drop trigger users_guard_privileges on public.users;
--   drop function public.users_guard_privileges();
