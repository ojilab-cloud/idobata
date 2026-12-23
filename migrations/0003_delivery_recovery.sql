-- Queue duplicates must respect retry_at_ms even during a recovery reservation.
ALTER TABLE deliveries ADD COLUMN retry_at_ms INTEGER;
ALTER TABLE deliveries ADD COLUMN recovery_at_ms INTEGER NOT NULL DEFAULT 0;
UPDATE deliveries SET recovery_at_ms = CASE status
  WHEN 'delivering' THEN lease_expires_at_ms
  WHEN 'queued' THEN updated_at_ms + 300000
  ELSE updated_at_ms END;
CREATE INDEX deliveries_recovery_idx ON deliveries(recovery_at_ms, id)
  WHERE status IN ('pending','queued','delivering','retrying');
