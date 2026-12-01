-- PostgreSQL objects expected by the shared migrations. Private bytes and their
-- catalog entry commit together, including on interrupted uploads or retries.
CREATE SCHEMA storage;
CREATE TABLE storage.buckets (
  id text PRIMARY KEY,
  name text NOT NULL,
  public boolean NOT NULL DEFAULT false,
  file_size_limit bigint NOT NULL,
  allowed_mime_types text[]
);
CREATE TABLE storage.objects (
  bucket_id text NOT NULL REFERENCES storage.buckets(id),
  name text COLLATE "C" NOT NULL,
  content_type text NOT NULL,
  content bytea NOT NULL,
  byte_size int GENERATED ALWAYS AS (octet_length(content)) STORED,
  PRIMARY KEY (bucket_id, name)
);
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;
GRANT SELECT ON storage.buckets TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO service_role;
