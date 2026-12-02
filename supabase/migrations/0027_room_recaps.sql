-- Room recaps: one short AI-written recap of a finished card per Watch Party
-- room, written by the room-recap edge function (paid API usage, switched off
-- until ROOM_RECAP_ENABLED=1 is set on that function). Stored so a room gets
-- one recap per card, ever: every member reads the same copy, and nobody can
-- make the function spend again on a card the room already has.
--
-- Members read their rooms' recaps (is_room_member, 0006). Only the function
-- writes, with the service key. A recap names the room's players, so it goes
-- when anyone leaves the room (or deletes their account, which empties their
-- seats): the trigger below drops that room's recaps, and the next member to
-- open the Card Recap can ask for a fresh one without the departed player.
-- Idempotent. Rollback at the bottom.

create table if not exists public.room_recaps (
  room_id     uuid not null references public.rooms(id) on delete cascade,
  event_date  text not null check (event_date ~ '^\d{4}-\d{2}-\d{2}$'),
  body        text not null check (char_length(body) between 1 and 1200),
  created_at  timestamptz not null default now(),
  primary key (room_id, event_date)
);

alter table public.room_recaps enable row level security;

drop policy if exists room_recaps_select_member on public.room_recaps;
create policy room_recaps_select_member on public.room_recaps
  for select to authenticated using (public.is_room_member(room_id));

revoke all on public.room_recaps from public, anon, authenticated;
grant select on public.room_recaps to authenticated;
grant select, insert, update, delete on public.room_recaps to service_role;

-- Both sides take the room's row lock, so a recap being stored and a member
-- leaving can't cross: whichever goes second sees the other's result (the
-- leave deletes the stored recap, or the store sees the changed roster and
-- writes nothing).
create or replace function public.room_recaps_drop_on_leave()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform 1 from public.rooms where id = old.room_id for update;
  delete from public.room_recaps where room_id = old.room_id;
  return old;
end $$;
revoke all on function public.room_recaps_drop_on_leave() from public, anon, authenticated;

drop trigger if exists room_recaps_drop_on_leave on public.room_members;
create trigger room_recaps_drop_on_leave after delete on public.room_members
  for each row execute function public.room_recaps_drop_on_leave();

-- The function's only way to store a recap: only while the room's members
-- are exactly the ones it was written from. False when the room is gone or
-- its roster changed; the function then stores nothing.
create or replace function public.room_recap_store(p_room uuid, p_date text, p_body text, p_members text[])
returns boolean language plpgsql security definer set search_path = public as $$
begin
  perform 1 from rooms where id = p_room for update;
  if not found then return false; end if;
  if (select coalesce(array_agg(user_id order by user_id), '{}'::text[]) from room_members where room_id = p_room)
     is distinct from (select coalesce(array_agg(u order by u), '{}'::text[]) from unnest(coalesce(p_members, '{}'::text[])) u) then
    return false;
  end if;
  insert into room_recaps (room_id, event_date, body) values (p_room, p_date, p_body)
  on conflict (room_id, event_date) do nothing;
  return true;
end $$;
revoke all on function public.room_recap_store(uuid, text, text, text[]) from public, anon, authenticated;
grant execute on function public.room_recap_store(uuid, text, text, text[]) to service_role;

-- Rollback:
-- drop function if exists public.room_recap_store(uuid, text, text, text[]);
-- drop trigger if exists room_recaps_drop_on_leave on public.room_members;
-- drop function if exists public.room_recaps_drop_on_leave();
-- drop table if exists public.room_recaps;
