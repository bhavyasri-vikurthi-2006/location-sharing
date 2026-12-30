/*
  LIVE LOCATION PROTOTYPE - SUPABASE DATABASE
  --------------------------------------------
  Run this complete file in Supabase -> SQL Editor.

  This setup uses:
  - A random sharing code for viewers.
  - A separate secret held by the sender's browser.
  - A SHA-256 hash of the sender secret in the database.
  - RPC functions so browsers cannot directly read or edit the table.

  This is a learning prototype, not a production-grade tracking service.
*/

-- Enable pgcrypto for SHA-256 hashing.
create extension if not exists pgcrypto with schema extensions;

-- Store one row for each sharing session.
create table if not exists public.location_sessions (
  share_code text primary key,
  owner_secret_hash text not null,
  session_label text not null default 'Shared location',
  latitude double precision,
  longitude double precision,
  accuracy_m double precision,
  updated_at timestamptz,
  is_sharing boolean not null default true,
  created_at timestamptz not null default now()
);

-- Do not allow browser clients to access the table directly.
alter table public.location_sessions enable row level security;
revoke all on table public.location_sessions from public, anon, authenticated;

-- Create a new session.
create or replace function public.create_location_session(
  p_share_code text,
  p_owner_secret text,
  p_label text default 'Shared location'
)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if p_share_code is null
     or upper(p_share_code) !~ '^[A-Z0-9]{10}$'
     or p_owner_secret is null
     or length(p_owner_secret) < 40 then
    raise exception 'Invalid session credentials';
  end if;

  insert into public.location_sessions (
    share_code,
    owner_secret_hash,
    session_label
  )
  values (
    upper(p_share_code),
    encode(extensions.digest(p_owner_secret, 'sha256'), 'hex'),
    left(coalesce(nullif(btrim(p_label), ''), 'Shared location'), 40)
  );

  return true;
end;
$$;

-- Update GPS coordinates. Only the browser holding the owner secret can do this.
create or replace function public.update_shared_location(
  p_share_code text,
  p_owner_secret text,
  p_latitude double precision,
  p_longitude double precision,
  p_accuracy double precision
)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if p_share_code is null or p_owner_secret is null then
    raise exception 'Invalid session credentials';
  end if;

  if p_latitude is null or p_longitude is null
     or p_latitude < -90 or p_latitude > 90
     or p_longitude < -180 or p_longitude > 180 then
    raise exception 'Invalid GPS coordinates';
  end if;

  update public.location_sessions
  set
    latitude = p_latitude,
    longitude = p_longitude,
    accuracy_m = case
      when p_accuracy is null
        or p_accuracy = 'NaN'::double precision
        or p_accuracy = 'Infinity'::double precision
        or p_accuracy = '-Infinity'::double precision
        then null
      else greatest(p_accuracy, 0)
    end,
    updated_at = now()
  where share_code = upper(p_share_code)
    and owner_secret_hash = encode(extensions.digest(p_owner_secret, 'sha256'), 'hex')
    and is_sharing = true
    and created_at > now() - interval '24 hours';

  if not found then
    raise exception 'Session not found or sharing has stopped';
  end if;

  return true;
end;
$$;

-- Return the current location for a valid active sharing code.
create or replace function public.get_shared_location(p_share_code text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'label', session_label,
    'latitude', latitude,
    'longitude', longitude,
    'accuracy_m', accuracy_m,
    'updated_at', updated_at,
    'is_sharing', is_sharing
  )
  from public.location_sessions
  where share_code = upper(p_share_code)
    and is_sharing = true
    and created_at > now() - interval '24 hours'
  limit 1;
$$;

-- End the session. Only the sender holding the owner secret can stop it.
create or replace function public.stop_location_session(
  p_share_code text,
  p_owner_secret text
)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if p_share_code is null or p_owner_secret is null then
    raise exception 'Invalid session credentials';
  end if;

  update public.location_sessions
  set is_sharing = false
  where share_code = upper(p_share_code)
    and owner_secret_hash = encode(extensions.digest(p_owner_secret, 'sha256'), 'hex');

  if not found then
    raise exception 'Session not found or invalid sender credentials';
  end if;

  return true;
end;
$$;

-- Restrict execution of these functions to the intended client roles.
revoke all on function public.create_location_session(text, text, text) from public;
revoke all on function public.update_shared_location(text, text, double precision, double precision, double precision) from public;
revoke all on function public.get_shared_location(text) from public;
revoke all on function public.stop_location_session(text, text) from public;

grant execute on function public.create_location_session(text, text, text) to anon, authenticated;
grant execute on function public.update_shared_location(text, text, double precision, double precision, double precision) to anon, authenticated;
grant execute on function public.get_shared_location(text) to anon, authenticated;
grant execute on function public.stop_location_session(text, text) to anon, authenticated;

-- Optional cleanup. Run manually or schedule it periodically.
-- This removes old sessions, including stopped sessions.
-- create index if not exists idx_location_sessions_created_at on public.location_sessions (created_at);
-- delete from public.location_sessions where created_at < now() - interval '1 day';
