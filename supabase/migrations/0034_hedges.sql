-- ===========================================================================
-- Between-round hedges: switch corners once a bout is under way
-- ===========================================================================
--
-- On fight night, once round 1 of the bout on screen has started, a player
-- may hedge once: back the other corner before the next round starts. The app
-- scores it from the result (+2 when the corner hedged to wins, -1 when the
-- other one does, nothing for a draw or no contest) and races the room. It
-- never touches picks or the main standings (scoring.js).
--
-- hedges: one row per player, card and bout. Writes only through
-- hedge_bout(), which enforces:
--   - an email-linked account (is_account());
--   - fight night only: the card's date is the Eastern date today or
--     yesterday (a card runs past midnight Eastern);
--   - a round of 2 to 5 (a hedge is made between rounds, never before the
--     bout starts) and a side that is one of the bout's two fighters (null
--     takes the hedge back);
--   - the round hasn't started: a bell (0029's round_bells) rung for this
--     round or a later one, in any room the player is in, locks it, and a
--     hedge already made is locked once its own round's bell has rung;
--   - at most 40 hedges per player per card.
-- A room's members read each other's hedges through room_hedges(room, date),
-- members only, like 0029's room_finish_calls.
--
-- Deleting an account: the triggers below remove its hedges and refuse new
-- rows for a deleted account, as 0029 does.
--
-- Additive and safe in any deploy order: until this is applied the app keeps
-- hedges on the device only and says the room race isn't on yet.
--
-- Paste into the Supabase SQL editor to apply, then run the check query in
-- CLAUDE.md ("0034 hedges"). Rollback at the bottom.
-- ===========================================================================

create table if not exists public.hedges (
  user_id    text not null,
  event_date text not null check (event_date ~ '^\d{4}-\d{2}-\d{2}$'),
  f1         text not null check (char_length(btrim(f1)) between 2 and 60),
  f2         text not null check (char_length(btrim(f2)) between 2 and 60),
  round      smallint not null check (round between 2 and 5),
  side       text not null check (char_length(btrim(side)) between 2 and 60),
  nickname   text check (nickname is null or char_length(nickname) <= 60),
  updated_at timestamptz not null default now(),
  primary key (user_id, event_date, f1, f2)
);
create index if not exists hedges_date_idx on public.hedges (event_date);

alter table public.hedges enable row level security;

drop policy if exists hedges_select_own on public.hedges;
create policy hedges_select_own on public.hedges
  for select to authenticated using (user_id = auth.uid()::text);

revoke all on public.hedges from anon, authenticated;
grant select on public.hedges to authenticated;
grant select, insert, update, delete on public.hedges to service_role;

create or replace function public.hedge_bout(p_date text, p_f1 text, p_f2 text, p_round integer,
                                             p_side text, p_nick text)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  me text := auth.uid()::text;
  today date := (now() at time zone 'America/New_York')::date;
  a text := btrim(coalesce(p_f1, ''));
  b text := btrim(coalesce(p_f2, ''));
  s text := btrim(coalesce(p_side, ''));
  t text;
  was smallint;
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
  -- Stored alphabetically (case-insensitive), as 0029 does.
  if lower(a) collate "C" > lower(b) collate "C" then t := a; a := b; b := t; end if;
  if p_round is null or p_round < 2 or p_round > 5 then raise exception 'no such round'; end if;
  perform pg_advisory_xact_lock(hashtext('hedges:' || me || ':' || p_date));
  select round into was from hedges where user_id = me and event_date = p_date and f1 = a and f2 = b;
  -- A bell for this round (or a later one), or for the round an earlier
  -- hedge was made before, in any of the player's rooms, locks the bout.
  if exists (select 1 from round_bells g join room_members m on m.room_id = g.room_id and m.user_id = me
              where g.event_date = p_date and g.f1 = a and g.f2 = b
                and (g.round >= p_round or (was is not null and g.round >= was))) then
    raise exception 'round started';
  end if;
  if was is not null and was < p_round then raise exception 'round started'; end if;
  if p_side is null then
    delete from hedges where user_id = me and event_date = p_date and f1 = a and f2 = b;
    return true;
  end if;
  if lower(s) = lower(a) then s := a;
  elsif lower(s) = lower(b) then s := b;
  else raise exception 'not in this bout';
  end if;
  if was is null and (select count(*) from hedges where user_id = me and event_date = p_date) >= 40 then
    raise exception 'too many hedges';
  end if;
  insert into hedges (user_id, event_date, f1, f2, round, side, nickname, updated_at)
  values (me, p_date, a, b, p_round, s, nullif(left(btrim(coalesce(p_nick, '')), 60), ''), now())
  on conflict (user_id, event_date, f1, f2)
  do update set round = excluded.round, side = excluded.side, nickname = excluded.nickname, updated_at = now();
  return true;
end $$;

-- A room's hedges for one card date: members only.
create or replace function public.room_hedges(p_room uuid, p_date text)
returns table (user_id text, nickname text, f1 text, f2 text, round smallint, side text)
language sql stable security definer set search_path = public as $$
  select h.user_id, h.nickname, h.f1, h.f2, h.round, h.side
    from hedges h
    join room_members m on m.room_id = p_room and m.user_id = h.user_id
   where h.event_date = p_date
     and public.is_room_member(p_room)
$$;

revoke all on function public.hedge_bout(text, text, text, integer, text, text),
  public.room_hedges(uuid, text) from public, anon;
grant execute on function public.hedge_bout(text, text, text, integer, text, text),
  public.room_hedges(uuid, text) to authenticated;

do $$
begin
  if to_regprocedure('public.refuse_deleted_account()') is not null then
    drop trigger if exists refuse_deleted_account on public.hedges;
    create trigger refuse_deleted_account before insert or update on public.hedges
      for each row execute function public.refuse_deleted_account();
  end if;
end $$;

create or replace function public.hedges_forget_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  delete from public.hedges where user_id = old.id::text;
  return old;
end $$;
revoke all on function public.hedges_forget_user() from public, anon, authenticated;

do $$
begin
  if to_regclass('auth.users') is not null then
    drop trigger if exists hedges_forget_user on auth.users;
    create trigger hedges_forget_user after delete on auth.users
      for each row execute function public.hedges_forget_user();
  end if;
end $$;

-- Rollback:
-- drop trigger if exists hedges_forget_user on auth.users;
-- drop function if exists public.hedges_forget_user();
-- drop function if exists public.room_hedges(uuid, text);
-- drop function if exists public.hedge_bout(text, text, text, integer, text, text);
-- drop table if exists public.hedges;
