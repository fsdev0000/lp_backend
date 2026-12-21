-- Danielle's FPS & Strategic Conversation refinements:
-- 1. Multi-select objectives, applicant locale, manual review owner & 2-business-day SLA deadline
-- 2. Strategic Conversation follow-up tracking table

ALTER TABLE "pressure_scan_qualifications"
  ADD COLUMN IF NOT EXISTS "additional_objectives" TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS "locale" TEXT,
  ADD COLUMN IF NOT EXISTS "assigned_to" TEXT,
  ADD COLUMN IF NOT EXISTS "response_due_at" TIMESTAMP(3);

CREATE TABLE IF NOT EXISTS "strategic_conversation_requests" (
  "id" TEXT NOT NULL,
  "ghl_contact_id" TEXT,
  "ghl_task_id" TEXT,
  "first_name" TEXT NOT NULL,
  "last_name" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "phone" TEXT,
  "company" TEXT NOT NULL,
  "role" TEXT NOT NULL,
  "preferred_contact_method" TEXT,
  "message" TEXT NOT NULL,
  "locale" TEXT,
  "assigned_to" TEXT NOT NULL,
  "response_due_at" TIMESTAMP(3) NOT NULL,
  "follow_up_status" TEXT NOT NULL DEFAULT 'PENDING',
  "responded_at" TIMESTAMP(3),
  "follow_up_notes" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "strategic_conversation_requests_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "strategic_conversation_requests_email_idx"
  ON "strategic_conversation_requests"("email");

CREATE INDEX IF NOT EXISTS "strategic_conversation_requests_follow_up_status_response_d_idx"
  ON "strategic_conversation_requests"("follow_up_status", "response_due_at");

CREATE INDEX IF NOT EXISTS "strategic_conversation_requests_assigned_to_idx"
  ON "strategic_conversation_requests"("assigned_to");
