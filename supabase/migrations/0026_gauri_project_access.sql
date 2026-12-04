-- 0026: let Gauri finish trades while she covers for Ali.
--
-- The Projects (trade dashboard) gate is public.can_access_project()
-- from 0019: a project and its queue / trades / references / notes /
-- sync-log rows are visible only to the project owner, the group owner
-- (username 'mubarak', via is_owner()), or an AI member whose username
-- is 'adam' or 'ali'. Gauri is not in that list, so every Projects call
-- she makes returns no rows (the API reports 404) and she cannot finish
-- trades, even though Mubarak has confirmed she is taking over Ali's
-- finishing work until he is back.
--
-- This replaces the function with 'gauri' added to the AI-member list.
-- Nothing else changes: deletes stay project-owner only, and all the
-- 0019 policies call this one function, so they pick the change up
-- without being recreated.
--
-- To reverse (when Ali is back and Gauri should no longer have access),
-- run the same create-or-replace with the list back to ('adam', 'ali').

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
        or me.username in ('adam', 'ali', 'gauri')
      )
  );
$$;
revoke execute on function public.can_access_project(uuid) from public, anon;
grant execute on function public.can_access_project(uuid) to authenticated;

-- Verify after applying (as gauri, via the agent API): GET /api/projects
-- returns the Mercancia project instead of an empty list / 404, and a
-- PATCH of a trade row to stage "finished" succeeds. As a control, a
-- member outside the set (for example mudassir) still gets no rows.
