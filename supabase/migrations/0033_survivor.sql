-- ===========================================================================
-- Survivor pool: one winner a card, never the same fighter twice, last one in
-- ===========================================================================
--
-- A room's season-long game. The room owner starts a season on a card. Each
-- member who picks a fighter on that first card is in. On every card after
-- that, each player still in picks one fighter to win, and never a fighter
-- they've picked before this season. A loss, or a card with no pick, puts
-- them out; a draw, a no contest or a cancelled bout doesn't. The last one
-- standing is the room's survivor champion. The app works all of that out
-- from the results it already has; nothing here scores it.
--
-- survivor_seasons: one row per room, its season's first card date. Writes
-- only through survivor_start(): the room owner, a card date no earlier
-- than yesterday (Eastern). Starting again replaces the season and clears
-- its picks.
-- survivor_picks: one row per room, season, player and card. Writes only
-- through survivor_pick(), which enforces:
--   - an email-linked account (is_account()) and room membership;
--   - a season, and a card on or after its first card;
--   - before the card's first bell (card_first_bell(), 0010); null clears;
--   - a fighter the player hasn't picked on another card this season;
--   - at most 60 picks per player per season.
-- A room's members read the season and its picks through
-- room_survivor(room), members only. Another player's pick for a card
-- whose first bell hasn't rung comes back as null, so nobody can copy it.
--
-- Deleting an account: the triggers below remove its picks and refuse new
-- rows for a deleted account, as 0029 does. Everything goes with its room.
--
-- Additive and safe in any deploy order: until this is applied the app says
-- the survivor pool isn't on yet.
--
-- Paste into the Supabase SQL editor to apply, then run the check query in
-- CLAUDE.md ("0033 survivor"). Rollback at the bottom.
-- ===========================================================================

create table if not exists public.survivor_seasons (
  room_id    uuid primary key references public.rooms(id) on delete cascade,
  start_date text not null check (start_date ~ '^\d{4}-\d{2}-\d{2}$'),
  started_by text not null,
  started_at timestamptz not null default now()
);

create table if not exists public.survivor_picks (
  room_id    uuid not null references public.rooms(id) on delete cascade,
  start_date text not null check (start_date ~ '^\d{4}-\d{2}-\d{2}$'),
  user_id    text not null,
  event_date text not null check (event_date ~ '^\d{4}-\d{2}-\d{2}$'),
  fighter    text not null check (char_length(btrim(fighter)) between 2 and 60),
  nickname   text check (nickname is null or char_length(nickname) <= 60),
  updated_at timestamptz not null default now(),
  primary key (room_id, start_date, user_id, event_date)
);
create unique index if not exists survivor_picks_once
  on public.survivor_picks (room_id, start_date, user_id, lower(fighter));

alter table public.survivor_seasons enable row level security;
alter table public.survivor_picks enable row level security;
revoke all on public.survivor_seasons, public.survivor_picks from anon, authenticated;
grant select, insert, update, delete on public.survivor_seasons, public.survivor_picks to service_role;

create or replace function public.survivor_start(p_room uuid, p_date text)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  me text := auth.uid()::text;
  today date := (now() at time zone 'America/New_York')::date;
begin
  if me is null then raise exception 'not signed in'; end if;
  if not public.is_account() then raise exception 'link an email first'; end if;
  if not exists (select 1 from rooms where id = p_room and owner_id = me) then raise exception 'room owners only'; end if;
  if p_date is null or p_date !~ '^\d{4}-\d{2}-\d{2}$' or p_date < (today - 1)::text then
    raise exception 'pick an upcoming card';
  end if;
  delete from survivor_picks where room_id = p_room;
  insert into survivor_seasons (room_id, start_date, started_by)
  values (p_room, p_date, me)
  on conflict (room_id) do update set start_date = excluded.start_date, started_by = excluded.started_by, started_at = now();
  return true;
end $$;

create or replace function public.survivor_pick(p_room uuid, p_date text, p_fighter text, p_nick text)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  me text := auth.uid()::text;
  s text;
  f text := btrim(coalesce(p_fighter, ''));
begin
  if me is null then raise exception 'not signed in'; end if;
  if not public.is_account() then raise exception 'link an email first'; end if;
  if not exists (select 1 from room_members where room_id = p_room and user_id = me) then raise exception 'members only'; end if;
  select start_date into s from survivor_seasons where room_id = p_room;
  if s is null then raise exception 'no season'; end if;
  if p_date is null or p_date !~ '^\d{4}-\d{2}-\d{2}$' or p_date < s then raise exception 'not in this season'; end if;
  if now() >= public.card_first_bell(p_date) then raise exception 'card started'; end if;
  if f = '' then
    delete from survivor_picks where room_id = p_room and start_date = s and user_id = me and event_date = p_date;
    return true;
  end if;
  if char_length(f) < 2 or char_length(f) > 60 then raise exception 'no such fighter'; end if;
  -- Once send-reminders has written the card's bouts to pick_locks, the pick
  -- has to be one of them, so a made-up name can't ride a fallen-through push.
  if exists (select 1 from pick_locks where event_date = p_date)
     and not exists (select 1 from pick_locks where event_date = p_date and lower(f) in (a, b)) then
    raise exception 'not on this card';
  end if;
  perform pg_advisory_xact_lock(hashtext('survivor:' || p_room::text || ':' || me));
  if exists (select 1 from survivor_picks where room_id = p_room and start_date = s and user_id = me
              and lower(fighter) = lower(f) and event_date <> p_date) then
    raise exception 'already used';
  end if;
  if not exists (select 1 from survivor_picks where room_id = p_room and start_date = s and user_id = me and event_date = p_date)
     and (select count(*) from survivor_picks where room_id = p_room and start_date = s and user_id = me) >= 60 then
    raise exception 'too many picks';
  end if;
  insert into survivor_picks (room_id, start_date, user_id, event_date, fighter, nickname)
  values (p_room, s, me, p_date, f, nullif(left(btrim(coalesce(p_nick, '')), 60), ''))
  on conflict (room_id, start_date, user_id, event_date)
  do update set fighter = excluded.fighter, nickname = excluded.nickname, updated_at = now();
  return true;
end $$;

-- The room's season and picks: members only. Someone else's pick is hidden
-- until its card's first bell.
create or replace function public.room_survivor(p_room uuid)
returns table (kind text, user_id text, nickname text, event_date text, fighter text)
language sql stable security definer set search_path = public as $$
  select 'season'::text, s.started_by, null::text, s.start_date, null::text
    from survivor_seasons s
   where s.room_id = p_room and public.is_room_member(p_room)
  union all
  select 'pick'::text, p.user_id, p.nickname, p.event_date,
         case when p.user_id = auth.uid()::text or now() >= public.card_first_bell(p.event_date) then p.fighter end
    from survivor_picks p
    join survivor_seasons s on s.room_id = p.room_id and s.start_date = p.start_date
    join room_members m on m.room_id = p.room_id and m.user_id = p.user_id
   where p.room_id = p_room and public.is_room_member(p_room)
$$;

revoke all on function public.survivor_start(uuid, text),
  public.survivor_pick(uuid, text, text, text),
  public.room_survivor(uuid) from public, anon;
grant execute on function public.survivor_start(uuid, text),
  public.survivor_pick(uuid, text, text, text),
  public.room_survivor(uuid) to authenticated;

do $$
begin
  if to_regprocedure('public.refuse_deleted_account()') is not null then
    drop trigger if exists refuse_deleted_account on public.survivor_picks;
    create trigger refuse_deleted_account before insert or update on public.survivor_picks
      for each row execute function public.refuse_deleted_account();
  end if;
end $$;

create or replace function public.survivor_picks_forget_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  delete from public.survivor_picks where user_id = old.id::text;
  return old;
end $$;
revoke all on function public.survivor_picks_forget_user() from public, anon, authenticated;

do $$
begin
  if to_regclass('auth.users') is not null then
    drop trigger if exists survivor_picks_forget_user on auth.users;
    create trigger survivor_picks_forget_user after delete on auth.users
      for each row execute function public.survivor_picks_forget_user();
  end if;
end $$;

-- Rollback:
-- drop trigger if exists survivor_picks_forget_user on auth.users;
-- drop function if exists public.survivor_picks_forget_user();
-- drop function if exists public.room_survivor(uuid);
-- drop function if exists public.survivor_pick(uuid, text, text, text);
-- drop function if exists public.survivor_start(uuid, text);
-- drop table if exists public.survivor_picks;
-- drop table if exists public.survivor_seasons;
