-- Security & integrity fixes from 2027-01-02 audit:
-- 1. Auto-populate user_id on error_logs so authenticated frontend logs pass RLS + bound column sizes.
-- 2. Lock down direct authenticated access to idempotency_keys and scope PK to (user_id, key).
-- 3. Enforce HTTPS-only push subscription endpoints & drop redundant api_keys index.

-- 1. Fix authenticated error_logs inserts & prevent unbounded storage abuse
alter table public.error_logs
  alter column user_id set default auth.uid();

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'error_logs_message_len') then
    alter table public.error_logs
      add constraint error_logs_message_len check (octet_length(error_message) <= 1024);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'error_logs_stack_len') then
    alter table public.error_logs
      add constraint error_logs_stack_len check (stack_trace is null or octet_length(stack_trace) <= 8192);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'error_logs_context_len') then
    alter table public.error_logs
      add constraint error_logs_context_len check (context is null or octet_length(context::text) <= 8192);
  end if;
end $$;

-- 2. Scope idempotency_keys PK per user and remove direct client RLS policies (service_role bypasses RLS)
drop policy if exists "Users can view own idempotency keys" on public.idempotency_keys;
drop policy if exists "Users can insert own idempotency keys" on public.idempotency_keys;

do $$
begin
  if exists (
    select 1
    from information_schema.table_constraints tc
    join information_schema.key_column_usage kcu
      on tc.constraint_name = kcu.constraint_name
      and tc.table_schema = kcu.table_schema
    where tc.table_schema = 'public'
      and tc.table_name = 'idempotency_keys'
      and tc.constraint_type = 'PRIMARY KEY'
    group by tc.constraint_name
    having count(*) = 1
  ) then
    alter table public.idempotency_keys drop constraint idempotency_keys_pkey;
    alter table public.idempotency_keys add primary key (user_id, key);
  end if;
end $$;

-- 3. Enforce HTTPS-only push endpoints & consistent subscription.endpoint
delete from public.push_subscriptions
where endpoint not like 'https://%'
   or length(endpoint) > 2048
   or (subscription->>'endpoint') is distinct from endpoint;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'push_subscriptions_https_endpoint') then
    alter table public.push_subscriptions
      add constraint push_subscriptions_https_endpoint
      check (endpoint like 'https://%' and length(endpoint) <= 2048 and (subscription->>'endpoint') = endpoint);
  end if;
end $$;

-- 4. Drop redundant non-unique index on api_keys.key_hash (already UNIQUE)
drop index if exists public.idx_api_keys_key_hash;
