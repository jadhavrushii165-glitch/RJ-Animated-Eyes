-- Migration: Harden rj_devices table privileges
-- Revoke inherited table-level UPDATE from authenticated and anon
-- Preserve column-level UPDATE on desired_auto_record for authenticated

-- Revoke inherited table-level UPDATE privileges
revoke update on public.rj_devices from authenticated;
revoke update on public.rj_devices from anon;

-- Explicitly preserve column-level UPDATE privilege on desired_auto_record for authenticated
grant update (desired_auto_record) on public.rj_devices to authenticated;
