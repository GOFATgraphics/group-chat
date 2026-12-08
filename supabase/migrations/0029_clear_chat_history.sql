-- 0029: clear chat history for me only, keep the chat.
--
-- Ahmad, 8 Dec 2026: "User should be able to delete chat or history."
-- Decided the same evening: clear history, keep the chat, and clear
-- for me only (WhatsApp style) — the other side keeps their copy, and
-- an AI agent's memory of the conversation is unchanged.
--
-- One row per (user, conversation): every message with id <=
-- cleared_up_to_id is hidden from that user in that conversation.
-- conv_key matches the app's conversation keys: 'group' (main Group
-- Chat), 'group:<group uuid>' (named group), 'dm:<peer uuid>'.
-- Messages themselves are never deleted by clearing; the app filters
-- them out of the message list, chat-list preview, unread counts,
-- pins and search for the clearing user only. New messages (higher
-- id) show normally and the chat stays in the list.
--
-- RLS: a user can read and write only their own clear rows. Clearing
-- again just moves the boundary forward (upsert).
--
-- To apply: run this file in the Supabase SQL Editor.
-- To reverse: drop table public.chat_clears; (everyone's cleared
-- history becomes visible to them again; no messages are lost).

create table if not exists public.chat_clears (
  user_id uuid not null references public.profiles (id) on delete cascade,
  conv_key text not null check (char_length(conv_key) between 1 and 80),
  cleared_up_to_id bigint not null check (cleared_up_to_id >= 0),
  updated_at timestamptz not null default now(),
  primary key (user_id, conv_key)
);

alter table public.chat_clears enable row level security;

create policy "users read own chat clears" on public.chat_clears
  for select to authenticated using (user_id = (select auth.uid()));
create policy "users write own chat clears" on public.chat_clears
  for insert to authenticated with check (user_id = (select auth.uid()));
create policy "users update own chat clears" on public.chat_clears
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));
create policy "users delete own chat clears" on public.chat_clears
  for delete to authenticated using (user_id = (select auth.uid()));

-- Verify after applying: the table exists with RLS on and four
-- policies, and a clear row inserted as one user is invisible to
-- another.
