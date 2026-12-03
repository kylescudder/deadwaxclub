-- Cover art bytes move from cover_objects.bytes to Deadwax's bucket on
-- Herman's Garage, under the same path. cover_objects stays the index and
-- authorization row (cover_read / cover_write are unchanged), and records
-- the stored object's size, SHA-256 and time.
--
-- A row whose bytes are NULL is in Garage. A row with bytes is a legacy row
-- that scripts/move-covers-to-storage.ts has not moved yet, or one written
-- by an older API image; the API serves those bytes until they are moved.
-- The previous API image keeps working with this schema: it writes bytes and
-- leaves the new columns NULL, which the check allows.

alter table public.cover_objects alter column bytes drop not null;

alter table public.cover_objects
  add column if not exists size integer,
  add column if not exists sha256 text,
  add column if not exists stored_at timestamp with time zone;

-- cover_objects_bytes_check (3 bytes to 5 MB) still applies to legacy bytes
-- and is satisfied by NULL.
alter table public.cover_objects drop constraint if exists cover_objects_storage_check;
alter table public.cover_objects add constraint cover_objects_storage_check check (
  (size is null or size between 3 and 5242880)
  and (sha256 is null or sha256 ~ '^[0-9a-f]{64}$')
  and (bytes is not null or (size is not null and sha256 is not null and stored_at is not null))
);
