-- Run this in your Neon Postgres SQL Editor (as database owner).
-- Safe to run multiple times (idempotent).

-- 1. Enable pgvector extension
CREATE EXTENSION IF NOT EXISTS vector;

-- 2. Ensure northwind_embeddings table exists (384 dims for all-MiniLM-L6-v2-ONNX)
CREATE TABLE IF NOT EXISTS public.northwind_embeddings (
  id bigserial PRIMARY KEY,
  source_table text NOT NULL,
  source_id text NOT NULL,
  chunk_index integer NOT NULL DEFAULT 0,
  content text NOT NULL,
  embedding vector(384) NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT northwind_embeddings_source_unique UNIQUE (source_table, source_id, chunk_index)
);

-- 3. Remove any old CHECK constraint that restricted source_table to only 'products'
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.northwind_embeddings'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%source_table%'
  LOOP
    EXECUTE format('ALTER TABLE public.northwind_embeddings DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

-- 4. Allow only safe Northwind business tables (NEVER app_users)
ALTER TABLE public.northwind_embeddings
  ADD CONSTRAINT northwind_embeddings_source_table_check
  CHECK (source_table IN (
    'products',
    'categories',
    'customers',
    'suppliers',
    'employees',
    'shippers',
    'region',
    'territories',
    'us_states',
    'orders'
  ));

-- 5. Ensure fast lookup & vector similarity indexes
CREATE INDEX IF NOT EXISTS idx_northwind_embeddings_source_table
  ON public.northwind_embeddings (source_table);

CREATE INDEX IF NOT EXISTS idx_northwind_embeddings_embedding_hnsw
  ON public.northwind_embeddings
  USING hnsw (embedding vector_cosine_ops);

-- 6. Ensure mcp_app permissions (keep app_users blocked)
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.northwind_embeddings TO mcp_app;
GRANT USAGE, SELECT ON SEQUENCE public.northwind_embeddings_id_seq TO mcp_app;
REVOKE ALL ON TABLE public.app_users FROM PUBLIC, mcp_app;

-- 7. Check current indexed counts per table (run again after: npm run build && npm run index:catalog)
SELECT source_table, COUNT(*) AS rows_indexed
FROM public.northwind_embeddings
GROUP BY source_table
ORDER BY source_table;
