-- ============================================================================
-- Markers PostgreSQL Integration Test Suite (pgTAP)
-- File: supabase/tests/database/markers_rls_integration.test.sql
-- Description: Real database role and RLS integration tests for Markers session-gate.
-- Safety: Fully transactional with ROLLBACK. Zero residual test records.
-- ============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(13);

-- ============================================================================
-- 1. SETUP ISOLATED TEST FIXTURES
-- ============================================================================

-- Dedicated test users in auth.users
INSERT INTO auth.users (
  id,
  aud,
  role,
  email,
  encrypted_password,
  email_confirmed_at,
  raw_app_meta_data,
  raw_user_meta_data,
  created_at,
  updated_at
) VALUES 
  (
    '11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid,
    'authenticated',
    'authenticated',
    'test_owner_a@rj-device.local',
    '',
    now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    '{}'::jsonb,
    now(),
    now()
  ),
  (
    '22222222-bbbb-bbbb-bbbb-bbbbbbbbbbbb'::uuid,
    'authenticated',
    'authenticated',
    'test_owner_b@rj-device.local',
    '',
    now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    '{}'::jsonb,
    now(),
    now()
  );

-- Registered devices in public.rj_devices
INSERT INTO public.rj_devices (user_id, device_id, status)
VALUES 
  ('11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid, 'test-device-alpha', 'active'),
  ('22222222-bbbb-bbbb-bbbb-bbbbbbbbbbbb'::uuid, 'test-device-beta', 'active');

-- GPS Telemetry history in public.rj_device_locations
INSERT INTO public.rj_device_locations (
  user_id,
  device_id,
  recorded_at,
  latitude,
  longitude,
  altitude,
  satellites
) VALUES 
  (
    '11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid,
    'test-device-alpha',
    now() - interval '10 minutes',
    19.9059,
    75.3528,
    615.0,
    6
  ),
  (
    '11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid,
    'test-device-alpha',
    now() - interval '5 minutes',
    19.9060,
    75.3529,
    616.0,
    7
  ),
  (
    '22222222-bbbb-bbbb-bbbb-bbbbbbbbbbbb'::uuid,
    'test-device-beta',
    now() - interval '8 minutes',
    18.5204,
    73.8567,
    560.0,
    8
  );

-- Session grants in public.rj_markers_sessions
-- Grant 1: User A Session A1 - active/unlocked (expires in 1 hour)
INSERT INTO public.rj_markers_sessions (session_id, user_id, unlocked_at, expires_at)
VALUES (
  '33333333-aaaa-1111-aaaa-aaaaaaaaaaaa'::uuid,
  '11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid,
  now(),
  now() + interval '1 hour'
);

-- Grant 2: User A Expired Session - unlocked 70 min ago, expired 10 min ago
INSERT INTO public.rj_markers_sessions (session_id, user_id, unlocked_at, expires_at)
VALUES (
  '33333333-aaaa-3333-aaaa-aaaaaaaaaaaa'::uuid,
  '11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid,
  now() - interval '70 minutes',
  now() - interval '10 minutes'
);

-- Grant 3: User B Session B1 - active/unlocked (expires in 1 hour)
INSERT INTO public.rj_markers_sessions (session_id, user_id, unlocked_at, expires_at)
VALUES (
  '44444444-bbbb-1111-bbbb-bbbbbbbbbbbb'::uuid,
  '22222222-bbbb-bbbb-bbbb-bbbbbbbbbbbb'::uuid,
  now(),
  now() + interval '1 hour'
);

-- Note: Session A2 ('33333333-aaaa-2222-aaaa-aaaaaaaaaaaa') has NO grant entry in rj_markers_sessions.

-- ============================================================================
-- TEST 1: Unlocked session can access its authorized location records
-- ============================================================================
SET LOCAL ROLE authenticated;
SET LOCAL "request.jwt.claims" = '{"sub": "11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "role": "authenticated", "session_id": "33333333-aaaa-1111-aaaa-aaaaaaaaaaaa"}';

SELECT is(
  (SELECT count(*)::int FROM public.rj_device_locations),
  2,
  '1. Authenticated owner with active Markers session receives their 2 location records'
);

-- ============================================================================
-- TEST 2: Locked session cannot access location records
-- ============================================================================
SET LOCAL "request.jwt.claims" = '{"sub": "11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "role": "authenticated", "session_id": "33333333-aaaa-2222-aaaa-aaaaaaaaaaaa"}';

SELECT is(
  (SELECT count(*)::int FROM public.rj_device_locations),
  0,
  '2. Locked session for User A receives zero rows'
);

-- ============================================================================
-- TEST 3: Same-user session isolation
-- User A has active grant for Session A1, but tries accessing using Session A2.
-- Session A2 has no grant. Expected result: zero records.
-- ============================================================================
SET LOCAL "request.jwt.claims" = '{"sub": "11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "role": "authenticated", "session_id": "33333333-aaaa-2222-aaaa-aaaaaaaaaaaa"}';

SELECT is(
  (SELECT count(*)::int FROM public.rj_device_locations),
  0,
  '3. Same-user session isolation: Session A2 without grant cannot access records even though Session A1 is active'
);

-- ============================================================================
-- TEST 4: Cross-user session grant reuse prevention
-- User A attempts to reuse User B active session_id in User A JWT claims
-- ============================================================================
SET LOCAL "request.jwt.claims" = '{"sub": "11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "role": "authenticated", "session_id": "44444444-bbbb-1111-bbbb-bbbbbbbbbbbb"}';

SELECT is(
  (SELECT count(*)::int FROM public.rj_device_locations),
  0,
  '4. User A attempting to pass User B active session_id receives zero rows'
);

-- ============================================================================
-- TEST 5: Cross-user data isolation (User B sees only User B records)
-- ============================================================================
SET LOCAL "request.jwt.claims" = '{"sub": "22222222-bbbb-bbbb-bbbb-bbbbbbbbbbbb", "role": "authenticated", "session_id": "44444444-bbbb-1111-bbbb-bbbbbbbbbbbb"}';

SELECT is(
  (SELECT count(*)::int FROM public.rj_device_locations),
  1,
  '5. User B with active session sees only their 1 record'
);

-- ============================================================================
-- TEST 6: Cross-user record invisibility (User B cannot see User A records)
-- ============================================================================
SELECT is(
  (SELECT count(*)::int FROM public.rj_device_locations WHERE device_id = 'test-device-alpha'),
  0,
  '6. User B cannot see any device location records belonging to User A'
);

-- ============================================================================
-- TEST 7: Expired grant denies access
-- ============================================================================
SET LOCAL "request.jwt.claims" = '{"sub": "11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "role": "authenticated", "session_id": "33333333-aaaa-3333-aaaa-aaaaaaaaaaaa"}';

SELECT is(
  (SELECT count(*)::int FROM public.rj_device_locations),
  0,
  '7. Expired session grant returns zero rows'
);

-- ============================================================================
-- TEST 8: Unauthorized users cannot execute internal security RPC: check_markers_lockout
-- ============================================================================
SELECT throws_ok(
  $$ SELECT public.check_markers_lockout('11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid) $$,
  '42501',
  NULL,
  '8. Authenticated user cannot call check_markers_lockout (permission denied 42501)'
);

-- ============================================================================
-- TEST 9: Unauthorized users cannot execute internal security RPC: record_markers_auth_attempt
-- ============================================================================
SELECT throws_ok(
  $$ SELECT public.record_markers_auth_attempt('11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid, '33333333-aaaa-1111-aaaa-aaaaaaaaaaaa'::uuid, true) $$,
  '42501',
  NULL,
  '9. Authenticated user cannot call record_markers_auth_attempt (permission denied 42501)'
);

-- ============================================================================
-- TEST 10: Unauthorized users cannot execute internal security RPC: revoke_markers_session
-- ============================================================================
SELECT throws_ok(
  $$ SELECT public.revoke_markers_session('33333333-aaaa-1111-aaaa-aaaaaaaaaaaa'::uuid) $$,
  '42501',
  NULL,
  '10. Authenticated user cannot call revoke_markers_session (permission denied 42501)'
);

-- ============================================================================
-- TEST 11: Unauthorized users cannot execute internal security RPC: get_markers_session_status
-- ============================================================================
SELECT throws_ok(
  $$ SELECT public.get_markers_session_status('11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid, '33333333-aaaa-1111-aaaa-aaaaaaaaaaaa'::uuid) $$,
  '42501',
  NULL,
  '11. Authenticated user cannot call get_markers_session_status (permission denied 42501)'
);

-- ============================================================================
-- TEST 12: Anonymous role cannot execute internal security RPCs
-- ============================================================================
SET LOCAL ROLE anon;
RESET "request.jwt.claims";

SELECT throws_ok(
  $$ SELECT public.check_markers_lockout('11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid) $$,
  '42501',
  NULL,
  '12. Anonymous role cannot call check_markers_lockout (permission denied 42501)'
);

-- ============================================================================
-- TEST 13: Existing device GPS sync using service_role remains functional
-- ============================================================================
RESET ROLE;
SET LOCAL ROLE service_role;

-- service_role inserts a new location record
INSERT INTO public.rj_device_locations (
  user_id,
  device_id,
  recorded_at,
  latitude,
  longitude,
  altitude,
  satellites
) VALUES (
  '11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid,
  'test-device-alpha',
  now(),
  19.9061,
  75.3530,
  617.0,
  8
);

SELECT is(
  (SELECT count(*)::int FROM public.rj_device_locations WHERE device_id = 'test-device-alpha'),
  3,
  '13. service_role can insert device location records through GPS sync flow'
);

SELECT * FROM finish();

ROLLBACK;
