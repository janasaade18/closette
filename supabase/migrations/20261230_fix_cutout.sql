-- FIX-CUTOUT: users can correct a piece's cutout by hand.
-- Apply after 20261227_closet_trash.sql. Safe to run again.

begin;

-- The photo each piece was cut from, with the automatic cutout as its
-- transparency. Private: it can show the user's room. Only the server reads and
-- writes it, always at <user id>/<piece id>.webp, so there are no policies.
insert into storage.buckets (id, name, public)
values ('garment-originals', 'garment-originals', false)
on conflict (id) do update set public = false;

alter table public.garments
  -- What is kept in garment-originals: the photo, or for a piece saved before
  -- this feature only its first cutout. Null: nothing is kept.
  add column if not exists cutout_source text,
  -- The user's brush strokes, drawn again on the source for every change.
  add column if not exists cutout_edits jsonb,
  -- How much of the automatic cutout the user changed, 0 to 1.
  add column if not exists cutout_changed real,
  add column if not exists cutout_edited_at timestamptz;

alter table public.garments drop constraint if exists garments_cutout_source_check;
alter table public.garments
  add constraint garments_cutout_source_check check (cutout_source in ('photo', 'cutout'));

commit;

-- For the report: how good the automatic cutout is, by kind of piece.
-- select category,
--        count(*) as pieces,
--        count(cutout_edited_at) as fixed_by_hand,
--        round(100.0 * count(cutout_edited_at) / count(*), 1) as percent_fixed,
--        round((100 * avg(cutout_changed) filter (where cutout_edited_at is not null))::numeric, 1)
--          as average_percent_changed
-- from public.garments
-- where cutout_source = 'photo'
-- group by category order by category;
