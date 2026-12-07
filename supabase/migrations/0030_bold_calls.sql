-- ===========================================================================
-- Bold call receipts: lock one bold call before the card, the room rules on it
-- ===========================================================================
--
-- Before a card starts, each member of a room locks one bold call for the
-- night in their own words ("Pereira by head kick inside a round", "two
-- subs on the prelims"). Once the card is under way the room votes on each
-- call: hit or miss. A call with more hits than misses (and enough votes)
-- earns a 🎯 badge for the night; a miss goes in the watch-party ticker.
-- The app works the verdict out from the counts; nothing here scores it.
--
-- bold_calls: one row per room, card and player. Writes only through
-- make_bold_call(), which enforces:
--   - an email-linked account (is_account()) and room membership;
--   - before the card's first bell (card_first_bell(), the clock that locks
--     whole-card picks in 0010); a null or empty call takes it back;
--   - 3 to 140 characters.
-- bold_votes: one row per room, card, caller and voter. Writes only through
-- vote_bold_call(): members only, once the card has started and for three
-- days after, never on your own call; a null vote takes it back.
-- A room's members read its calls with the vote counts and their own vote
-- through room_bold_calls(room, date), members only.
--
-- Deleting an account: the triggers below remove its calls and votes and
-- refuse new rows for a deleted account, as 0029 does. Everything goes with
-- its room.
--
-- Additive and safe in any deploy order: until this is applied the app says
-- bold calls aren't on yet.
--
-- Paste into the Supabase SQL editor to apply, then run the check query in
-- CLAUDE.md ("0030 bold calls"). Rollback at the bottom.
-- ===========================================================================

create table if not exists public.bold_calls (
  room_id    uuid not null references public.rooms(id) on delete cascade,
  event_date text not null check (event_date ~ '^\d{4}-\d{2}-\d{2}$'),
  user_id    text not null,
  nickname   text check (nickname is null or char_length(nickname) <= 60),
  call       text not null check (char_length(btrim(call)) between 3 and 140),
  updated_at timestamptz not null default now(),
  primary key (room_id, event_date, user_id)
);

create table if not exists public.bold_votes (
  room_id    uuid not null,
  event_date text not null,
  caller     text not null,
  voter      text not null,
  hit        boolean not null,
  voted_at   timestamptz not null default now(),
  primary key (room_id, event_date, caller, voter),
  foreign key (room_id, event_date, caller) references public.bold_calls (room_id, event_date, user_id) on delete cascade
);

alter table public.bold_calls enable row level security;
alter table public.bold_votes enable row level security;
revoke all on public.bold_calls, public.bold_votes from anon, authenticated;
grant select, insert, update, delete on public.bold_calls, public.bold_votes to service_role;

create or replace function public.make_bold_call(p_room uuid, p_date text, p_call text, p_nick text)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  me text := auth.uid()::text;
  said text := regexp_replace(btrim(coalesce(p_call, '')), '\s+', ' ', 'g');
begin
  if me is null then raise exception 'not signed in'; end if;
  if not public.is_account() then raise exception 'link an email first'; end if;
  if not public.is_room_member(p_room) then raise exception 'members only'; end if;
  if p_date is null or p_date !~ '^\d{4}-\d{2}-\d{2}$' then raise exception 'no such card'; end if;
  if now() >= public.card_first_bell(p_date) then raise exception 'card started'; end if;
  if said = '' then
    delete from bold_calls where room_id = p_room and event_date = p_date and user_id = me;
    return true;
  end if;
  if char_length(said) < 3 or char_length(said) > 140 then raise exception 'say it in 3 to 140 characters'; end if;
  -- A changed call starts its votes over (there are none before the card).
  insert into bold_calls (room_id, event_date, user_id, nickname, call, updated_at)
  values (p_room, p_date, me, nullif(left(btrim(coalesce(p_nick, '')), 60), ''), said, now())
  on conflict (room_id, event_date, user_id)
  do update set call = excluded.call, nickname = excluded.nickname, updated_at = now();
  return true;
end $$;

create or replace function public.vote_bold_call(p_room uuid, p_date text, p_caller text, p_hit boolean)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  me text := auth.uid()::text;
  today date := (now() at time zone 'America/New_York')::date;
begin
  if me is null then raise exception 'not signed in'; end if;
  if not public.is_account() then raise exception 'link an email first'; end if;
  if not public.is_room_member(p_room) then raise exception 'members only'; end if;
  if p_date is null or p_date !~ '^\d{4}-\d{2}-\d{2}$' then raise exception 'no such card'; end if;
  if now() < public.card_first_bell(p_date) then raise exception 'card not started'; end if;
  if p_date::date < today - 3 then raise exception 'voting closed'; end if;
  if p_caller is null or p_caller = me then raise exception 'not your own call'; end if;
  if not exists (select 1 from bold_calls c join room_members m on m.room_id = c.room_id and m.user_id = c.user_id
                  where c.room_id = p_room and c.event_date = p_date and c.user_id = p_caller) then
    raise exception 'no such call';
  end if;
  if p_hit is null then
    delete from bold_votes where room_id = p_room and event_date = p_date and caller = p_caller and voter = me;
    return true;
  end if;
  insert into bold_votes (room_id, event_date, caller, voter, hit, voted_at)
  values (p_room, p_date, p_caller, me, p_hit, now())
  on conflict (room_id, event_date, caller, voter) do update set hit = excluded.hit, voted_at = now();
  return true;
end $$;

-- A room's calls for one card date, with the votes of its current members:
-- members only.
create or replace function public.room_bold_calls(p_room uuid, p_date text)
returns table (user_id text, nickname text, call text, hits integer, misses integer, my_vote boolean)
language sql stable security definer set search_path = public as $$
  select c.user_id, c.nickname, c.call,
         (select count(*)::int from bold_votes v join room_members vm on vm.room_id = v.room_id and vm.user_id = v.voter
           where v.room_id = c.room_id and v.event_date = c.event_date and v.caller = c.user_id and v.hit),
         (select count(*)::int from bold_votes v join room_members vm on vm.room_id = v.room_id and vm.user_id = v.voter
           where v.room_id = c.room_id and v.event_date = c.event_date and v.caller = c.user_id and not v.hit),
         (select v.hit from bold_votes v
           where v.room_id = c.room_id and v.event_date = c.event_date and v.caller = c.user_id and v.voter = auth.uid()::text)
    from bold_calls c
    join room_members m on m.room_id = c.room_id and m.user_id = c.user_id
   where c.room_id = p_room and c.event_date = p_date
     and public.is_room_member(p_room)
$$;

revoke all on function public.make_bold_call(uuid, text, text, text),
  public.vote_bold_call(uuid, text, text, boolean),
  public.room_bold_calls(uuid, text) from public, anon;
grant execute on function public.make_bold_call(uuid, text, text, text),
  public.vote_bold_call(uuid, text, text, boolean),
  public.room_bold_calls(uuid, text) to authenticated;

do $$
begin
  if to_regprocedure('public.refuse_deleted_account()') is not null then
    drop trigger if exists refuse_deleted_account on public.bold_calls;
    create trigger refuse_deleted_account before insert or update on public.bold_calls
      for each row execute function public.refuse_deleted_account();
    drop trigger if exists refuse_deleted_account on public.bold_votes;
    create trigger refuse_deleted_account before insert or update on public.bold_votes
      for each row execute function public.refuse_deleted_account();
  end if;
end $$;

create or replace function public.bold_calls_forget_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  delete from public.bold_votes where voter = old.id::text;
  delete from public.bold_calls where user_id = old.id::text;
  return old;
end $$;
revoke all on function public.bold_calls_forget_user() from public, anon, authenticated;

do $$
begin
  if to_regclass('auth.users') is not null then
    drop trigger if exists bold_calls_forget_user on auth.users;
    create trigger bold_calls_forget_user after delete on auth.users
      for each row execute function public.bold_calls_forget_user();
  end if;
end $$;

-- Rollback:
-- drop trigger if exists bold_calls_forget_user on auth.users;
-- drop function if exists public.bold_calls_forget_user();
-- drop function if exists public.room_bold_calls(uuid, text);
-- drop function if exists public.vote_bold_call(uuid, text, text, boolean);
-- drop function if exists public.make_bold_call(uuid, text, text, text);
-- drop table if exists public.bold_votes;
-- drop table if exists public.bold_calls;
