-- Additive migration: add course_key column & composite index to masterclass tables
ALTER TABLE "masterclass_enrollments"
  ADD COLUMN IF NOT EXISTS "course_key" TEXT NOT NULL DEFAULT 'founders-next-move';

CREATE INDEX IF NOT EXISTS "masterclass_enrollments_email_course_key_idx"
  ON "masterclass_enrollments"("email", "course_key");

ALTER TABLE "masterclass_workbook_submissions"
  ADD COLUMN IF NOT EXISTS "course_key" TEXT NOT NULL DEFAULT 'founders-next-move';

CREATE INDEX IF NOT EXISTS "masterclass_workbook_submissions_email_course_key_idx"
  ON "masterclass_workbook_submissions"("email", "course_key");

ALTER TABLE "masterclass_bookings"
  ADD COLUMN IF NOT EXISTS "course_key" TEXT NOT NULL DEFAULT 'founders-next-move';

CREATE INDEX IF NOT EXISTS "masterclass_bookings_email_course_key_idx"
  ON "masterclass_bookings"("email", "course_key");
