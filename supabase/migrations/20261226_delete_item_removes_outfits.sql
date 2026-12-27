-- Deleting a closet item removes it from saved outfits and the outfit calendar.
-- Apply after 20261222_calendar_and_saved_outfits.sql. Safe to run again.
-- calendar_events, try-on data and shop products are not changed.

begin;

-- Older stored pieces may have no `source` (for example {"id": "..."}).
-- The app's readPieces() treats those as closet pieces, and so does this helper.
-- A shop piece is never matched, even when it has the same id.
create or replace function public.outfit_piece_is_closet(piece jsonb, garment_id uuid)
returns boolean
language sql
immutable
set search_path = public
as $$
  select coalesce(
    piece->>'id' = garment_id::text
    and coalesce(piece->>'source', 'closet') = 'closet',
    false
  );
$$;

create or replace function public.remove_garment_from_outfits(p_user uuid, p_garment uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  -- During account deletion some or all of these rows may already be gone.
  -- Deleting or updating missing rows does nothing.
  delete from public.saved_outfits s
  where s.user_id = p_user
    and exists (
      select 1
      from jsonb_array_elements(s.pieces) as p(piece)
      where public.outfit_piece_is_closet(p.piece, p_garment)
    );

  delete from public.outfit_days d
  where d.user_id = p_user
    and d.status = 'planned'
    and exists (
      select 1
      from jsonb_array_elements(d.pieces) as p(piece)
      where public.outfit_piece_is_closet(p.piece, p_garment)
    );

  -- A worn day must keep at least one piece, so remove days that would be empty.
  delete from public.outfit_days d
  where d.user_id = p_user
    and d.status = 'worn'
    and exists (
      select 1
      from jsonb_array_elements(d.pieces) as p(piece)
      where public.outfit_piece_is_closet(p.piece, p_garment)
    )
    and not exists (
      select 1
      from jsonb_array_elements(d.pieces) as p(piece)
      where not public.outfit_piece_is_closet(p.piece, p_garment)
    );

  update public.outfit_days d
  set pieces = (
    select jsonb_agg(p.piece order by p.ord)
    from jsonb_array_elements(d.pieces) with ordinality as p(piece, ord)
    where not public.outfit_piece_is_closet(p.piece, p_garment)
  )
  where d.user_id = p_user
    and d.status = 'worn'
    and exists (
      select 1
      from jsonb_array_elements(d.pieces) as p(piece)
      where public.outfit_piece_is_closet(p.piece, p_garment)
    );
end;
$$;

create or replace function public.garments_after_delete_remove_outfits()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.remove_garment_from_outfits(old.profile_id, old.id);
  return old;
end;
$$;

-- Runs in the same transaction as the garment delete.
drop trigger if exists garments_remove_from_outfits on public.garments;
create trigger garments_remove_from_outfits
  after delete on public.garments
  for each row execute function public.garments_after_delete_remove_outfits();

-- Cleanup of outfits that still refer to garments deleted before this migration.
do $$
declare
  saved_deleted int;
  planned_deleted int;
  worn_deleted int;
  worn_updated int;
begin
  delete from public.saved_outfits s
  where exists (
    select 1
    from jsonb_array_elements(s.pieces) as p(piece)
    where coalesce(p.piece->>'source', 'closet') = 'closet'
      and not exists (
        select 1 from public.garments g
        where g.profile_id = s.user_id
          and g.id::text = p.piece->>'id'
      )
  );
  get diagnostics saved_deleted = row_count;

  delete from public.outfit_days d
  where d.status = 'planned'
    and exists (
      select 1
      from jsonb_array_elements(d.pieces) as p(piece)
      where coalesce(p.piece->>'source', 'closet') = 'closet'
        and not exists (
          select 1 from public.garments g
          where g.profile_id = d.user_id
            and g.id::text = p.piece->>'id'
        )
    );
  get diagnostics planned_deleted = row_count;

  delete from public.outfit_days d
  where d.status = 'worn'
    and exists (
      select 1
      from jsonb_array_elements(d.pieces) as p(piece)
      where coalesce(p.piece->>'source', 'closet') = 'closet'
        and not exists (
          select 1 from public.garments g
          where g.profile_id = d.user_id
            and g.id::text = p.piece->>'id'
        )
    )
    and not exists (
      select 1
      from jsonb_array_elements(d.pieces) as p(piece)
      where not (
        coalesce(p.piece->>'source', 'closet') = 'closet'
        and not exists (
          select 1 from public.garments g
          where g.profile_id = d.user_id
            and g.id::text = p.piece->>'id'
        )
      )
    );
  get diagnostics worn_deleted = row_count;

  update public.outfit_days d
  set pieces = (
    select jsonb_agg(p.piece order by p.ord)
    from jsonb_array_elements(d.pieces) with ordinality as p(piece, ord)
    where not (
      coalesce(p.piece->>'source', 'closet') = 'closet'
      and not exists (
        select 1 from public.garments g
        where g.profile_id = d.user_id
          and g.id::text = p.piece->>'id'
      )
    )
  )
  where d.status = 'worn'
    and exists (
      select 1
      from jsonb_array_elements(d.pieces) as p(piece)
      where coalesce(p.piece->>'source', 'closet') = 'closet'
        and not exists (
          select 1 from public.garments g
          where g.profile_id = d.user_id
            and g.id::text = p.piece->>'id'
        )
    );
  get diagnostics worn_updated = row_count;

  raise notice 'Deleted-item cleanup: % saved outfits deleted, % planned days deleted, % worn days deleted, % worn days updated',
    saved_deleted, planned_deleted, worn_deleted, worn_updated;
end;
$$;

-- Counts for the warning shown before deleting a closet item. Caller only.
create or replace function public.garment_outfit_usage(p_garment uuid)
returns table (saved_count int, planned_count int, worn_count int)
language sql
stable
security invoker
set search_path = public
as $$
  select
    (
      select count(*)::int
      from public.saved_outfits s
      where s.user_id = (select auth.uid())
        and exists (
          select 1
          from jsonb_array_elements(s.pieces) as p(piece)
          where public.outfit_piece_is_closet(p.piece, p_garment)
        )
    ),
    (
      select count(*)::int
      from public.outfit_days d
      where d.user_id = (select auth.uid())
        and d.status = 'planned'
        and exists (
          select 1
          from jsonb_array_elements(d.pieces) as p(piece)
          where public.outfit_piece_is_closet(p.piece, p_garment)
        )
    ),
    (
      select count(*)::int
      from public.outfit_days d
      where d.user_id = (select auth.uid())
        and d.status = 'worn'
        and exists (
          select 1
          from jsonb_array_elements(d.pieces) as p(piece)
          where public.outfit_piece_is_closet(p.piece, p_garment)
        )
    );
$$;

-- Only the trigger may remove outfits across users.
revoke execute on function public.remove_garment_from_outfits(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.garments_after_delete_remove_outfits() from public, anon, authenticated;

revoke execute on function public.outfit_piece_is_closet(jsonb, uuid) from public, anon;
grant execute on function public.outfit_piece_is_closet(jsonb, uuid) to authenticated;

revoke execute on function public.garment_outfit_usage(uuid) from public, anon;
grant execute on function public.garment_outfit_usage(uuid) to authenticated;

commit;
