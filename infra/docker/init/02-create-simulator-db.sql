-- Idempotent bootstrap for dedicated isolated Marketplace Simulator databases (DG-4.1).
-- Executed automatically by official postgres:16-alpine entrypoint on fresh volume initialization.
-- Never drop, reset, or mutate the CariLaba application databases (carilaba / carilaba_test).
SELECT 'CREATE DATABASE carilaba_simulator'
WHERE NOT EXISTS (
  SELECT FROM pg_database WHERE datname = 'carilaba_simulator'
)\gexec

SELECT 'CREATE DATABASE carilaba_simulator_test'
WHERE NOT EXISTS (
  SELECT FROM pg_database WHERE datname = 'carilaba_simulator_test'
)\gexec
