CREATE TABLE worker_rate_limits (
  bucket text PRIMARY KEY CHECK (bucket ~ '^[0-9a-f]{64}$'),
  hit_expiries timestamptz[] NOT NULL,
  window_expires_at timestamptz NOT NULL,
  blocked_until timestamptz,
  expires_at timestamptz NOT NULL
);

CREATE INDEX worker_rate_limits_expiry_idx ON worker_rate_limits (expires_at);

CREATE FUNCTION consume_worker_rate_limit(p_bucket text, p_limit integer)
RETURNS TABLE (total_hits integer, reset_seconds integer, blocked boolean, retry_seconds integer)
LANGUAGE plpgsql AS $$
DECLARE
  current_bucket worker_rate_limits%ROWTYPE;
  checked_at timestamptz;
BEGIN
  IF p_limit NOT IN (15, 120) OR p_limit IS NULL THEN
    RAISE EXCEPTION 'Invalid Worker rate limit';
  END IF;

  INSERT INTO worker_rate_limits (bucket, hit_expiries, window_expires_at, expires_at)
  VALUES (p_bucket, '{}', clock_timestamp() + interval '60 seconds', clock_timestamp() + interval '60 seconds')
  ON CONFLICT (bucket) DO UPDATE SET bucket = EXCLUDED.bucket
  RETURNING * INTO current_bucket;
  checked_at := clock_timestamp();

  IF current_bucket.blocked_until <= checked_at THEN
    current_bucket.blocked_until := NULL;
    current_bucket.hit_expiries := '{}';
  END IF;

  SELECT COALESCE(array_agg(expiry ORDER BY expiry), '{}'::timestamptz[])
  INTO current_bucket.hit_expiries
  FROM unnest(current_bucket.hit_expiries) AS expiry WHERE expiry > checked_at;

  IF current_bucket.window_expires_at <= checked_at THEN
    current_bucket.window_expires_at := checked_at + interval '60 seconds';
  END IF;

  IF current_bucket.blocked_until IS NULL THEN
    current_bucket.hit_expiries := array_append(current_bucket.hit_expiries, checked_at + interval '60 seconds');
    IF cardinality(current_bucket.hit_expiries) > p_limit THEN
      current_bucket.blocked_until := checked_at + interval '60 seconds';
    END IF;
  END IF;

  UPDATE worker_rate_limits SET
    hit_expiries = current_bucket.hit_expiries,
    window_expires_at = current_bucket.window_expires_at,
    blocked_until = current_bucket.blocked_until,
    expires_at = GREATEST(current_bucket.window_expires_at, current_bucket.blocked_until,
      current_bucket.hit_expiries[cardinality(current_bucket.hit_expiries)])
  WHERE bucket = p_bucket;

  RETURN QUERY SELECT cardinality(current_bucket.hit_expiries),
    GREATEST(1, ceil(extract(epoch FROM current_bucket.window_expires_at - checked_at))::integer),
    current_bucket.blocked_until IS NOT NULL,
    CASE WHEN current_bucket.blocked_until IS NULL THEN 0
      ELSE GREATEST(1, ceil(extract(epoch FROM current_bucket.blocked_until - checked_at))::integer) END;
END;
$$;
