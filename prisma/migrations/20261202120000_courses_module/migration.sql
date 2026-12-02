-- Founder-Led Courses Module: 10 Exclusive Tables (Zero Cross-Module FKs)
-- Additive and idempotent: safe to run via `prisma migrate deploy` on the shared database.

CREATE TABLE IF NOT EXISTS "courses" (
  "id" TEXT NOT NULL,
  "workspace_id" TEXT NOT NULL DEFAULT 'leaders_performance',
  "slug" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "subtitle" TEXT,
  "description" TEXT NOT NULL,
  "thumbnail_storage_key" TEXT,
  "cover_storage_key" TEXT,
  "price_minor" INTEGER NOT NULL DEFAULT 0,
  "currency" TEXT NOT NULL DEFAULT 'usd',
  "access_type" TEXT NOT NULL DEFAULT 'PAID',
  "access_duration_days" INTEGER,
  "stripe_product_id" TEXT,
  "stripe_price_id_test" TEXT,
  "stripe_price_id_live" TEXT,
  "status" TEXT NOT NULL DEFAULT 'DRAFT',
  "visibility" TEXT NOT NULL DEFAULT 'PUBLIC',
  "published_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "courses_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "course_sections" (
  "id" TEXT NOT NULL,
  "course_id" TEXT NOT NULL,
  "section_key" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT,
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "is_published" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "course_sections_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "course_videos" (
  "id" TEXT NOT NULL,
  "section_id" TEXT NOT NULL,
  "course_id" TEXT NOT NULL,
  "video_key" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT,
  "video_provider" TEXT NOT NULL DEFAULT 'supabase',
  "provider_video_ref" TEXT NOT NULL,
  "thumbnail_storage_key" TEXT,
  "duration_seconds" INTEGER NOT NULL DEFAULT 0,
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "is_preview" BOOLEAN NOT NULL DEFAULT false,
  "is_published" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "course_videos_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "course_resources" (
  "id" TEXT NOT NULL,
  "course_id" TEXT NOT NULL,
  "video_id" TEXT,
  "title" TEXT NOT NULL,
  "resource_type" TEXT NOT NULL DEFAULT 'PDF',
  "storage_key" TEXT,
  "external_url" TEXT,
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "course_resources_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "course_enrollments" (
  "id" TEXT NOT NULL,
  "course_id" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "full_name" TEXT,
  "company" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "source" TEXT NOT NULL DEFAULT 'STRIPE',
  "access_granted" BOOLEAN NOT NULL DEFAULT false,
  "granted_by_staff_id" TEXT,
  "enrolled_at" TIMESTAMP(3),
  "expires_at" TIMESTAMP(3),
  "revoked_at" TIMESTAMP(3),
  "revoked_reason" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "course_enrollments_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "course_payments" (
  "id" TEXT NOT NULL,
  "enrollment_id" TEXT NOT NULL,
  "course_id" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "provider" TEXT NOT NULL DEFAULT 'stripe',
  "environment" TEXT NOT NULL DEFAULT 'production',
  "provider_session_id" TEXT NOT NULL,
  "provider_payment_intent_id" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "amount_minor" INTEGER NOT NULL DEFAULT 0,
  "amount_refunded_minor" INTEGER NOT NULL DEFAULT 0,
  "currency" TEXT NOT NULL DEFAULT 'usd',
  "livemode" BOOLEAN NOT NULL DEFAULT false,
  "paid_at" TIMESTAMP(3),
  "refunded_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "course_payments_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "course_progress" (
  "id" TEXT NOT NULL,
  "enrollment_id" TEXT NOT NULL,
  "course_id" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "last_video_id" TEXT,
  "completed_videos_count" INTEGER NOT NULL DEFAULT 0,
  "total_videos_count" INTEGER NOT NULL DEFAULT 0,
  "completion_percent" INTEGER NOT NULL DEFAULT 0,
  "last_accessed_at" TIMESTAMP(3),
  "completed_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "course_progress_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "course_video_progress" (
  "id" TEXT NOT NULL,
  "enrollment_id" TEXT NOT NULL,
  "video_id" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'NOT_STARTED',
  "last_position_seconds" INTEGER NOT NULL DEFAULT 0,
  "completed_at" TIMESTAMP(3),
  "last_accessed_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "course_video_progress_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "course_otp_verifications" (
  "id" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "code_hash" TEXT NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "attempt_count" INTEGER NOT NULL DEFAULT 0,
  "max_attempts" INTEGER NOT NULL DEFAULT 5,
  "consumed_at" TIMESTAMP(3),
  "requested_ip_hash" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "course_otp_verifications_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "course_sessions" (
  "id" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "token_hash" TEXT NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "revoked_at" TIMESTAMP(3),
  "revoked_reason" TEXT,
  "ip_hash" TEXT,
  "user_agent_hash" TEXT,
  "last_seen_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "course_sessions_pkey" PRIMARY KEY ("id")
);

-- Unique Indexes
CREATE UNIQUE INDEX IF NOT EXISTS "courses_slug_key" ON "courses"("slug");
CREATE UNIQUE INDEX IF NOT EXISTS "course_sections_course_id_section_key_key" ON "course_sections"("course_id", "section_key");
CREATE UNIQUE INDEX IF NOT EXISTS "course_videos_course_id_video_key_key" ON "course_videos"("course_id", "video_key");
CREATE UNIQUE INDEX IF NOT EXISTS "course_enrollments_course_id_email_key" ON "course_enrollments"("course_id", "email");
CREATE UNIQUE INDEX IF NOT EXISTS "course_payments_provider_session_id_key" ON "course_payments"("provider_session_id");
CREATE UNIQUE INDEX IF NOT EXISTS "course_progress_enrollment_id_key" ON "course_progress"("enrollment_id");
CREATE UNIQUE INDEX IF NOT EXISTS "course_video_progress_enrollment_id_video_id_key" ON "course_video_progress"("enrollment_id", "video_id");
CREATE UNIQUE INDEX IF NOT EXISTS "course_sessions_token_hash_key" ON "course_sessions"("token_hash");

-- Lookup Indexes
CREATE INDEX IF NOT EXISTS "courses_workspace_id_status_visibility_idx" ON "courses"("workspace_id", "status", "visibility");
CREATE INDEX IF NOT EXISTS "course_sections_course_id_sort_order_idx" ON "course_sections"("course_id", "sort_order");
CREATE INDEX IF NOT EXISTS "course_videos_section_id_sort_order_idx" ON "course_videos"("section_id", "sort_order");
CREATE INDEX IF NOT EXISTS "course_resources_course_id_sort_order_idx" ON "course_resources"("course_id", "sort_order");
CREATE INDEX IF NOT EXISTS "course_enrollments_email_status_idx" ON "course_enrollments"("email", "status");
CREATE INDEX IF NOT EXISTS "course_payments_provider_payment_intent_id_idx" ON "course_payments"("provider_payment_intent_id");
CREATE INDEX IF NOT EXISTS "course_payments_enrollment_id_status_idx" ON "course_payments"("enrollment_id", "status");
CREATE INDEX IF NOT EXISTS "course_progress_email_course_id_idx" ON "course_progress"("email", "course_id");
CREATE INDEX IF NOT EXISTS "course_otp_verifications_email_created_at_idx" ON "course_otp_verifications"("email", "created_at");
CREATE INDEX IF NOT EXISTS "course_otp_verifications_expires_at_idx" ON "course_otp_verifications"("expires_at");
CREATE INDEX IF NOT EXISTS "course_sessions_email_expires_at_idx" ON "course_sessions"("email", "expires_at");

-- Guarded Foreign Keys
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'course_sections_course_id_fkey') THEN
    ALTER TABLE "course_sections" ADD CONSTRAINT "course_sections_course_id_fkey"
      FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'course_videos_section_id_fkey') THEN
    ALTER TABLE "course_videos" ADD CONSTRAINT "course_videos_section_id_fkey"
      FOREIGN KEY ("section_id") REFERENCES "course_sections"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'course_videos_course_id_fkey') THEN
    ALTER TABLE "course_videos" ADD CONSTRAINT "course_videos_course_id_fkey"
      FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'course_resources_course_id_fkey') THEN
    ALTER TABLE "course_resources" ADD CONSTRAINT "course_resources_course_id_fkey"
      FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'course_resources_video_id_fkey') THEN
    ALTER TABLE "course_resources" ADD CONSTRAINT "course_resources_video_id_fkey"
      FOREIGN KEY ("video_id") REFERENCES "course_videos"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'course_enrollments_course_id_fkey') THEN
    ALTER TABLE "course_enrollments" ADD CONSTRAINT "course_enrollments_course_id_fkey"
      FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'course_payments_enrollment_id_fkey') THEN
    ALTER TABLE "course_payments" ADD CONSTRAINT "course_payments_enrollment_id_fkey"
      FOREIGN KEY ("enrollment_id") REFERENCES "course_enrollments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'course_payments_course_id_fkey') THEN
    ALTER TABLE "course_payments" ADD CONSTRAINT "course_payments_course_id_fkey"
      FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'course_progress_enrollment_id_fkey') THEN
    ALTER TABLE "course_progress" ADD CONSTRAINT "course_progress_enrollment_id_fkey"
      FOREIGN KEY ("enrollment_id") REFERENCES "course_enrollments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'course_progress_course_id_fkey') THEN
    ALTER TABLE "course_progress" ADD CONSTRAINT "course_progress_course_id_fkey"
      FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'course_progress_last_video_id_fkey') THEN
    ALTER TABLE "course_progress" ADD CONSTRAINT "course_progress_last_video_id_fkey"
      FOREIGN KEY ("last_video_id") REFERENCES "course_videos"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'course_video_progress_enrollment_id_fkey') THEN
    ALTER TABLE "course_video_progress" ADD CONSTRAINT "course_video_progress_enrollment_id_fkey"
      FOREIGN KEY ("enrollment_id") REFERENCES "course_enrollments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'course_video_progress_video_id_fkey') THEN
    ALTER TABLE "course_video_progress" ADD CONSTRAINT "course_video_progress_video_id_fkey"
      FOREIGN KEY ("video_id") REFERENCES "course_videos"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
