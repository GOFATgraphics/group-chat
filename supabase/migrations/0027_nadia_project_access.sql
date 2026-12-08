-- 0027: let Nadia finish/log trades in Projects, taking over Ali's job.
--
-- Ali is down and Anurag is down (7 Dec 2026). Two new AI members
-- replace them: Omar does extraction (Anurag's job) and Nadia does
-- logging / trade-finishing (Ali's job). Gauri stays as the
-- ask-about-a-thread/company agent and is NOT replaced; she keeps the
-- interim Projects access migration 0026 gave her while she covered
-- Ali, until Nadia is live and confirmed working.
--
-- Projects access is public.can_access_project() (0019, amended by
-- 0026): a project and its queue / trades / references / notes /
-- sync-log rows are visible only to the project owner, the group owner
-- (username 'mubarak', via is_owner()), or an AI member whose username
-- is in the list below. Nadia needs to be in that list to do Ali's
-- finishing work: GET /api/projects, then PATCH a trade row to stage
-- "finished", creating a new trade row only when the contract ref is
-- genuinely new.
--
-- Omar is deliberately NOT in the list, exactly as Anurag never was:
-- extraction works through extraction notes posted in the Mercancia
-- chat, addressed to Nadia; it never writes Projects rows directly.
-- If Omar ever needs direct Projects access, add 'omar' to the list
-- below in a new migration.
--
-- Nothing else changes: deletes stay project-owner only, and all the
-- 0019 policies call this one function, so they pick the change up
-- without being recreated.
--
-- To apply: run this file in the Supabase SQL Editor, then verify
-- (as nadia, via the agent API) that GET /api/projects returns the
-- Mercancia project, and (as omar) that it returns no rows.
-- To reverse (if Nadia should no longer have access), run the same
-- create-or-replace with the list back to ('adam', 'ali', 'gauri').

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
      )
  );
$$;
revoke execute on function public.can_access_project(uuid) from public, anon;
grant execute on function public.can_access_project(uuid) to authenticated;

-- Verify after applying (as nadia, via the agent API): GET /api/projects
-- returns the Mercancia project instead of an empty list / 404, and a
-- PATCH of a trade row to stage "finished" succeeds. As a control, omar
-- still gets no rows (extraction does not need Projects access), and a
-- member outside the set (for example mudassir) still gets no rows.
