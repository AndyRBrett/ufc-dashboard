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

create or replace function public.room_recaps_drop_on_leave()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  delete from public.room_recaps where room_id = old.room_id;
  return old;
end $$;
revoke all on function public.room_recaps_drop_on_leave() from public, anon, authenticated;

drop trigger if exists room_recaps_drop_on_leave on public.room_members;
create trigger room_recaps_drop_on_leave after delete on public.room_members
  for each row execute function public.room_recaps_drop_on_leave();

-- Rollback:
-- drop trigger if exists room_recaps_drop_on_leave on public.room_members;
-- drop function if exists public.room_recaps_drop_on_leave();
-- drop table if exists public.room_recaps;
