-- Foot scanning and shoe fitting were cut from Closette. Nothing reads these
-- tables any more.
--
-- THIS DELETES THEIR ROWS FOR GOOD. It touches nothing else: public.profiles was
-- created by the same old migration, but every closet piece belongs to a
-- profile, so it stays.
--
-- There is no "cascade" on purpose. If something unexpected still depends on one
-- of these tables, this stops and changes nothing.
--
-- The files are separate: delete the foot-scans bucket in the Supabase
-- dashboard, under Storage.

begin;

drop table if exists public.shoe_sizes;
drop table if exists public.shoes;

drop table if exists public.reconstruction_assets;
drop table if exists public.processing_jobs;
drop table if exists public.foot_measurements;
drop table if exists public.segmentation_results;
drop table if exists public.scale_observations;
drop table if exists public.scan_frames;
drop table if exists public.foot_scans;

-- The first prototype, set aside by 20261007_foot_model.sql.
drop table if exists public.scan_frames_legacy;
drop table if exists public.scans_legacy;

commit;
