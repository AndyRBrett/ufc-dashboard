-- ===========================================================================
-- Between-bout trivia: one question per bout, fastest right answers win
-- ===========================================================================
--
-- On fight night, while the next bout hasn't started, every phone in the live
-- view gets one multiple-choice question about that bout's fighters (more pro
-- wins, longer reach, the betting favorite...). The app builds the question
-- from the card and fighter data it already has, grades the answer on the
-- phone, and races the room: the first right answer for a bout is 3 points,
-- the second 2, every later right answer 1.
--
-- trivia_answers: one row per player, card and bout. Writes only through
-- answer_trivia(), which enforces:
--   - an email-linked account (is_account());
--   - fight night only: the card's date is the Eastern date today or
--     yesterday (a card runs past midnight Eastern);
--   - one answer per bout, never changed (a second answer is refused, so a
--     player can't try every option);
--   - the bout hasn't started: a round bell (0029) in any room the player is
--     in refuses it;
--   - at most 40 answers per player per card.
-- answered_at is the server's clock, so a room's race is ordered fairly.
-- A room's members read each other's answers through room_trivia(room, date),
-- members only, like 0029's room_finish_calls. The chosen option isn't
-- returned, only whether it was right.
--
-- Deleting an account: delete_my_account (0014, its lists now name
-- trivia_answers) and the triggers below remove its answers and refuse new
-- rows for a deleted account, as 0029 does.
--
-- Additive and safe in any deploy order: until this is applied the app keeps
-- answers on the device only and says the room race isn't on yet.
--
-- Paste into the Supabase SQL editor to apply, then run the check query in
-- CLAUDE.md ("0032 trivia"). Rollback at the bottom.
-- ===========================================================================

create table if not exists public.trivia_answers (
  user_id     text not null,
  event_date  text not null check (event_date ~ '^\d{4}-\d{2}-\d{2}$'),
  f1          text not null check (char_length(btrim(f1)) between 2 and 60),
  f2          text not null check (char_length(btrim(f2)) between 2 and 60),
  qid         text not null check (qid ~ '^[a-z]{2,12}$'),
  answer      text not null check (char_length(btrim(answer)) between 1 and 60),
  correct     boolean not null,
  nickname    text check (nickname is null or char_length(nickname) <= 60),
  answered_at timestamptz not null default now(),
  primary key (user_id, event_date, f1, f2)
);
create index if not exists trivia_answers_date_idx on public.trivia_answers (event_date);

alter table public.trivia_answers enable row level security;

drop policy if exists trivia_answers_select_own on public.trivia_answers;
create policy trivia_answers_select_own on public.trivia_answers
  for select to authenticated using (user_id = auth.uid()::text);

revoke all on public.trivia_answers from anon, authenticated;
grant select on public.trivia_answers to authenticated;
grant select, insert, update, delete on public.trivia_answers to service_role;

create or replace function public.answer_trivia(p_date text, p_f1 text, p_f2 text, p_qid text,
                                                p_answer text, p_correct boolean, p_nick text)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  me text := auth.uid()::text;
  today date := (now() at time zone 'America/New_York')::date;
  a text := btrim(coalesce(p_f1, ''));
  b text := btrim(coalesce(p_f2, ''));
  t text;
begin
  if me is null then raise exception 'not signed in'; end if;
  if not public.is_account() then raise exception 'link an email first'; end if;
  if p_date is null or p_date !~ '^\d{4}-\d{2}-\d{2}$'
     or p_date not in (today::text, (today - 1)::text) then
    raise exception 'not fight night';
  end if;
  if char_length(a) < 2 or char_length(a) > 60 or char_length(b) < 2 or char_length(b) > 60 or lower(a) = lower(b) then
    raise exception 'no such bout';
  end if;
  -- Stored alphabetically (case-insensitive), as 0026 and 0029 do.
  if lower(a) collate "C" > lower(b) collate "C" then t := a; a := b; b := t; end if;
  if p_qid is null or p_qid !~ '^[a-z]{2,12}$' then raise exception 'no such question'; end if;
  if p_answer is null or char_length(btrim(p_answer)) not between 1 and 60 then raise exception 'no answer'; end if;
  if p_correct is null then raise exception 'no answer'; end if;
  if exists (select 1 from round_bells g join room_members m on m.room_id = g.room_id and m.user_id = me
              where g.event_date = p_date and g.f1 = a and g.f2 = b and g.round >= 1) then
    raise exception 'bout started';
  end if;
  perform pg_advisory_xact_lock(hashtext('trivia:' || me || ':' || p_date));
  if exists (select 1 from trivia_answers where user_id = me and event_date = p_date and f1 = a and f2 = b) then
    raise exception 'already answered';
  end if;
  if (select count(*) from trivia_answers where user_id = me and event_date = p_date) >= 40 then
    raise exception 'too many answers';
  end if;
  insert into trivia_answers (user_id, event_date, f1, f2, qid, answer, correct, nickname)
  values (me, p_date, a, b, p_qid, btrim(p_answer), p_correct, nullif(left(btrim(coalesce(p_nick, '')), 60), ''));
  return true;
end $$;

-- A room's answers for one card date: members only, without the option chosen.
create or replace function public.room_trivia(p_room uuid, p_date text)
returns table (user_id text, nickname text, f1 text, f2 text, qid text, correct boolean, answered_at timestamptz)
language sql stable security definer set search_path = public as $$
  select x.user_id, x.nickname, x.f1, x.f2, x.qid, x.correct, x.answered_at
    from trivia_answers x
    join room_members m on m.room_id = p_room and m.user_id = x.user_id
   where x.event_date = p_date
     and public.is_room_member(p_room)
$$;

revoke all on function public.answer_trivia(text, text, text, text, text, boolean, text),
  public.room_trivia(uuid, text) from public, anon;
grant execute on function public.answer_trivia(text, text, text, text, text, boolean, text),
  public.room_trivia(uuid, text) to authenticated;

do $$
begin
  if to_regprocedure('public.refuse_deleted_account()') is not null then
    drop trigger if exists refuse_deleted_account on public.trivia_answers;
    create trigger refuse_deleted_account before insert or update on public.trivia_answers
      for each row execute function public.refuse_deleted_account();
  end if;
end $$;

create or replace function public.trivia_answers_forget_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  delete from public.trivia_answers where user_id = old.id::text;
  return old;
end $$;
revoke all on function public.trivia_answers_forget_user() from public, anon, authenticated;

do $$
begin
  if to_regclass('auth.users') is not null then
    drop trigger if exists trivia_answers_forget_user on auth.users;
    create trigger trivia_answers_forget_user after delete on auth.users
      for each row execute function public.trivia_answers_forget_user();
  end if;
end $$;

-- Rollback:
-- drop trigger if exists trivia_answers_forget_user on auth.users;
-- drop function if exists public.trivia_answers_forget_user();
-- drop function if exists public.room_trivia(uuid, text);
-- drop function if exists public.answer_trivia(text, text, text, text, text, boolean, text);
-- drop table if exists public.trivia_answers;
