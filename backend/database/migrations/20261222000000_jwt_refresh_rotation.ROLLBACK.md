# Rollback: 20261222000000_jwt_refresh_rotation

## What this migration does

Adds `family_id`, `used_at` and `revoked_at` to the `refresh_tokens` table so
rotated refresh tokens can be grouped into a family and reuse of a rotated
token can revoke the entire family. It also indexes `family_id`.

## Rollback procedure

Run `down(prisma)` from this migration file. That drops:

1. The `idx_refresh_tokens_family_id` index.
2. The `revoked_at`, `used_at` and `family_id` columns on `refresh_tokens`.

> **Warning:** dropping `family_id`, `used_at` and `revoked_at` removes token
> family/reuse-detection metadata. Existing token families will no longer be
> tracked. Take a full database backup before rolling back in production.

## Steps

```bash
# 1. Back up the database
pg_dump $DATABASE_URL > backup_before_rollback_jwt_refresh.sql

# 2. Run the rollback
node backend/database/migrations/migrate.js down 20261222000000_jwt_refresh_rotation
```
