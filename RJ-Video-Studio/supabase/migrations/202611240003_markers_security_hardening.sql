-- Migration: 202611240003_markers_security_hardening.sql
-- Description: Pins search_path to 'pg_catalog, public' on all Markers SECURITY DEFINER functions.
-- Hardening: Prevents potential object or operator shadowing from untrusted schemas.

-- 1. Client Session Checker
alter function public.has_active_markers_session()
  set search_path = pg_catalog, public;

-- 2. Lockout Checker RPC
alter function public.check_markers_lockout(uuid)
  set search_path = pg_catalog, public;

-- 3. Attempt Recorder RPC
alter function public.record_markers_auth_attempt(uuid, uuid, boolean)
  set search_path = pg_catalog, public;

-- 4. Session Revocation RPC
alter function public.revoke_markers_session(uuid)
  set search_path = pg_catalog, public;

-- 5. Session Status RPC
alter function public.get_markers_session_status(uuid, uuid)
  set search_path = pg_catalog, public;
