-- ===========================================================================
-- Fantasy league: each room drafts fighters for a season
-- ===========================================================================
--
-- Every member of a room drafts up to 5 UFC fighters for a season (a calendar
-- year). A fighter can be on only one roster per room per season. The app
-- scores each roster from the results it already has (scoring.js's
-- fantasyStandings: a win is 3 points, a KO/TKO or submission win 2 more), and
-- only for cards dated after the day the fighter was drafted, so nobody can
-- draft a result that is already in.
--
-- The database stores the draft and nothing else: who drafted whom, and when.
-- drafted_on is the draft's Eastern date, written here (never by the client),
-- because it decides which results count.
--
-- Writes only through fantasy_draft() / fantasy_release(), which enforce:
--   - an email-linked account (is_account()) that is a member of the room;
--   - a season of this year or next (Eastern);
--   - at most FANTASY_ROSTER (5) fighters per member per room per season;
--   - one roster per fighter per room per season (the primary key);
--   - a release only of your own fighter, within 24 hours of drafting them
--     (an undo for a mis-tap, not a way to drop a fighter after a loss).
-- Members read their rooms' drafts (is_room_member); nobody else can.
--
-- Deleting a room deletes its drafts (cascade). Deleting an account: the
-- table is in 0014's delete_my_account list and refuse_deleted_account list
-- (0014 is re-runnable), and the trigger below covers an install that applies
-- this without re-running 0014.
--
-- Additive and safe in any deploy order: until this is applied the app's
-- 🏟️ Fantasy sheet says the league isn't switched on yet and offers no draft.
--
-- Paste into the Supabase SQL editor to apply, then run the check query in
-- CLAUDE.md ("0025 room fantasy"). Rollback at the bottom.
-- ===========================================================================

create table if not exists public.fantasy_picks (
  room_id     uuid not null references public.rooms(id) on delete cascade,
  season      integer not null check (season between 2026 and 2100),
  fighter_key text not null,
  fighter     text not null check (char_length(btrim(fighter)) between 2 and 60),
  user_id     text not null,
  nickname    text check (nickname is null or char_length(nickname) <= 60),
  drafted_on  date not null default ((now() at time zone 'America/New_York')::date),
  created_at  timestamptz not null default now(),
  primary key (room_id, season, fighter_key)
);
create index if not exists fantasy_picks_user_idx on public.fantasy_picks (user_id);

alter table public.fantasy_picks enable row level security;

drop policy if exists fantasy_picks_select on public.fantasy_picks;
create policy fantasy_picks_select on public.fantasy_picks
  for select to authenticated using (public.is_room_member(room_id));

revoke all on public.fantasy_picks from anon, authenticated;
grant select on public.fantasy_picks to authenticated;
grant select, insert, update, delete on public.fantasy_picks to service_role;

-- The fighter's key: case, Latin accents (upper and lower case, in case the
-- database's lower() only folds ASCII), spacing and punctuation folded
-- (lower case, letters and digits only), so "José Aldo" and "jose  aldo"
-- can't both be drafted. The app folds names the same way before it shows
-- who is taken (fantasyKey in scoring.js); check:fantasy holds the two equal.
create or replace function public.fantasy_key(p text)
returns text language sql immutable set search_path = public as $$
  select regexp_replace(
    translate(lower(btrim(coalesce(p, ''))),
              'ÀÁÂÃÄÅÇÈÉÊËÌÍÎÏÑÒÓÔÕÖÙÚÛÜÝàáâãäåçèéêëìíîïñòóôõöùúûüýÿĀāĂăĄąĆćĈĉĊċČčĎďĒēĔĕĖėĘęĚěĜĝĞğĠġĢģĤĥĨĩĪīĬĭĮįİĴĵĶķĹĺĻļĽľŃńŅņŇňŌōŎŏŐőŔŕŖŗŘřŚśŜŝŞşŠšŢţŤťŨũŪūŬŭŮůŰűŲųŴŵŶŷŸŹźŻżŽžƠơƯưǍǎǏǐǑǒǓǔǕǖǗǘǙǚǛǜǞǟǠǡǦǧǨǩǪǫǬǭǰǴǵǸǹǺǻȀȁȂȃȄȅȆȇȈȉȊȋȌȍȎȏȐȑȒȓȔȕȖȗȘșȚțȞȟȦȧȨȩȪȫȬȭȮȯȰȱȲȳıłŁøØ',
              'aaaaaaceeeeiiiinooooouuuuyaaaaaaceeeeiiiinooooouuuuyyaaaaaaccccccccddeeeeeeeeeegggggggghhiiiiiiiiijjkkllllllnnnnnnoooooorrrrrrssssssssttttuuuuuuuuuuuuwwyyyzzzzzzoouuaaiioouuuuuuuuuuaaaaggkkoooojggnnaaaaaaeeeeiiiioooorrrruuuusstthhaaeeooooooooyyilloo'),
    '[^a-z0-9]+', '', 'g')
$$;

create or replace function public.fantasy_draft(p_room uuid, p_season integer, p_fighter text, p_nick text)
returns public.fantasy_picks language plpgsql security definer set search_path = public as $$
declare
  me text := auth.uid()::text;
  yr integer := extract(year from (now() at time zone 'America/New_York'))::integer;
  k text := public.fantasy_key(p_fighter);
  r fantasy_picks;
begin
  if me is null then raise exception 'not signed in'; end if;
  if not public.is_account() then raise exception 'link an email first'; end if;
  if not public.is_room_member(p_room) then raise exception 'not in this room'; end if;
  if p_season is null or p_season < yr or p_season > yr + 1 then raise exception 'wrong season'; end if;
  if char_length(k) < 2 or char_length(btrim(coalesce(p_fighter, ''))) > 60 then raise exception 'no such fighter'; end if;
  -- One draft at a time per room and season, so two members racing for the
  -- last roster spot (or the same fighter) can't both get past the counts.
  perform pg_advisory_xact_lock(hashtext('fantasy:' || p_room::text || ':' || p_season::text));
  if (select count(*) from fantasy_picks where room_id = p_room and season = p_season and user_id = me) >= 5 then
    raise exception 'roster full';
  end if;
  if exists (select 1 from fantasy_picks where room_id = p_room and season = p_season and fighter_key = k) then
    raise exception 'already drafted';
  end if;
  insert into fantasy_picks (room_id, season, fighter_key, fighter, user_id, nickname)
  values (p_room, p_season, k, btrim(p_fighter), me, nullif(left(btrim(coalesce(p_nick, '')), 60), ''))
  returning * into r;
  return r;
end $$;

create or replace function public.fantasy_release(p_room uuid, p_season integer, p_fighter text)
returns boolean language plpgsql security definer set search_path = public as $$
declare me text := auth.uid()::text; n integer;
begin
  if me is null then raise exception 'not signed in'; end if;
  if not public.is_account() then raise exception 'link an email first'; end if;
  if not exists (select 1 from fantasy_picks
                  where room_id = p_room and season = p_season and fighter_key = public.fantasy_key(p_fighter)
                    and user_id = me and public.is_room_member(p_room)) then
    raise exception 'not your fighter';
  end if;
  -- The 24-hour undo window is part of the delete itself, so it can't be
  -- raced. (Not a trigger: deleting a room or an account removes drafts of
  -- any age, and must.)
  delete from fantasy_picks
   where room_id = p_room and season = p_season and fighter_key = public.fantasy_key(p_fighter)
     and user_id = me and created_at >= now() - interval '24 hours';
  get diagnostics n = row_count;
  if n = 0 then raise exception 'drafted over 24 hours ago'; end if;
  return true;
end $$;

revoke all on function public.fantasy_draft(uuid, integer, text, text), public.fantasy_release(uuid, integer, text),
  public.fantasy_key(text) from public, anon;
grant execute on function public.fantasy_draft(uuid, integer, text, text), public.fantasy_release(uuid, integer, text)
  to authenticated;
grant execute on function public.fantasy_key(text) to authenticated;

-- A deleted account stays deleted (0014's guard), and its drafts go with the
-- login on an install that hasn't re-run 0014.
do $$
begin
  if to_regprocedure('public.refuse_deleted_account()') is not null then
    drop trigger if exists refuse_deleted_account on public.fantasy_picks;
    create trigger refuse_deleted_account before insert or update on public.fantasy_picks
      for each row execute function public.refuse_deleted_account();
  end if;
end $$;

create or replace function public.fantasy_picks_forget_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  delete from public.fantasy_picks where user_id = old.id::text;
  return old;
end $$;
revoke all on function public.fantasy_picks_forget_user() from public, anon, authenticated;

do $$
begin
  if to_regclass('auth.users') is not null then
    drop trigger if exists fantasy_picks_forget_user on auth.users;
    create trigger fantasy_picks_forget_user after delete on auth.users
      for each row execute function public.fantasy_picks_forget_user();
  end if;
end $$;

-- Rollback:
--   drop trigger if exists fantasy_picks_forget_user on auth.users;
--   drop function if exists public.fantasy_picks_forget_user();
--   drop function if exists public.fantasy_release(uuid, integer, text);
--   drop function if exists public.fantasy_draft(uuid, integer, text, text);
--   drop table if exists public.fantasy_picks;
--   drop function if exists public.fantasy_key(text);
