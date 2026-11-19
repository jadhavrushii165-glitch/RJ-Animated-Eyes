-- RJ Device Enrollment Migration
-- Implements atomic enrollment RPC for physical ESP32 RJ device.
-- Allows exchanging a one-time setup secret for a permanent device bearer token.

create or replace function public.enroll_rj_device(
  p_mac text,
  p_device_id text,
  p_setup_secret_hash text,
  p_device_token_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_claim public.rj_device_claims%rowtype;
  v_existing_device public.rj_devices%rowtype;
  v_existing_owner_device public.rj_devices%rowtype;
begin
  -- Validate parameter formats
  if p_mac is null or p_mac !~ '^([0-9A-F]{2}:){5}[0-9A-F]{2}$' then
    raise exception 'INVALID_MAC_FORMAT';
  end if;

  if p_device_id is null or p_device_id !~ '^[A-Za-z0-9-]{1,64}$' then
    raise exception 'INVALID_DEVICE_ID_FORMAT';
  end if;

  if p_setup_secret_hash is null or p_setup_secret_hash !~ '^[0-9a-fA-F]{64}$' then
    raise exception 'INVALID_SECRET_HASH_FORMAT';
  end if;

  if p_device_token_hash is null or p_device_token_hash !~ '^[0-9a-fA-F]{64}$' then
    raise exception 'INVALID_TOKEN_HASH_FORMAT';
  end if;

  -- Atomically lock the claim row for this MAC address if it exists
  select * into v_claim
  from public.rj_device_claims
  where mac_address = p_mac
  for update;

  if not found then
    raise exception 'CLAIM_NOT_FOUND';
  end if;

  -- Check if claim has expired
  if v_claim.expires_at <= now() then
    -- Clean up the expired claim
    delete from public.rj_device_claims
    where mac_address = p_mac;
    raise exception 'CLAIM_EXPIRED';
  end if;

  -- Verify setup secret hash matches
  if lower(v_claim.password_hash) <> lower(p_setup_secret_hash) then
    raise exception 'INVALID_SECRET';
  end if;

  -- Verify Device ID matches the claim
  if v_claim.device_id <> p_device_id then
    raise exception 'DEVICE_ID_MISMATCH';
  end if;

  -- Check if MAC is already registered to a different owner
  select * into v_existing_device
  from public.rj_devices
  where mac_address = p_mac;

  if found and v_existing_device.user_id <> v_claim.owner_id then
    raise exception 'DEVICE_ALREADY_REGISTERED';
  end if;

  -- Check if device_id is already in use by a different owner
  if exists (
    select 1 from public.rj_devices
    where device_id = p_device_id and user_id <> v_claim.owner_id
  ) then
    raise exception 'DEVICE_ID_ALREADY_IN_USE';
  end if;

  -- Check if device_token_hash is already in use by a different owner
  if exists (
    select 1 from public.rj_devices
    where device_token_hash = lower(p_device_token_hash) and user_id <> v_claim.owner_id
  ) then
    raise exception 'TOKEN_HASH_ALREADY_IN_USE';
  end if;

  -- Check and lock existing device row for this owner if one exists
  select * into v_existing_owner_device
  from public.rj_devices
  where user_id = v_claim.owner_id
  for update;

  if found then
    -- Existing active device cannot be replaced
    if v_existing_owner_device.status = 'active' then
      raise exception 'OWNER_ALREADY_HAS_ACTIVE_DEVICE';
    end if;

    -- Existing revoked device cannot be reactivated through enrollment
    if v_existing_owner_device.status = 'revoked' then
      raise exception 'OWNER_DEVICE_REVOKED';
    end if;

    -- Any row with a non-NULL MAC cannot be replaced, even if pending
    if v_existing_owner_device.mac_address is not null then
      raise exception 'OWNER_ALREADY_HAS_REGISTERED_DEVICE';
    end if;

    -- Permit update only when BOTH status = 'pending' AND mac_address IS NULL (legacy row)
    if v_existing_owner_device.status = 'pending' and v_existing_owner_device.mac_address is null then
      update public.rj_devices
      set
        device_id = p_device_id,
        mac_address = p_mac,
        device_token_hash = lower(p_device_token_hash),
        status = 'active',
        registered_at = now(),
        last_seen_at = now()
      where user_id = v_claim.owner_id;
    else
      raise exception 'INVALID_OWNER_DEVICE_STATE';
    end if;
  else
    -- First enrollment: no existing device row exists for this owner
    insert into public.rj_devices (
      user_id,
      device_id,
      mac_address,
      device_token_hash,
      status,
      registered_at,
      last_seen_at
    )
    values (
      v_claim.owner_id,
      p_device_id,
      p_mac,
      lower(p_device_token_hash),
      'active',
      now(),
      now()
    );
  end if;

  -- Atomically consume/delete the one-time claim
  delete from public.rj_device_claims
  where mac_address = p_mac;

  return jsonb_build_object(
    'success', true,
    'owner_id', v_claim.owner_id,
    'device_id', p_device_id,
    'mac_address', p_mac,
    'status', 'active'
  );
end;
$$;

revoke all on function public.enroll_rj_device(text, text, text, text) from public;
revoke all on function public.enroll_rj_device(text, text, text, text) from anon, authenticated;
grant execute on function public.enroll_rj_device(text, text, text, text) to service_role;
