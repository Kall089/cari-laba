-- CORE-06 additive migration: align price_recommendations.expires_at with DATABASE_SCHEMA.md §6.10
-- so recommendation expiry remains nullable unless an explicit expiry policy is configured.
ALTER TABLE "price_recommendations"
    ALTER COLUMN "expires_at" DROP NOT NULL;
