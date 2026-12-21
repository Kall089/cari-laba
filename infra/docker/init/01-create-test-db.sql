-- Idempotent bootstrap for isolated disposable integration test database.
-- Executed automatically by official postgres:16-alpine entrypoint on fresh volume initialization.
-- Never drop or mutate the development database (carilaba).
SELECT 'CREATE DATABASE carilaba_test'
WHERE NOT EXISTS (
  SELECT FROM pg_database WHERE datname = 'carilaba_test'
)\gexec
