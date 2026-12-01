-- Stripe webhook dedupe (N8): one row per event, claimed before processing; processed_at is set when it succeeded.
CREATE TABLE IF NOT EXISTS "stripe_events" (
    "event_id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMP(3),

    CONSTRAINT "stripe_events_pkey" PRIMARY KEY ("event_id")
);
