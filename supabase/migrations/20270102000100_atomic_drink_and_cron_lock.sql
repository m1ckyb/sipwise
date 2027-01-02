-- Atomic JSONB drink append (eliminates read-modify-write lost updates in Edge API)
-- and lease-based distributed cron lock (works safely behind PgBouncer/Supavisor pooling).

create or replace function public.append_drink_atomic(
  p_user_id uuid,
  p_drink jsonb,
  p_is_sober boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_drinks jsonb;
begin
  select coalesce(drinks, '[]'::jsonb)
  into v_drinks
  from public.user_data
  where id = p_user_id
  for update;

  if not found then
    return null;
  end if;

  if jsonb_typeof(v_drinks) <> 'array' then
    v_drinks := '[]'::jsonb;
  end if;

  v_drinks := v_drinks || jsonb_build_array(p_drink);

  update public.user_data
  set drinks = v_drinks,
      is_sober = p_is_sober,
      updated_at = now()
  where id = p_user_id;

  return v_drinks;
end;
$$;

revoke all on function public.append_drink_atomic(uuid, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.append_drink_atomic(uuid, jsonb, boolean) to service_role;

-- Distributed cron lease table (service_role only, RLS enabled with no client policies)
create table if not exists public.cron_locks (
  name text primary key,
  locked_until timestamptz not null,
  updated_at timestamptz not null default now()
);

alter table public.cron_locks enable row level security;

create or replace function public.acquire_cron_lock(
  p_name text,
  p_ttl_seconds integer default 240
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_acquired boolean := false;
begin
  insert into public.cron_locks (name, locked_until, updated_at)
  values (p_name, now() + make_interval(secs => p_ttl_seconds), now())
  on conflict (name) do update
    set locked_until = now() + make_interval(secs => p_ttl_seconds),
        updated_at = now()
    where public.cron_locks.locked_until < now()
  returning true into v_acquired;

  return coalesce(v_acquired, false);
end;
$$;

create or replace function public.release_cron_lock(p_name text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  delete from public.cron_locks where name = p_name;
end;
$$;

revoke all on function public.acquire_cron_lock(text, integer) from public, anon, authenticated;
grant execute on function public.acquire_cron_lock(text, integer) to service_role;
revoke all on function public.release_cron_lock(text) from public, anon, authenticated;
grant execute on function public.release_cron_lock(text) to service_role;
