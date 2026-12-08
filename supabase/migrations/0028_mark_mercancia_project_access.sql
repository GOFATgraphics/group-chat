-- 0028: give Mark (mark.allen) the Mercancia project in his account.
--
-- Mark is back (8 Dec 2026). His account mark.allen@edintheclouds.com
-- is a restricted public-signup user: he sees only his assigned agent
-- Gauri (plus the Admin DM). Ahmad asked for the Mercancia project in
-- his account as well.
--
-- Projects access is public.can_access_project() (0019, amended by
-- 0026 and 0027): a project and its queue / trades / references /
-- notes / sync-log rows are readable and writable only by the project
-- owner, the group owner (is_owner()), or a username in the list
-- ('adam', 'ali', 'gauri', 'nadia'). Mark is added for the Mercancia
-- project ONLY, matched by project name, so he does not get the other
-- project ("Mudassir Aminu") or any future project. Deletes stay
-- project-owner only, as before.
--
-- The app side: a restricted user now sees the Projects entry in the
-- chat list only when the projects fetch actually returns a project
-- for them (src/Chat.jsx), so Mark sees Projects -> Mercancia Trade
-- Capture and other restricted users still see no Projects entry.
--
-- To apply: run this file in the Supabase SQL Editor, then verify the
-- function definition and that the clause matches mark.allen for the
-- Mercancia project and not for the other project.
-- To reverse: run the same create-or-replace without the mark.allen
-- clause (the 0027 form).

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
        or me.username in ('adam', 'ali', 'gauri', 'nadia')
        or (me.username = 'mark.allen' and p.name = 'Mercancia Trade Capture')
      )
  );
$$;
revoke execute on function public.can_access_project(uuid) from public, anon;
grant execute on function public.can_access_project(uuid) to authenticated;

-- Verify after applying: pg_get_functiondef shows the mark.allen
-- clause, and evaluating the clause for the mark.allen profile returns
-- true for "Mercancia Trade Capture" and false for every other
-- project.
