-- Migration: 202611240002_markers_session_rls.sql
-- Description: Session-bound Markers RLS gate, lockout rate-limiting, and service-role auth functions.
-- Note: Contains ZERO secrets, ZERO passwords, and ZERO hashes.

-- ============================================================================
-- 1. TABLES
-- ============================================================================

-- Failed Attempt Protection Table (Scoped to User ID)
create table if not exists public.rj_markers_auth_attempts (
  user_id uuid primary key references auth.users(id) on delete cascade,
  failed_count integer not null default 0,
  locked_until timestamptz null,
  last_failed_at timestamptz null
);

-- Active Session Grant Table (Scoped to verified JWT session_id)
create table if not exists public.rj_markers_sessions (
  session_id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  unlocked_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create index if not exists rj_markers_sessions_lookup_idx
  on public.rj_markers_sessions (session_id, user_id, expires_at);

-- Table Security: Revoke all direct client access
revoke all on public.rj_markers_auth_attempts from public, anon, authenticated;
revoke all on public.rj_markers_sessions from public, anon, authenticated;

grant all on public.rj_markers_auth_attempts to service_role;
grant all on public.rj_markers_sessions to service_role;

alter table public.rj_markers_auth_attempts enable row level security;
alter table public.rj_markers_sessions enable row level security;

-- ============================================================================
-- 2. CLIENT RLS SESSION CHECKER
-- ============================================================================

-- Safely verifies whether the calling authenticated session has an unexpired grant.
-- Returns strictly boolean; never exposes session records or other users' data.
create or replace function public.has_active_markers_session()
returns boolean
language plpgsql
security definer
set search_path = public
stable
as $$
declare
  v_user_id uuid := auth.uid();
  v_session_id text := auth.jwt() ->> 'session_id';
begin
  -- Fail closed if unauthenticated, session claim missing, or malformed UUID
  if v_user_id is null or v_session_id is null or v_session_id !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    return false;
  end if;

  return exists (
    select 1 from public.rj_markers_sessions
    where session_id = v_session_id::uuid
      and user_id = v_user_id
      and expires_at > now()
  );
end;
$$;

-- Function Privileges: Restricted to authenticated users only
revoke all on function public.has_active_markers_session() from public, anon;
grant execute on function public.has_active_markers_session() to authenticated;

-- ============================================================================
-- 3. DATA ACCESS RLS POLICY
-- ============================================================================

drop policy if exists "Users can view their own device locations" on public.rj_device_locations;
drop policy if exists "Owners can view locations only with verified markers session" on public.rj_device_locations;

create policy "Owners can view locations only with verified markers session"
  on public.rj_device_locations for select to authenticated
  using (
    user_id = (select auth.uid())
    and public.has_active_markers_session()
  );

-- ============================================================================
-- 4. INTERNAL AUTH RPC FUNCTIONS (SERVICE ROLE ONLY)
-- ============================================================================

-- Atomic Lockout Checker
create or replace function public.check_markers_lockout(p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_attempts public.rj_markers_auth_attempts%rowtype;
begin
  if p_user_id is null then
    return jsonb_build_object('locked_out', false);
  end if;

  select * into v_attempts
  from public.rj_markers_auth_attempts
  where user_id = p_user_id;

  if found and v_attempts.locked_until is not null and v_attempts.locked_until > now() then
    return jsonb_build_object(
      'locked_out', true,
      'locked_until', to_char(v_attempts.locked_until, 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
    );
  end if;

  return jsonb_build_object('locked_out', false);
end;
$$;

-- Atomic Attempt Recorder & Grant Issuer
create or replace function public.record_markers_auth_attempt(
  p_user_id uuid,
  p_session_id uuid,
  p_is_valid boolean
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_attempts public.rj_markers_auth_attempts%rowtype;
  v_failed_count integer;
  v_locked_until timestamptz := null;
  v_expires_at timestamptz;
begin
  if p_user_id is null or p_session_id is null then
    return jsonb_build_object('ok', false, 'error', 'INVALID_PARAMETERS');
  end if;

  -- Concurrency-safe initialization before SELECT FOR UPDATE
  insert into public.rj_markers_auth_attempts (user_id, failed_count)
  values (p_user_id, 0)
  on conflict (user_id) do nothing;

  select * into v_attempts
  from public.rj_markers_auth_attempts
  where user_id = p_user_id
  for update;

  -- Check lockout
  if v_attempts.locked_until is not null and v_attempts.locked_until > now() then
    return jsonb_build_object(
      'ok', false,
      'error', 'LOCKED_OUT',
      'locked_until', to_char(v_attempts.locked_until, 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
    );
  end if;

  -- Controlled result return allows failed-attempt update to commit without rollback
  if not p_is_valid then
    if v_attempts.last_failed_at is null or v_attempts.last_failed_at < (now() - interval '15 minutes') then
      v_failed_count := 1;
    else
      v_failed_count := coalesce(v_attempts.failed_count, 0) + 1;
    end if;

    if v_failed_count >= 5 then
      v_locked_until := now() + interval '15 minutes';
      update public.rj_markers_auth_attempts set
        failed_count = v_failed_count,
        locked_until = v_locked_until,
        last_failed_at = now()
      where user_id = p_user_id;

      return jsonb_build_object(
        'ok', false,
        'error', 'TOO_MANY_FAILED_ATTEMPTS',
        'attempts_remaining', 0,
        'locked_until', to_char(v_locked_until, 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
      );
    else
      update public.rj_markers_auth_attempts set
        failed_count = v_failed_count,
        locked_until = null,
        last_failed_at = now()
      where user_id = p_user_id;

      return jsonb_build_object(
        'ok', false,
        'error', 'INVALID_PASSWORD',
        'attempts_remaining', (5 - v_failed_count)
      );
    end if;
  end if;

  -- Success: Reset failed attempt record
  update public.rj_markers_auth_attempts set
    failed_count = 0,
    locked_until = null,
    last_failed_at = null
  where user_id = p_user_id;

  -- Bind grant to verified session_id (1-hour sliding expiry)
  v_expires_at := now() + interval '1 hour';
  insert into public.rj_markers_sessions (session_id, user_id, unlocked_at, expires_at)
  values (p_session_id, p_user_id, now(), v_expires_at)
  on conflict (session_id) do update set
    unlocked_at = excluded.unlocked_at,
    expires_at = excluded.expires_at;

  return jsonb_build_object(
    'ok', true,
    'expires_at', to_char(v_expires_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
  );
end;
$$;

-- Atomic Grant Revocation Function
create or replace function public.revoke_markers_session(p_session_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_session_id is not null then
    delete from public.rj_markers_sessions
    where session_id = p_session_id;
  end if;
  return jsonb_build_object('ok', true, 'locked', true);
end;
$$;

-- Status Inspection Function
create or replace function public.get_markers_session_status(p_user_id uuid, p_session_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_session public.rj_markers_sessions%rowtype;
  v_attempts public.rj_markers_auth_attempts%rowtype;
begin
  if p_user_id is null or p_session_id is null then
    return jsonb_build_object('unlocked', false, 'locked_out', false);
  end if;

  select * into v_session from public.rj_markers_sessions where session_id = p_session_id and user_id = p_user_id;
  select * into v_attempts from public.rj_markers_auth_attempts where user_id = p_user_id;

  return jsonb_build_object(
    'unlocked', (v_session.session_id is not null and v_session.expires_at > now()),
    'expires_at', case when v_session.expires_at > now() then to_char(v_session.expires_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') else null end,
    'locked_out', (v_attempts.locked_until is not null and v_attempts.locked_until > now()),
    'locked_until', case when v_attempts.locked_until > now() then to_char(v_attempts.locked_until, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') else null end
  );
end;
$$;

-- Explicitly Revoke Execution from PUBLIC, anon, and authenticated
-- Grant ONLY to service_role so normal portal users cannot invoke them directly
revoke all on function public.check_markers_lockout(uuid) from public, anon, authenticated;
grant execute on function public.check_markers_lockout(uuid) to service_role;

revoke all on function public.record_markers_auth_attempt(uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function public.record_markers_auth_attempt(uuid, uuid, boolean) to service_role;

revoke all on function public.revoke_markers_session(uuid) from public, anon, authenticated;
grant execute on function public.revoke_markers_session(uuid) to service_role;

revoke all on function public.get_markers_session_status(uuid, uuid) from public, anon, authenticated;
grant execute on function public.get_markers_session_status(uuid, uuid) to service_role;
