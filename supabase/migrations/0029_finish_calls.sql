-- ===========================================================================
-- Finish calls: call each round before it starts, race your room for the night
-- ===========================================================================
--
-- On fight night, before each round of a bout, a player calls it in the live
-- view: "finish this round" or "goes the distance". The app scores the calls
-- from the result (3 for a finish called for the round it came in, 1 for
-- "goes the distance" on a bout that went to the cards) and races the room.
--
-- finish_calls: one row per player, card, bout and round. Writes only through
-- call_finish(), which enforces:
--   - an email-linked account (is_account());
--   - fight night only: the card's date is the Eastern date today or
--     yesterday (a card runs past midnight Eastern);
--   - a round of 1 to 5 and a call of 'finish' or 'distance' (null clears);
--   - the round hasn't started: a bell rung for this round or a later one,
--     in any room the player is in, locks it;
--   - at most 150 calls per player per card.
-- round_bells: a room owner's "round N started" for a bout, for when ESPN's
-- live round isn't there to lock calls. Writes only through ring_round(),
-- room owners only, fight night only. A bell can't be taken back.
-- A room's members read each other's calls and the room's bells through
-- room_finish_calls(room, date), members only, like 0026's room_round_scores.
-- Bells come back as rows with a null user_id and call 'bell'.
--
-- Deleting an account: the triggers below remove its calls and refuse new
-- rows for a deleted account, as 0026 does. Bells go with their room.
--
-- Additive and safe in any deploy order: until this is applied the app keeps
-- calls on the device only and says the room race isn't on yet.
--
-- Paste into the Supabase SQL editor to apply, then run the check query in
-- CLAUDE.md ("0029 finish calls"). Rollback at the bottom.
-- ===========================================================================

create table if not exists public.finish_calls (
  user_id    text not null,
  event_date text not null check (event_date ~ '^\d{4}-\d{2}-\d{2}$'),
  f1         text not null check (char_length(btrim(f1)) between 2 and 60),
  f2         text not null check (char_length(btrim(f2)) between 2 and 60),
  round      smallint not null check (round between 1 and 5),
  call       text not null check (call in ('finish', 'distance')),
  nickname   text check (nickname is null or char_length(nickname) <= 60),
  updated_at timestamptz not null default now(),
  primary key (user_id, event_date, f1, f2, round)
);
create index if not exists finish_calls_date_idx on public.finish_calls (event_date);

create table if not exists public.round_bells (
  room_id    uuid not null references public.rooms(id) on delete cascade,
  event_date text not null check (event_date ~ '^\d{4}-\d{2}-\d{2}$'),
  f1         text not null check (char_length(btrim(f1)) between 2 and 60),
  f2         text not null check (char_length(btrim(f2)) between 2 and 60),
  round      smallint not null check (round between 1 and 5),
  rung_by    text not null,
  rung_at    timestamptz not null default now(),
  primary key (room_id, event_date, f1, f2, round)
);

alter table public.finish_calls enable row level security;
alter table public.round_bells enable row level security;

drop policy if exists finish_calls_select_own on public.finish_calls;
create policy finish_calls_select_own on public.finish_calls
  for select to authenticated using (user_id = auth.uid()::text);

revoke all on public.finish_calls, public.round_bells from anon, authenticated;
grant select on public.finish_calls to authenticated;
grant select, insert, update, delete on public.finish_calls, public.round_bells to service_role;

create or replace function public.call_finish(p_date text, p_f1 text, p_f2 text, p_round integer,
                                              p_call text, p_nick text)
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
  -- Stored alphabetically (case-insensitive), as 0026 does, so a flip in the
  -- scrape's order updates the same rows.
  if lower(a) collate "C" > lower(b) collate "C" then t := a; a := b; b := t; end if;
  if p_round is null or p_round < 1 or p_round > 5 then raise exception 'no such round'; end if;
  if exists (select 1 from round_bells g join room_members m on m.room_id = g.room_id and m.user_id = me
              where g.event_date = p_date and g.f1 = a and g.f2 = b and g.round >= p_round) then
    raise exception 'round started';
  end if;
  if p_call is null then
    delete from finish_calls where user_id = me and event_date = p_date and f1 = a and f2 = b and round = p_round;
    return true;
  end if;
  if p_call not in ('finish', 'distance') then raise exception 'not a call'; end if;
  perform pg_advisory_xact_lock(hashtext('calls:' || me || ':' || p_date));
  if not exists (select 1 from finish_calls where user_id = me and event_date = p_date and f1 = a and f2 = b and round = p_round)
     and (select count(*) from finish_calls where user_id = me and event_date = p_date) >= 150 then
    raise exception 'too many calls';
  end if;
  insert into finish_calls (user_id, event_date, f1, f2, round, call, nickname, updated_at)
  values (me, p_date, a, b, p_round, p_call, nullif(left(btrim(coalesce(p_nick, '')), 60), ''), now())
  on conflict (user_id, event_date, f1, f2, round)
  do update set call = excluded.call, nickname = excluded.nickname, updated_at = now();
  return true;
end $$;

create or replace function public.ring_round(p_room uuid, p_date text, p_f1 text, p_f2 text, p_round integer)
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
  if not exists (select 1 from rooms where id = p_room and owner_id = me) then raise exception 'room owners only'; end if;
  if p_date is null or p_date !~ '^\d{4}-\d{2}-\d{2}$'
     or p_date not in (today::text, (today - 1)::text) then
    raise exception 'not fight night';
  end if;
  if char_length(a) < 2 or char_length(a) > 60 or char_length(b) < 2 or char_length(b) > 60 or lower(a) = lower(b) then
    raise exception 'no such bout';
  end if;
  if lower(a) collate "C" > lower(b) collate "C" then t := a; a := b; b := t; end if;
  if p_round is null or p_round < 1 or p_round > 5 then raise exception 'no such round'; end if;
  if (select count(*) from round_bells where room_id = p_room and event_date = p_date) >= 150 then
    raise exception 'too many bells';
  end if;
  insert into round_bells (room_id, event_date, f1, f2, round, rung_by)
  values (p_room, p_date, a, b, p_round, me)
  on conflict do nothing;
  return true;
end $$;

-- A room's calls and bells for one card date: members only.
create or replace function public.room_finish_calls(p_room uuid, p_date text)
returns table (user_id text, nickname text, f1 text, f2 text, round smallint, call text)
language sql stable security definer set search_path = public as $$
  select c.user_id, c.nickname, c.f1, c.f2, c.round, c.call
    from finish_calls c
    join room_members m on m.room_id = p_room and m.user_id = c.user_id
   where c.event_date = p_date
     and public.is_room_member(p_room)
  union all
  select null::text, null::text, g.f1, g.f2, g.round, 'bell'::text
    from round_bells g
   where g.room_id = p_room and g.event_date = p_date
     and public.is_room_member(p_room)
$$;

revoke all on function public.call_finish(text, text, text, integer, text, text),
  public.ring_round(uuid, text, text, text, integer),
  public.room_finish_calls(uuid, text) from public, anon;
grant execute on function public.call_finish(text, text, text, integer, text, text),
  public.ring_round(uuid, text, text, text, integer),
  public.room_finish_calls(uuid, text) to authenticated;

do $$
begin
  if to_regprocedure('public.refuse_deleted_account()') is not null then
    drop trigger if exists refuse_deleted_account on public.finish_calls;
    create trigger refuse_deleted_account before insert or update on public.finish_calls
      for each row execute function public.refuse_deleted_account();
  end if;
end $$;

create or replace function public.finish_calls_forget_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  delete from public.finish_calls where user_id = old.id::text;
  return old;
end $$;
revoke all on function public.finish_calls_forget_user() from public, anon, authenticated;

do $$
begin
  if to_regclass('auth.users') is not null then
    drop trigger if exists finish_calls_forget_user on auth.users;
    create trigger finish_calls_forget_user after delete on auth.users
      for each row execute function public.finish_calls_forget_user();
  end if;
end $$;

-- Rollback:
-- drop trigger if exists finish_calls_forget_user on auth.users;
-- drop function if exists public.finish_calls_forget_user();
-- drop function if exists public.room_finish_calls(uuid, text);
-- drop function if exists public.ring_round(uuid, text, text, text, integer);
-- drop function if exists public.call_finish(text, text, text, integer, text, text);
-- drop table if exists public.round_bells;
-- drop table if exists public.finish_calls;
