/**
 * Migration: JWT refresh token rotation family tracking and reuse detection
 *
 * Adds family_id, used_at and revoked_at to refresh_tokens so rotated tokens
 * can be grouped and a reused token can revoke the whole family.
 */

export async function up(prisma) {
  await prisma.$executeRawUnsafe(`
    ALTER TABLE refresh_tokens
      ADD COLUMN IF NOT EXISTS family_id TEXT,
      ADD COLUMN IF NOT EXISTS used_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
  `);

  await prisma.$executeRawUnsafe(`
    UPDATE refresh_tokens
    SET family_id = gen_random_uuid()::text
    WHERE family_id IS NULL;
  `);

  await prisma.$executeRawUnsafe(`
    ALTER TABLE refresh_tokens
      ALTER COLUMN family_id SET DEFAULT gen_random_uuid()::text,
      ALTER COLUMN family_id SET NOT NULL;
  `);

  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_refresh_tokens_family_id ON refresh_tokens(family_id);
  `);
}

export async function down(prisma) {
  await prisma.$executeRawUnsafe(`
    DROP INDEX IF EXISTS idx_refresh_tokens_family_id
  `);

  await prisma.$executeRawUnsafe(`
    ALTER TABLE refresh_tokens
      DROP COLUMN IF EXISTS revoked_at,
      DROP COLUMN IF EXISTS used_at,
      DROP COLUMN IF EXISTS family_id
  `);
}
