-- Additive migration: persist checkout privacyConsent, how_did_you_hear, attribution & lead_source on course_enrollments
ALTER TABLE "course_enrollments"
  ADD COLUMN IF NOT EXISTS "privacy_consent" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "how_did_you_hear" TEXT,
  ADD COLUMN IF NOT EXISTS "attribution" JSONB,
  ADD COLUMN IF NOT EXISTS "lead_source" TEXT;
