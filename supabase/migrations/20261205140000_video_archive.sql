-- 20261205140000_video_archive.sql  -  Vantro
--
-- Step A, fair use: video moves off Cloudflare Stream after 30 days.
-- Approved by the owner on 5 Dec 2026. Additive only: one new table.
--
-- video_archives
--   One row per Stream video that has been copied to our own storage (R2).
--   Written AFTER the copy is in R2 and its fingerprint is recorded, and
--   before anything is deleted from Stream, so a row always means "there is a
--   good copy here". stream_deleted_at is set only once Stream has confirmed
--   the deletion.
--
--   kept_on_stream: the video appears in an Audit Pack already issued, so its
--   Stream copy is never deleted. An issued pack links straight to Stream and
--   must keep working for the client who holds it.
--
--   Players go through /api/video/<uid>, which serves Stream while the Stream
--   copy exists and the R2 copy after.
--
-- Service role only: RLS on, no policies. Cascades with the company; the R2
-- copy is found by account deletion through r2-purge's company prefix list.

begin;

create table if not exists public.video_archives (
  stream_uid        text primary key check (stream_uid ~ '^[A-Za-z0-9]{1,64}$'),
  company_id        uuid not null references public.companies(id) on delete cascade,
  r2_key            text not null,
  bytes             bigint not null check (bytes > 0),
  sha256            text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  duration_seconds  numeric,
  stream_created_at timestamptz,
  archived_at       timestamptz not null default now(),
  kept_on_stream    boolean not null default false,
  stream_deleted_at timestamptz
);
create index if not exists video_archives_company on public.video_archives (company_id);
alter table public.video_archives enable row level security;
comment on table public.video_archives is
  'Stream videos copied to R2 after 30 days (app/api/cron/video-archive). Service role only.';

commit;
