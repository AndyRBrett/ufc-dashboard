-- ===========================================================================
-- Fantasy league, part two: a live snake draft, then free agency
-- ===========================================================================
--
-- 0025 let every member of a room pick up to 5 fighters whenever they liked.
-- This turns a room's season into a real league:
--
--   1. The commissioner (the room's owner) starts the draft with a pick
--      clock. The order is the room's members, shuffled; rounds run as a
--      snake (1..n, then n..1), FANTASY_ROSTER (5) rounds.
--   2. On your turn you draft one fighter (fantasy_draft). When the clock
--      runs out, the first fighter still free in your queue (fantasy_queue,
--      yours only) is drafted for you, else your turn passes. A manager who
--      left the room or whose roster is already full is passed at once.
--      Nothing runs in the background: whoever opens the league next
--      (fantasy_tick, any member) catches the draft up, every missed clock
--      starting when the one before it ran out, so the result doesn't
--      depend on when someone looked.
--   3. When every turn is used the league is done and free agency opens:
--      anyone in the room, including members who joined later, adds free
--      fighters up to a full roster (0025's rules, unchanged).
--
-- The commissioner can skip the manager on the clock (fantasy_skip_turn),
-- for a member who has gone quiet in a slow draft.
--
-- fantasy_draft (0025) is replaced: before a draft starts it refuses
-- ("draft not started"); while drafting it takes only the manager on the
-- clock, and records the overall pick number; afterwards it is free agency.
-- fantasy_release (0025) is replaced only to refuse while drafting, so a
-- roster can't be emptied mid-draft to skip ahead.
--
-- Members read their room's league (is_room_member); a queue is read only
-- by its owner. Writes only through the functions below.
--
-- Deleting a room deletes its league and queues (cascade). Deleting an
-- account: fantasy_queue is in 0014's lists (re-run 0014 to pick it up), and
-- the trigger below deletes the account's queues and blanks its seat in any
-- draft order (the seat is then passed) on an install that hasn't.
--
-- Additive: until this is applied the app's 🏟️ Fantasy sheet says the
-- league isn't switched on yet. Paste into the Supabase SQL editor, then run
-- the check query in CLAUDE.md ("0028 fantasy live draft"). Rollback at the
-- bottom.
-- ===========================================================================

alter table public.fantasy_picks add column if not exists pick_no integer check (pick_no is null or pick_no >= 1);

create table if not exists public.fantasy_leagues (
  room_id         uuid not null references public.rooms(id) on delete cascade,
  season          integer not null check (season between 2026 and 2100),
  status          text not null default 'drafting' check (status in ('drafting', 'done')),
  draft_order     text[] not null check (cardinality(draft_order) between 1 and 50),
  rounds          integer not null default 5 check (rounds between 1 and 5),
  pick_seconds    integer not null check (pick_seconds between 30 and 86400),
  turn            integer not null default 0 check (turn >= 0),
  turn_started_at timestamptz not null default now(),
  started_at      timestamptz not null default now(),
  finished_at     timestamptz,
  primary key (room_id, season)
);
alter table public.fantasy_leagues enable row level security;
drop policy if exists fantasy_leagues_select on public.fantasy_leagues;
create policy fantasy_leagues_select on public.fantasy_leagues
  for select to authenticated using (public.is_room_member(room_id));
revoke all on public.fantasy_leagues from anon, authenticated;
grant select on public.fantasy_leagues to authenticated;
grant select, insert, update, delete on public.fantasy_leagues to service_role;

create table if not exists public.fantasy_queue (
  room_id    uuid not null references public.rooms(id) on delete cascade,
  season     integer not null check (season between 2026 and 2100),
  user_id    text not null,
  nickname   text check (nickname is null or char_length(nickname) <= 60),
  fighters   text[] not null default '{}' check (cardinality(fighters) <= 25),
  updated_at timestamptz not null default now(),
  primary key (room_id, season, user_id)
);
create index if not exists fantasy_queue_user_idx on public.fantasy_queue (user_id);
alter table public.fantasy_queue enable row level security;
drop policy if exists fantasy_queue_select on public.fantasy_queue;
create policy fantasy_queue_select on public.fantasy_queue
  for select to authenticated using (user_id = (select auth.uid())::text and public.is_room_member(room_id));
revoke all on public.fantasy_queue from anon, authenticated;
grant select on public.fantasy_queue to authenticated;
grant select, insert, update, delete on public.fantasy_queue to service_role;

-- The seat (0-based) on the clock at a turn (0-based) of a snake draft with
-- n seats: round 1 runs 0..n-1, round 2 n-1..0, and so on. scoring.js's
-- fantasySnakeSeat is the same; check:fantasy holds them equal.
create or replace function public.fantasy_snake_seat(p_turn integer, p_n integer)
returns integer language sql immutable set search_path = public as $$
  select case when (p_turn / p_n) % 2 = 0 then p_turn % p_n else p_n - 1 - (p_turn % p_n) end
$$;

-- One lock per room and season, shared by every write below and by 0025's
-- fantasy_draft, so the clock, a pick and a skip can't cross.
create or replace function public._fantasy_lock(p_room uuid, p_season integer)
returns void language sql volatile set search_path = public as $$
  select pg_advisory_xact_lock(hashtext('fantasy:' || p_room::text || ':' || p_season::text))
$$;

-- Bring a live draft up to now: pass seats that can't pick (left the room,
-- roster full), and for each clock that has run out draft the first free
-- fighter in that manager's queue or pass the turn. Each missed clock's
-- successor starts when it ran out. Marks the league done after the last
-- turn. The caller holds _fantasy_lock.
create or replace function public._fantasy_advance(p_room uuid, p_season integer)
returns public.fantasy_leagues language plpgsql security definer set search_path = public as $$
declare
  l fantasy_leagues;
  n integer; total integer; uid text; deadline timestamptz; f text; nick text; guard integer := 0;
begin
  select * into l from fantasy_leagues where room_id = p_room and season = p_season for update;
  if not found or l.status <> 'drafting' then return l; end if;
  n := cardinality(l.draft_order);
  total := n * l.rounds;
  loop
    guard := guard + 1;
    exit when guard > 1000;
    if l.turn >= total then
      l.status := 'done'; l.finished_at := now();
      exit;
    end if;
    uid := l.draft_order[public.fantasy_snake_seat(l.turn, n) + 1];
    if uid is null or uid = ''
       or not exists (select 1 from room_members where room_id = p_room and user_id = uid)
       or (select count(*) from fantasy_picks where room_id = p_room and season = p_season and user_id = uid) >= l.rounds then
      l.turn := l.turn + 1;            -- passed at once: the next clock keeps this one's start
      continue;
    end if;
    deadline := l.turn_started_at + make_interval(secs => l.pick_seconds);
    exit when now() < deadline;
    f := null; nick := null;
    select q.x, fq.nickname into f, nick
      from fantasy_queue fq, unnest(fq.fighters) with ordinality as q(x, i)
     where fq.room_id = p_room and fq.season = p_season and fq.user_id = uid
       and char_length(public.fantasy_key(q.x)) >= 2 and char_length(btrim(q.x)) <= 60
       and not exists (select 1 from fantasy_picks p where p.room_id = p_room and p.season = p_season
                                                     and p.fighter_key = public.fantasy_key(q.x))
     order by q.i limit 1;
    -- Dated by the clock that ran out, not by the tick that noticed: a late
    -- catch-up must not cost the pick a card it was in time for, or start its
    -- 24-hour undo late.
    if f is not null then
      insert into fantasy_picks (room_id, season, fighter_key, fighter, user_id, nickname, pick_no, drafted_on, created_at)
      values (p_room, p_season, public.fantasy_key(f), btrim(f), uid, nick, l.turn + 1,
              (deadline at time zone 'America/New_York')::date, deadline);
    end if;
    l.turn := l.turn + 1;
    l.turn_started_at := deadline;
  end loop;
  update fantasy_leagues set status = l.status, turn = l.turn, turn_started_at = l.turn_started_at, finished_at = l.finished_at
   where room_id = p_room and season = p_season;
  return l;
end $$;

create or replace function public.fantasy_start_draft(p_room uuid, p_season integer, p_pick_seconds integer)
returns public.fantasy_leagues language plpgsql security definer set search_path = public as $$
declare
  me text := auth.uid()::text;
  yr integer := extract(year from (now() at time zone 'America/New_York'))::integer;
  ord text[];
  l fantasy_leagues;
begin
  if me is null then raise exception 'not signed in'; end if;
  if not public.is_account() then raise exception 'link an email first'; end if;
  if not public.is_room_member(p_room) then raise exception 'not in this room'; end if;
  if (select owner_id from rooms where id = p_room) is distinct from me then raise exception 'only the commissioner'; end if;
  if p_season is null or p_season < yr or p_season > yr + 1 then raise exception 'wrong season'; end if;
  if p_pick_seconds is null or p_pick_seconds < 30 or p_pick_seconds > 86400 then raise exception 'bad clock'; end if;
  perform public._fantasy_lock(p_room, p_season);
  if exists (select 1 from fantasy_leagues where room_id = p_room and season = p_season) then
    raise exception 'draft already started';
  end if;
  select array_agg(user_id order by random()) into ord from room_members where room_id = p_room;
  insert into fantasy_leagues (room_id, season, draft_order, pick_seconds)
  values (p_room, p_season, ord, p_pick_seconds);
  l := public._fantasy_advance(p_room, p_season);
  return l;
end $$;

create or replace function public.fantasy_tick(p_room uuid, p_season integer)
returns public.fantasy_leagues language plpgsql security definer set search_path = public as $$
declare l fantasy_leagues;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  if not public.is_room_member(p_room) then raise exception 'not in this room'; end if;
  perform public._fantasy_lock(p_room, p_season);
  l := public._fantasy_advance(p_room, p_season);
  return l;
end $$;

create or replace function public.fantasy_skip_turn(p_room uuid, p_season integer)
returns public.fantasy_leagues language plpgsql security definer set search_path = public as $$
declare me text := auth.uid()::text; l fantasy_leagues;
begin
  if me is null then raise exception 'not signed in'; end if;
  if not public.is_account() then raise exception 'link an email first'; end if;
  if not public.is_room_member(p_room) then raise exception 'not in this room'; end if;
  if (select owner_id from rooms where id = p_room) is distinct from me then raise exception 'only the commissioner'; end if;
  perform public._fantasy_lock(p_room, p_season);
  l := public._fantasy_advance(p_room, p_season);
  if l.room_id is null or l.status <> 'drafting' then raise exception 'no draft on the clock'; end if;
  update fantasy_leagues set turn = turn + 1, turn_started_at = now() where room_id = p_room and season = p_season;
  l := public._fantasy_advance(p_room, p_season);
  return l;
end $$;

-- Your own queue for the room's draft: up to 25 names, in order. Only names
-- of a sane length are kept; whether one is still free is decided at the
-- moment it would be drafted.
create or replace function public.fantasy_set_queue(p_room uuid, p_season integer, p_fighters text[], p_nick text)
returns text[] language plpgsql security definer set search_path = public as $$
declare me text := auth.uid()::text; clean text[];
begin
  if me is null then raise exception 'not signed in'; end if;
  if not public.is_account() then raise exception 'link an email first'; end if;
  if not public.is_room_member(p_room) then raise exception 'not in this room'; end if;
  select coalesce(array_agg(btrim(x) order by i), '{}') into clean
    from unnest(coalesce(p_fighters, '{}')) with ordinality as u(x, i)
   where char_length(public.fantasy_key(x)) >= 2 and char_length(btrim(x)) <= 60;
  if cardinality(clean) > 25 then raise exception 'queue too long'; end if;
  insert into fantasy_queue (room_id, season, user_id, nickname, fighters, updated_at)
  values (p_room, p_season, me, nullif(left(btrim(coalesce(p_nick, '')), 60), ''), clean, now())
  on conflict (room_id, season, user_id) do update
    set fighters = excluded.fighters, nickname = excluded.nickname, updated_at = now();
  return clean;
end $$;

create or replace function public.fantasy_draft(p_room uuid, p_season integer, p_fighter text, p_nick text)
returns public.fantasy_picks language plpgsql security definer set search_path = public as $$
declare
  me text := auth.uid()::text;
  yr integer := extract(year from (now() at time zone 'America/New_York'))::integer;
  k text := public.fantasy_key(p_fighter);
  l fantasy_leagues;
  pno integer := null;
  r fantasy_picks;
begin
  if me is null then raise exception 'not signed in'; end if;
  if not public.is_account() then raise exception 'link an email first'; end if;
  if not public.is_room_member(p_room) then raise exception 'not in this room'; end if;
  if p_season is null or p_season < yr or p_season > yr + 1 then raise exception 'wrong season'; end if;
  if char_length(k) < 2 or char_length(btrim(coalesce(p_fighter, ''))) > 60 then raise exception 'no such fighter'; end if;
  perform public._fantasy_lock(p_room, p_season);
  l := public._fantasy_advance(p_room, p_season);
  if l.room_id is null then raise exception 'draft not started'; end if;
  if l.status = 'drafting' then
    if l.draft_order[public.fantasy_snake_seat(l.turn, cardinality(l.draft_order)) + 1] is distinct from me then
      raise exception 'not your turn';
    end if;
    pno := l.turn + 1;
  end if;
  if (select count(*) from fantasy_picks where room_id = p_room and season = p_season and user_id = me) >= 5 then
    raise exception 'roster full';
  end if;
  if exists (select 1 from fantasy_picks where room_id = p_room and season = p_season and fighter_key = k) then
    raise exception 'already drafted';
  end if;
  insert into fantasy_picks (room_id, season, fighter_key, fighter, user_id, nickname, pick_no)
  values (p_room, p_season, k, btrim(p_fighter), me, nullif(left(btrim(coalesce(p_nick, '')), 60), ''), pno)
  returning * into r;
  if pno is not null then
    update fantasy_leagues set turn = turn + 1, turn_started_at = now() where room_id = p_room and season = p_season;
    perform public._fantasy_advance(p_room, p_season);
  end if;
  return r;
end $$;

create or replace function public.fantasy_release(p_room uuid, p_season integer, p_fighter text)
returns boolean language plpgsql security definer set search_path = public as $$
declare me text := auth.uid()::text; n integer;
begin
  if me is null then raise exception 'not signed in'; end if;
  if not public.is_account() then raise exception 'link an email first'; end if;
  perform public._fantasy_lock(p_room, p_season);
  if exists (select 1 from fantasy_leagues where room_id = p_room and season = p_season and status = 'drafting') then
    raise exception 'draft in progress';
  end if;
  if not exists (select 1 from fantasy_picks
                  where room_id = p_room and season = p_season and fighter_key = public.fantasy_key(p_fighter)
                    and user_id = me and public.is_room_member(p_room)) then
    raise exception 'not your fighter';
  end if;
  delete from fantasy_picks
   where room_id = p_room and season = p_season and fighter_key = public.fantasy_key(p_fighter)
     and user_id = me and created_at >= now() - interval '24 hours';
  get diagnostics n = row_count;
  if n = 0 then raise exception 'drafted over 24 hours ago'; end if;
  return true;
end $$;

revoke all on function public.fantasy_snake_seat(integer, integer), public._fantasy_lock(uuid, integer),
  public._fantasy_advance(uuid, integer), public.fantasy_start_draft(uuid, integer, integer),
  public.fantasy_tick(uuid, integer), public.fantasy_skip_turn(uuid, integer),
  public.fantasy_set_queue(uuid, integer, text[], text),
  public.fantasy_draft(uuid, integer, text, text), public.fantasy_release(uuid, integer, text) from public, anon;
revoke all on function public._fantasy_lock(uuid, integer), public._fantasy_advance(uuid, integer) from authenticated;
grant execute on function public.fantasy_snake_seat(integer, integer), public.fantasy_start_draft(uuid, integer, integer),
  public.fantasy_tick(uuid, integer), public.fantasy_skip_turn(uuid, integer),
  public.fantasy_set_queue(uuid, integer, text[], text),
  public.fantasy_draft(uuid, integer, text, text), public.fantasy_release(uuid, integer, text) to authenticated;

do $$
begin
  if to_regprocedure('public.refuse_deleted_account()') is not null then
    drop trigger if exists refuse_deleted_account on public.fantasy_queue;
    create trigger refuse_deleted_account before insert or update on public.fantasy_queue
      for each row execute function public.refuse_deleted_account();
  end if;
end $$;

create or replace function public.fantasy_live_forget_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  delete from public.fantasy_queue where user_id = old.id::text;
  update public.fantasy_leagues set draft_order = array_replace(draft_order, old.id::text, '')
   where old.id::text = any(draft_order);
  return old;
end $$;
revoke all on function public.fantasy_live_forget_user() from public, anon, authenticated;

do $$
begin
  if to_regclass('auth.users') is not null then
    drop trigger if exists fantasy_live_forget_user on auth.users;
    create trigger fantasy_live_forget_user after delete on auth.users
      for each row execute function public.fantasy_live_forget_user();
  end if;
end $$;

-- Rollback (0025's fantasy_draft / fantasy_release come back by re-running 0025):
--   drop trigger if exists fantasy_live_forget_user on auth.users;
--   drop function if exists public.fantasy_live_forget_user();
--   drop function if exists public.fantasy_set_queue(uuid, integer, text[], text);
--   drop function if exists public.fantasy_skip_turn(uuid, integer);
--   drop function if exists public.fantasy_tick(uuid, integer);
--   drop function if exists public.fantasy_start_draft(uuid, integer, integer);
--   drop function if exists public._fantasy_advance(uuid, integer);
--   drop function if exists public._fantasy_lock(uuid, integer);
--   drop function if exists public.fantasy_snake_seat(integer, integer);
--   drop table if exists public.fantasy_queue;
--   drop table if exists public.fantasy_leagues;
--   alter table public.fantasy_picks drop column if exists pick_no;
