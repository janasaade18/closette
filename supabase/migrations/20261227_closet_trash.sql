-- CLOSET-4: closet items can move to Trash and be restored for 10 days.
-- Apply after 20261226_delete_item_removes_outfits.sql. Safe to run again.
-- Trashing keeps outfits and only hides them. A permanent delete still runs
-- CLOSET-3's AFTER DELETE trigger, which removes the item from outfits.

begin;

alter table public.garments
  add column if not exists trashed_at timestamptz null;

create index if not exists garments_profile_trashed_at_idx
  on public.garments (profile_id, trashed_at)
  where trashed_at is not null;

alter table public.saved_outfits
  add column if not exists hidden boolean not null default false;
alter table public.outfit_days
  add column if not exists hidden boolean not null default false;

-- Security invoker on purpose: current_user must be the caller.
create or replace function public.garments_set_trashed_at()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  if current_user in ('authenticated', 'anon') then
    if tg_op = 'INSERT' then
      if new.trashed_at is not null then
        new.trashed_at := now();
      end if;
    elsif old.trashed_at is null and new.trashed_at is not null then
      new.trashed_at := now();
    elsif old.trashed_at is not null and new.trashed_at is not null then
      -- Already in Trash: keep the original time.
      new.trashed_at := old.trashed_at;
    end if;
    -- new.trashed_at = null is a restore and is allowed.
  end if;
  -- postgres, service_role and other trusted roles keep the given value.
  return new;
end;
$$;

drop trigger if exists garments_set_trashed_at on public.garments;
create trigger garments_set_trashed_at
  before insert or update on public.garments
  for each row execute function public.garments_set_trashed_at();

create or replace function public.trash_garments(p_ids uuid[])
returns integer
language plpgsql
security invoker
set search_path = public
as $$
declare
  changed integer;
begin
  update public.garments g
  set trashed_at = now()
  where g.id = any (p_ids)
    and g.profile_id = (select auth.uid())
    and g.trashed_at is null;
  get diagnostics changed = row_count;
  return changed;
end;
$$;

create or replace function public.restore_garments(p_ids uuid[])
returns integer
language plpgsql
security invoker
set search_path = public
as $$
declare
  changed integer;
begin
  update public.garments g
  set trashed_at = null
  where g.id = any (p_ids)
    and g.profile_id = (select auth.uid())
    and g.trashed_at is not null;
  get diagnostics changed = row_count;
  return changed;
end;
$$;

create or replace function public.outfit_has_trashed_garment(p_user uuid, p_pieces jsonb)
returns boolean
language sql
stable
security invoker
set search_path = public
as $$
  select exists (
    select 1
    from public.garments g
    cross join lateral jsonb_array_elements(p_pieces) as p(piece)
    where g.profile_id = p_user
      and g.trashed_at is not null
      and public.outfit_piece_is_closet(p.piece, g.id)
  );
$$;

create or replace function public.outfits_set_hidden()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  if tg_table_name = 'outfit_days' then
    if new.status = 'worn' then
      new.hidden := false;
      return new;
    end if;
  end if;
  -- Runs for inserts and for the update part of an upsert, so a new plan
  -- written over a hidden day replaces it and becomes visible.
  new.hidden := public.outfit_has_trashed_garment(new.user_id, new.pieces);
  return new;
end;
$$;

-- saved_outfits has no status column.
drop trigger if exists saved_outfits_set_hidden on public.saved_outfits;
create trigger saved_outfits_set_hidden
  before insert or update of pieces, hidden on public.saved_outfits
  for each row execute function public.outfits_set_hidden();

drop trigger if exists outfit_days_set_hidden on public.outfit_days;
create trigger outfit_days_set_hidden
  before insert or update of pieces, status, hidden on public.outfit_days
  for each row execute function public.outfits_set_hidden();

create or replace function public.garments_after_trash_update_outfits()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  if (old.trashed_at is null) = (new.trashed_at is null) then
    return new;
  end if;

  update public.saved_outfits s
  set hidden = public.outfit_has_trashed_garment(s.user_id, s.pieces)
  where s.user_id = new.profile_id
    and exists (
      select 1
      from jsonb_array_elements(s.pieces) as p(piece)
      where public.outfit_piece_is_closet(p.piece, new.id)
    );

  update public.outfit_days d
  set hidden = public.outfit_has_trashed_garment(d.user_id, d.pieces)
  where d.user_id = new.profile_id
    and d.status = 'planned'
    and exists (
      select 1
      from jsonb_array_elements(d.pieces) as p(piece)
      where public.outfit_piece_is_closet(p.piece, new.id)
    );

  return new;
end;
$$;

drop trigger if exists garments_after_trash_update_outfits on public.garments;
create trigger garments_after_trash_update_outfits
  after update of trashed_at on public.garments
  for each row execute function public.garments_after_trash_update_outfits();

-- Backfill existing rows.
update public.saved_outfits s
set hidden = public.outfit_has_trashed_garment(s.user_id, s.pieces);

update public.outfit_days d
set hidden = case
  when d.status = 'planned' then public.outfit_has_trashed_garment(d.user_id, d.pieces)
  else false
end;

revoke execute on function public.garments_set_trashed_at() from public, anon, authenticated;
revoke execute on function public.outfits_set_hidden() from public, anon, authenticated;
revoke execute on function public.garments_after_trash_update_outfits() from public, anon, authenticated;

revoke execute on function public.trash_garments(uuid[]) from public, anon;
revoke execute on function public.restore_garments(uuid[]) from public, anon;
revoke execute on function public.outfit_has_trashed_garment(uuid, jsonb) from public, anon;
grant execute on function public.trash_garments(uuid[]) to authenticated;
grant execute on function public.restore_garments(uuid[]) to authenticated;
grant execute on function public.outfit_has_trashed_garment(uuid, jsonb) to authenticated, service_role;

commit;
