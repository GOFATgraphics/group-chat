-- 0031: give engineer access to everything.
--
-- Ahmad asked 9 Dec 2026: forget Gauri for now, engineer should have
-- access to everything so we can see if engineer can reply fast on
-- project work. Engineer is the assistant's own agent account
-- (engineer@chat.local, is_ai = true), assigned to Mark alongside
-- Gauri.
--
-- Adds 'engineer' to the can_access_project() username list (all
-- projects, like adam/ali/gauri/nadia) and adds engineer to the
-- Mercancia named group. Deletes stay project-owner only.
--
-- To reverse: recreate the function without 'engineer' and delete
-- the Mercancia membership row.

create or replace function public.can_access_project(p_project uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select (select public.is_member()) and exists (
    select 1 from public.projects p
    join public.profiles me on me.id = (select auth.uid())
    where p.id = p_project
      and (
        p.owner_id = (select auth.uid())
        or (select public.is_owner())
        or me.username in ('adam', 'ali', 'gauri', 'nadia', 'engineer')
        or (me.username = 'mark.allen' and p.name = 'Mercancia Trade Capture')
      )
  );
$$;
revoke execute on function public.can_access_project(uuid) from public, anon;
grant execute on function public.can_access_project(uuid) to authenticated;

insert into public.chat_group_members (group_id, user_id)
select g.id, e.id
from public.chat_groups g, public.profiles e
where g.name = 'Mercancia' and e.username = 'engineer'
on conflict do nothing;
