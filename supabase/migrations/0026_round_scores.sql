-- ===========================================================================
-- Live scoring: score each round on fight night, compare with your room
-- ===========================================================================
--
-- On fight night the live view lets a player score every round of a bout the
-- way a judge does (10-9, 10-8, 10-10). When the result lands the app sets
-- their card against the official decision, and against the cards the rest
-- of a room kept. No points are at stake: this is a scorecard, not a pick.
--
-- One row per player, card, bout and round: round_scores. Writes only through
-- score_round(), which enforces:
--   - an email-linked account (is_account());
--   - fight night only: the card's date is the Eastern date today or
--     yesterday (a card runs past midnight Eastern);
--   - a round of 1 to 5 and a real ten-point-must score (10-9, 10-8, 10-7
--     either way, or 10-10); both scores null clears the round;
--   - at most 150 rounds per player per card (a full card scored twice over).
-- A player reads their own rows. A room's members read each other's through
-- room_round_scores(room, date), members only, like 0024's room_early_picks.
--
-- Deleting an account: the table is in 0014's delete_my_account and
-- refuse_deleted_account lists (0014 is re-runnable), and the trigger below
-- covers an install that applies this without re-running 0014. Rows are
-- personal to the player, not to a room, so leaving or deleting a room keeps
-- them; the room just stops reading them.
--
-- Additive and safe in any deploy order: until this is applied the app keeps
-- each card on the device only and says the room comparison isn't on yet.
--
-- Paste into the Supabase SQL editor to apply, then run the check query in
-- CLAUDE.md ("0026 round scores"). Rollback at the bottom.
-- ===========================================================================

create table if not exists public.round_scores (
  user_id    text not null,
  event_date text not null check (event_date ~ '^\d{4}-\d{2}-\d{2}$'),
  f1         text not null check (char_length(btrim(f1)) between 2 and 60),
  f2         text not null check (char_length(btrim(f2)) between 2 and 60),
  round      smallint not null check (round between 1 and 5),
  s1         smallint not null check (s1 between 7 and 10),
  s2         smallint not null check (s2 between 7 and 10),
  nickname   text check (nickname is null or char_length(nickname) <= 60),
  updated_at timestamptz not null default now(),
  primary key (user_id, event_date, f1, f2, round),
  check ((s1 = 10 and s2 between 7 and 10) or (s2 = 10 and s1 between 7 and 9))
);
create index if not exists round_scores_date_idx on public.round_scores (event_date);

alter table public.round_scores enable row level security;

drop policy if exists round_scores_select_own on public.round_scores;
create policy round_scores_select_own on public.round_scores
  for select to authenticated using (user_id = auth.uid()::text);

revoke all on public.round_scores from anon, authenticated;
grant select on public.round_scores to authenticated;
grant select, insert, update, delete on public.round_scores to service_role;

create or replace function public.score_round(p_date text, p_f1 text, p_f2 text, p_round integer,
                                              p_s1 integer, p_s2 integer, p_nick text)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  me text := auth.uid()::text;
  today date := (now() at time zone 'America/New_York')::date;
  a text := btrim(coalesce(p_f1, ''));
  b text := btrim(coalesce(p_f2, ''));
  v1 integer := p_s1;
  v2 integer := p_s2;
  t text;
  n integer;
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
  -- One row per round whichever order the scrape lists the fighters in: the
  -- names are stored alphabetically (case-insensitive) and the scores swapped
  -- with them, so a flip after round 1 updates round 1 rather than adding a
  -- second copy of it.
  if lower(a) collate "C" > lower(b) collate "C" then
    t := a; a := b; b := t;
    n := v1; v1 := v2; v2 := n;
  end if;
  if p_round is null or p_round < 1 or p_round > 5 then raise exception 'no such round'; end if;
  if v1 is null and v2 is null then
    delete from round_scores where user_id = me and event_date = p_date and f1 = a and f2 = b and round = p_round;
    return true;
  end if;
  if v1 is null or v2 is null
     or not ((v1 = 10 and v2 between 7 and 10) or (v2 = 10 and v1 between 7 and 9)) then
    raise exception 'not a round score';
  end if;
  perform pg_advisory_xact_lock(hashtext('rounds:' || me || ':' || p_date));
  if not exists (select 1 from round_scores where user_id = me and event_date = p_date and f1 = a and f2 = b and round = p_round)
     and (select count(*) from round_scores where user_id = me and event_date = p_date) >= 150 then
    raise exception 'too many rounds';
  end if;
  insert into round_scores (user_id, event_date, f1, f2, round, s1, s2, nickname, updated_at)
  values (me, p_date, a, b, p_round, v1, v2, nullif(left(btrim(coalesce(p_nick, '')), 60), ''), now())
  on conflict (user_id, event_date, f1, f2, round)
  do update set s1 = excluded.s1, s2 = excluded.s2, nickname = excluded.nickname, updated_at = now();
  return true;
end $$;

-- A room's cards for one card date: members only, and only the rows of the
-- room's members.
create or replace function public.room_round_scores(p_room uuid, p_date text)
returns table (user_id text, nickname text, f1 text, f2 text, round smallint, s1 smallint, s2 smallint)
language sql stable security definer set search_path = public as $$
  select s.user_id, s.nickname, s.f1, s.f2, s.round, s.s1, s.s2
    from round_scores s
    join room_members m on m.room_id = p_room and m.user_id = s.user_id
   where s.event_date = p_date
     and public.is_room_member(p_room)
$$;

revoke all on function public.score_round(text, text, text, integer, integer, integer, text),
  public.room_round_scores(uuid, text) from public, anon;
grant execute on function public.score_round(text, text, text, integer, integer, integer, text),
  public.room_round_scores(uuid, text) to authenticated;

-- A deleted account stays deleted (0014's guard), and its cards go with the
-- login on an install that hasn't re-run 0014.
do $$
begin
  if to_regprocedure('public.refuse_deleted_account()') is not null then
    drop trigger if exists refuse_deleted_account on public.round_scores;
    create trigger refuse_deleted_account before insert or update on public.round_scores
      for each row execute function public.refuse_deleted_account();
  end if;
end $$;

create or replace function public.round_scores_forget_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  delete from public.round_scores where user_id = old.id::text;
  return old;
end $$;
revoke all on function public.round_scores_forget_user() from public, anon, authenticated;

do $$
begin
  if to_regclass('auth.users') is not null then
    drop trigger if exists round_scores_forget_user on auth.users;
    create trigger round_scores_forget_user after delete on auth.users
      for each row execute function public.round_scores_forget_user();
  end if;
end $$;

-- Rollback:
-- drop trigger if exists round_scores_forget_user on auth.users;
-- drop function if exists public.round_scores_forget_user();
-- drop function if exists public.room_round_scores(uuid, text);
-- drop function if exists public.score_round(text, text, text, integer, integer, integer, text);
-- drop table if exists public.round_scores;
