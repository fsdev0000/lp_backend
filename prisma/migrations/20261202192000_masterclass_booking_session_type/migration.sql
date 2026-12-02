-- Additive migration: add session_type column to masterclass_bookings
ALTER TABLE "masterclass_bookings"
  ADD COLUMN IF NOT EXISTS "session_type" TEXT NOT NULL DEFAULT 'masterclass_review';
