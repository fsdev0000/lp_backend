import { z } from 'zod';

const emailSchema = z.string().trim().toLowerCase().max(254).email('Please enter a valid email address.');
const optionalEmailSchema = z.preprocess(
  (v) => (v === null || (typeof v === 'string' && v.trim() === '') ? undefined : v),
  emailSchema.optional()
);
const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(2)
  .max(100)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must contain lowercase letters, numbers, and hyphens only.');

export const RequestOtpSchema = z.object({
  email: emailSchema,
});

export const VerifyOtpSchema = z.object({
  email: emailSchema,
  code: z.string().trim().regex(/^\d{6}$/, 'Verification code must be exactly 6 digits.'),
});

export const CreateCheckoutSchema = z.object({
  email: optionalEmailSchema,
  fullName: z.string().trim().min(1).max(200).optional(),
  company: z.string().trim().max(200).optional(),
  locale: z.enum(['en', 'nl']).optional().default('en'),
  privacyConsent: z.boolean().optional().default(true),
  how_did_you_hear: z.string().trim().max(200).optional(),
  how_did_you_hear_other: z.string().trim().max(300).optional(),
  attribution: z.record(z.string(), z.unknown()).optional().default({}),
  source: z.string().trim().max(200).optional(),
  returnUrl: z.string().trim().max(500).optional(),
});

export const UpdateVideoProgressSchema = z.object({
  positionSeconds: z.number().int().min(0).max(86400),
});

export const CreateCourseSchema = z.object({
  workspaceId: z.enum(['leaders_performance', 'lionel_eersteling']).default('leaders_performance'),
  slug: slugSchema,
  title: z.string().trim().min(2).max(200),
  subtitle: z.string().trim().max(300).nullable().optional(),
  description: z.string().trim().min(1).max(5000),
  thumbnailStorageKey: z.string().trim().max(500).nullable().optional(),
  coverStorageKey: z.string().trim().max(500).nullable().optional(),
  priceMinor: z.number().int().min(0).max(10_000_000),
  currency: z.string().trim().toLowerCase().length(3).default('usd'),
  accessType: z.enum(['PAID', 'FREE']).default('PAID'),
  accessDurationDays: z.number().int().positive().max(3650).nullable().optional(),
  stripeProductId: z.string().trim().max(200).nullable().optional(),
  stripePriceIdTest: z.string().trim().max(200).nullable().optional(),
  stripePriceIdLive: z.string().trim().max(200).nullable().optional(),
  visibility: z.enum(['PUBLIC', 'UNLISTED', 'PRIVATE']).default('PUBLIC'),
});

export const UpdateCourseSchema = CreateCourseSchema.omit({ slug: true, workspaceId: true }).partial();

export const CreateSectionSchema = z.object({
  sectionKey: slugSchema,
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).nullable().optional(),
  sortOrder: z.number().int().min(0).default(0),
  isPublished: z.boolean().default(true),
});

export const UpdateSectionSchema = CreateSectionSchema.omit({ sectionKey: true }).partial();

export const CreateVideoSchema = z.object({
  videoKey: slugSchema,
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(5000).nullable().optional(),
  videoProvider: z.string().trim().min(1).max(50).default('supabase'),
  providerVideoRef: z.string().trim().min(1).max(500),
  thumbnailStorageKey: z.string().trim().max(500).nullable().optional(),
  durationSeconds: z.number().int().min(0).max(86400).default(0),
  sortOrder: z.number().int().min(0).default(0),
  isPreview: z.boolean().default(false),
  isPublished: z.boolean().default(true),
});

export const UpdateVideoSchema = CreateVideoSchema.omit({ videoKey: true })
  .extend({ sectionId: z.string().uuid().optional() })
  .partial();

export const CreateResourceSchema = z.object({
  videoId: z.string().uuid().nullable().optional(),
  title: z.string().trim().min(1).max(200),
  resourceType: z.enum(['PDF', 'DOCUMENT', 'LINK']).default('PDF'),
  storageKey: z.string().trim().max(500).nullable().optional(),
  externalUrl: z.string().trim().url().max(1000).nullable().optional(),
  sortOrder: z.number().int().min(0).default(0),
});

export const ManualGrantSchema = z.object({
  email: emailSchema,
  fullName: z.string().trim().max(200).optional(),
  company: z.string().trim().max(200).optional(),
  expiresAt: z.string().datetime().optional(),
});

export const RevokeEnrollmentSchema = z.object({
  email: emailSchema,
  reason: z.string().trim().min(1).max(500).default('revoked_by_admin'),
});

export const ResetProgressEventSchema = z.object({
  step: z.enum(['orientation', 'stage-1', 'stage-2', 'stage-3', 'stage-4', 'closing']),
  event: z.enum(['opened', 'completed']),
});

export const SaveResetWorksheetSchema = z.object({
  answers: z.record(z.string(), z.string()).default({}),
  notes: z.string().optional(),
  final: z.boolean().default(false),
});

export const SavePlanDraftSchema = z.object({
  answers: z.record(z.string(), z.unknown()).default({}),
  locale: z.string().max(20).optional(),
});

export const GeneratePlanSchema = z.object({
  answers: z.record(z.string(), z.unknown()).default({}),
  consent: z.boolean().default(false),
  consentTextVersion: z.string().trim().max(200).optional(),
  locale: z.string().max(20).optional(),
});

export const SaveReviewDraftSchema = z.record(z.string(), z.unknown()).default({});

export const SubmitReviewSchema = z.record(z.string(), z.unknown()).default({});
