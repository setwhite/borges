-- A NULL snapshot keeps synchronous and pre-migration jobs out of the queue.
-- The staging marker must survive a concurrent document deletion: never infer
-- "not yet indexed" from a foreign key with ON DELETE SET NULL.
ALTER TABLE ingestion_jobs
  ADD COLUMN snapshot jsonb,
  ADD COLUMN staged_document_id uuid,
  ADD COLUMN attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN lease_until timestamptz;
--> statement-breakpoint
CREATE INDEX ingestion_jobs_queue_idx ON ingestion_jobs (tenant_id, created_at, id)
  WHERE snapshot IS NOT NULL;
