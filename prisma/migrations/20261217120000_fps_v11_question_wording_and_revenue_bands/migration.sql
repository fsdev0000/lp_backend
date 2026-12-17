-- FPS V1.1 Final Refinement:
-- 1. Update English wording of Questions 2 and 6–10 (preserving order, domain, scoring, and weighting)
UPDATE "Question"
SET "text" = 'How often does day-to-day work slow down or stop when you are unavailable or focused elsewhere?'
WHERE "order" = 1 AND "domain" = 'Founder Involvement';

UPDATE "Question"
SET "text" = 'How often do you need to intervene personally to keep work on schedule?'
WHERE "order" = 5 AND "domain" = 'Execution Rhythm';

UPDATE "Question"
SET "text" = 'How often do leaders wait for your direction before acting on problems where the next step is unclear?'
WHERE "order" = 6 AND "domain" = 'Leadership Ownership';

UPDATE "Question"
SET "text" = 'How often do leaders pass responsibility for important outcomes back to you instead of resolving issues themselves?'
WHERE "order" = 7 AND "domain" = 'Leadership Ownership';

UPDATE "Question"
SET "text" = 'How often do unexpected operational problems disrupt the normal rhythm of your organisation?'
WHERE "order" = 8 AND "domain" = 'Operational Resilience';

UPDATE "Question"
SET "text" = 'How often does performance decline when you or key team members are under sustained pressure?'
WHERE "order" = 9 AND "domain" = 'Operational Resilience';

-- 2. Align revenueBands SystemConfig with the 6 FPS V1.1 eligibility bands
INSERT INTO "SystemConfig" ("key", "value", "updatedAt")
VALUES (
  'revenueBands',
  '["Under €1 million","€1–5 million","€5–10 million","€10–25 million","€25–50 million","Over €50 million"]',
  NOW()
)
ON CONFLICT ("key") DO UPDATE
SET "value" = EXCLUDED."value",
    "updatedAt" = NOW();
