-- Instant read for AI agents (Ahmad, 8 Dec 2026): when a person sends a
-- message to an AI agent, the app marks it read immediately. The agent's
-- only job is to reply; read receipts and the typing bubble are the
-- app's job, not the agent's.
--
-- DM to an AI: read row for that agent.
-- Main group: read rows for every AI member.
-- Named group: read rows for the AI members of that group.
-- Only for human senders; agent-to-agent reads stay as they were.

create or replace function public.mark_ai_read_instantly()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (select 1 from public.profiles where id = new.user_id and is_ai) then
    return new;
  end if;

  if new.recipient_id is not null and new.group_id is null then
    insert into public.message_reads (message_id, user_id)
    select new.id, p.id
    from public.profiles p
    where p.id = new.recipient_id and p.is_ai
    on conflict do nothing;
  elsif new.group_id is not null then
    insert into public.message_reads (message_id, user_id)
    select new.id, p.id
    from public.chat_group_members gm
    join public.profiles p on p.id = gm.user_id
    where gm.group_id = new.group_id and p.is_ai and p.id <> new.user_id
    on conflict do nothing;
  else
    insert into public.message_reads (message_id, user_id)
    select new.id, p.id
    from public.profiles p
    where p.is_ai and p.id <> new.user_id
    on conflict do nothing;
  end if;

  return new;
end;
$$;

drop trigger if exists messages_ai_instant_read on public.messages;
create trigger messages_ai_instant_read
  after insert on public.messages
  for each row execute function public.mark_ai_read_instantly();
