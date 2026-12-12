-- Founder Pressure Scan V1.1: Qualification, Diagnostic Intelligence & Approval-Gated Communications
-- Non-destructive, idempotent migration. All existing pre-V1.1 scans default to qualification_status = 'LEGACY'.

ALTER TABLE "public"."pressure_scan_submissions"
  ADD COLUMN IF NOT EXISTS "qualification_id" TEXT,
  ADD COLUMN IF NOT EXISTS "qualification_status" TEXT NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN IF NOT EXISTS "advisor_intelligence" JSONB,
  ADD COLUMN IF NOT EXISTS "session_preparation" JSONB;

CREATE INDEX IF NOT EXISTS "pressure_scan_submissions_qualification_status_idx"
  ON "public"."pressure_scan_submissions"("qualification_status");

CREATE TABLE IF NOT EXISTS "public"."pressure_scan_qualifications" (
  "id" TEXT NOT NULL,
  "email" TEXT,
  "full_name" TEXT,
  "company_name" TEXT,
  "founder_role" TEXT NOT NULL,
  "employee_band" TEXT NOT NULL,
  "uses_external_contractors" BOOLEAN NOT NULL DEFAULT false,
  "contractor_details" TEXT,
  "revenue_band_eur" TEXT NOT NULL,
  "original_currency" TEXT NOT NULL DEFAULT 'EUR',
  "original_revenue_band" TEXT,
  "leadership_count" TEXT NOT NULL,
  "delegation_yes_no" TEXT NOT NULL,
  "primary_objective" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "rule_version" TEXT NOT NULL,
  "outcome_reason" TEXT NOT NULL,
  "is_priority" BOOLEAN NOT NULL DEFAULT false,
  "override_history" JSONB,
  "submission_id" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "pressure_scan_qualifications_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "pressure_scan_qualifications_email_idx"
  ON "public"."pressure_scan_qualifications"("email");
CREATE INDEX IF NOT EXISTS "pressure_scan_qualifications_status_idx"
  ON "public"."pressure_scan_qualifications"("status");
CREATE INDEX IF NOT EXISTS "pressure_scan_qualifications_is_priority_idx"
  ON "public"."pressure_scan_qualifications"("is_priority");
CREATE INDEX IF NOT EXISTS "pressure_scan_qualifications_created_at_idx"
  ON "public"."pressure_scan_qualifications"("created_at");

ALTER TABLE "public"."scheduled_emails"
  ADD COLUMN IF NOT EXISTS "requires_approval" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "content_version" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "approved_content_hash" TEXT,
  ADD COLUMN IF NOT EXISTS "approved_by" TEXT,
  ADD COLUMN IF NOT EXISTS "approved_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "needs_urgent_review" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "validity_check_needed" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "audit_log" JSONB;
