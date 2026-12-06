-- ===========================================================================
-- Ring-announcer intros: kept clips of the paid announcer voice
-- ===========================================================================
--
-- The 🎤 button in the live view reads a ring-announcer intro for the bout on
-- screen. The browser's own voice is free and needs nothing here. A room
-- owner can switch on the pro voice, which the announcer-voice edge function
-- makes with OpenAI text-to-speech; each clip is kept here and served again,
-- so a bout is voiced once however many times it's played.
--
-- announcer_clips: key (a hash of the model, voice and words) -> the mp3 as
-- base64. Only the edge function (service role) reads or writes it; nothing
-- in it is about a person (the words are built from the card and the
-- fighters' public stats). Clips older than 30 days are pruned by the
-- function as it stores new ones.
--
-- Additive and safe in any deploy order: without this table the function
-- still voices the intro, it just can't keep it.
--
-- Paste into the Supabase SQL editor to apply, then run the check query in
-- CLAUDE.md ("0031 announcer clips"). Rollback at the bottom.
-- ===========================================================================

create table if not exists public.announcer_clips (
  key        text primary key check (key ~ '^[0-9a-f]{24}$'),
  audio      text not null check (char_length(audio) <= 4000000),
  created_at timestamptz not null default now()
);

alter table public.announcer_clips enable row level security;
revoke all on public.announcer_clips from anon, authenticated;
grant select, insert, update, delete on public.announcer_clips to service_role;

-- Rollback:
--   drop table if exists public.announcer_clips;
