jest.mock('../utils/prisma', () => ({
  prisma: {
    consentAuditLog: { upsert: jest.fn() },
    pressureScanSubmission: { count: jest.fn(), deleteMany: jest.fn() },
    pressureScanQualification: { count: jest.fn(), deleteMany: jest.fn() },
    strategicConversationRequest: { count: jest.fn(), deleteMany: jest.fn() },
    systemConfig: { count: jest.fn(), deleteMany: jest.fn() },
    scheduledEmail: { count: jest.fn(), deleteMany: jest.fn() },
    masterclassWorkbookSubmission: { count: jest.fn(), deleteMany: jest.fn() },
    masterclassBooking: { count: jest.fn(), deleteMany: jest.fn() },
    courseVideoProgress: { count: jest.fn(), deleteMany: jest.fn() },
    courseProgress: { count: jest.fn(), deleteMany: jest.fn() },
    courseOtpVerification: { count: jest.fn(), deleteMany: jest.fn() },
    courseSession: { count: jest.fn(), deleteMany: jest.fn() },
    attributionVisit: { count: jest.fn(), deleteMany: jest.fn() },
    assessment: { count: jest.fn(), deleteMany: jest.fn() },
    transcript: { count: jest.fn(), deleteMany: jest.fn() },
    booking: { count: jest.fn(), deleteMany: jest.fn() },
    founder: { count: jest.fn(), deleteMany: jest.fn() },
    systemLog: { create: jest.fn() },
    // Excluded statutory tables — must never be called by data retention
    coursePayment: { count: jest.fn(), deleteMany: jest.fn() },
    courseEnrollment: { count: jest.fn(), deleteMany: jest.fn() },
    audiobookPurchase: { count: jest.fn(), deleteMany: jest.fn() },
    masterclassEnrollment: { count: jest.fn(), deleteMany: jest.fn() },
    stripeEvent: { count: jest.fn(), deleteMany: jest.fn() },
    newsletterSubscriber: { count: jest.fn(), deleteMany: jest.fn() },
  },
}));

import { prisma } from '../utils/prisma';
const mockPrisma = prisma as any;

import {
  buildStripeTermsConsentParams,
  DEFAULT_TERMS_VERSION,
  extractTermsAcceptanceFromSession,
  recordCheckoutTermsAcceptance,
} from '../services/termsAcceptanceService';
import {
  computeRetentionCutoff,
  EXCLUDED_STATUTORY_TABLES,
  resolveRetentionDryRun,
  runDataRetentionJob,
} from '../services/dataRetentionService';
import { evaluateFounderQualification } from '../services/fpsQualificationService';

describe('Terms Acceptance Service', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.TERMS_VERSION;
    delete process.env.STRIPE_REQUIRE_TERMS_CONSENT;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('builds localized EN Stripe consent params with Terms and Privacy links', () => {
    const params = buildStripeTermsConsentParams('en', 'https://staging.leadersperformance.ae/');
    expect(params.consent_collection).toEqual({ terms_of_service: 'required' });
    const message = params.custom_text?.terms_of_service_acceptance?.message || '';
    expect(message).toContain(`version ${DEFAULT_TERMS_VERSION}`);
    expect(message).toContain('https://staging.leadersperformance.ae/terms');
    expect(message).toContain('https://staging.leadersperformance.ae/privacy');
  });

  it('builds localized NL Stripe consent params with Dutch Terms and Privacy links', () => {
    process.env.TERMS_VERSION = '2026-12-23-v2';
    const params = buildStripeTermsConsentParams('nl', 'https://leadersperformance.ae');
    expect(params.consent_collection).toEqual({ terms_of_service: 'required' });
    const message = params.custom_text?.terms_of_service_acceptance?.message || '';
    expect(message).toContain('versie 2026-12-23-v2');
    expect(message).toContain('https://leadersperformance.ae/nl/terms');
    expect(message).toContain('https://leadersperformance.ae/nl/privacy');
  });

  it('disables consent_collection when STRIPE_REQUIRE_TERMS_CONSENT=false', () => {
    process.env.STRIPE_REQUIRE_TERMS_CONSENT = 'false';
    expect(buildStripeTermsConsentParams('en')).toEqual({});
  });

  it('extracts acceptance timestamp and version when Stripe consent is accepted', () => {
    const createdSec = 1766500000;
    const result = extractTermsAcceptanceFromSession({
      id: 'cs_test_123',
      created: createdSec,
      consent: { terms_of_service: 'accepted' },
      metadata: { termsVersion: '2026-12-23' },
    } as any);

    expect(result.accepted).toBe(true);
    expect(result.termsVersion).toBe('2026-12-23');
    expect(result.termsAcceptedAt).toEqual(new Date(createdSec * 1000));
  });

  it('returns unaccepted when consent is missing or declined', () => {
    expect(extractTermsAcceptanceFromSession({ id: 'cs_test_missing' } as any)).toEqual({
      accepted: false,
      termsAcceptedAt: null,
      termsVersion: null,
    });

    expect(
      extractTermsAcceptanceFromSession({
        id: 'cs_test_declined',
        consent: { terms_of_service: 'none' },
      } as any)
    ).toEqual({
      accepted: false,
      termsAcceptedAt: null,
      termsVersion: null,
    });
  });

  it('records checkout terms acceptance idempotently with hashed email', async () => {
    mockPrisma.consentAuditLog.upsert.mockResolvedValueOnce({ id: 'audit-1' });
    const acceptedAt = new Date('2026-12-24T09:00:00.000Z');

    const res = await recordCheckoutTermsAcceptance({
      productType: 'course',
      stripeSessionId: 'cs_test_abc',
      customerEmail: 'Founder@Example.com',
      termsVersion: '2026-12-23',
      termsAcceptedAt: acceptedAt,
      productRef: 'reset-by-discipline',
      locale: 'nl',
    });

    expect(res).toEqual({ id: 'audit-1' });
    const arg = mockPrisma.consentAuditLog.upsert.mock.calls[0][0];
    expect(arg.where).toEqual({ idempotencyKey: 'checkout-terms:cs_test_abc' });
    expect(arg.create.eventType).toBe('CHECKOUT_TERMS_ACCEPTED');
    expect(arg.create.policyVersion).toBe('terms:2026-12-23');
    expect(arg.create.bannerVersion).toBe('stripe-checkout:course:reset-by-discipline');
    expect(arg.create.jurisdiction).toBe('nl');
    expect(arg.create.createdAt).toEqual(acceptedAt);
    expect(arg.create.consentId).toMatch(/^checkout:course:[a-f0-9]{24}$/);
    expect(arg.create.consentId).not.toContain('founder@example.com');
  });
});

describe('24-Month Data Retention Service', () => {
  const originalEnv = { ...process.env };
  const retentionDelegates = [
    'pressureScanSubmission',
    'pressureScanQualification',
    'strategicConversationRequest',
    'systemConfig',
    'scheduledEmail',
    'masterclassWorkbookSubmission',
    'masterclassBooking',
    'courseVideoProgress',
    'courseProgress',
    'courseOtpVerification',
    'courseSession',
    'attributionVisit',
    'assessment',
    'transcript',
    'booking',
    'founder',
  ] as const;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.DATA_RETENTION_DRY_RUN;
    for (const key of retentionDelegates) {
      mockPrisma[key].count.mockResolvedValue(2);
      mockPrisma[key].deleteMany.mockResolvedValue({ count: 2 });
    }
    mockPrisma.systemLog.create.mockResolvedValue({ id: 'log-1' });
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('computes 24-month cutoff accurately', () => {
    const now = new Date('2026-12-24T12:00:00.000Z');
    const cutoff = computeRetentionCutoff(now, 24);
    expect(cutoff.toISOString()).toBe('2024-12-24T12:00:00.000Z');
  });

  it('ALWAYS forces read-only dry-run on staging even if dryRun=false is passed', async () => {
    process.env.APP_ENV = 'staging';
    process.env.NODE_ENV = 'production';

    expect(resolveRetentionDryRun(false)).toEqual({
      dryRun: true,
      reason: 'non_production_environment',
    });

    const report = await runDataRetentionJob({ dryRun: false, now: new Date('2026-12-24T12:00:00.000Z') });
    expect(report.dryRun).toBe(true);
    expect(report.reason).toBe('non_production_environment');
    expect(report.totals.deleted).toBe(0);
    expect(report.totals.matched).toBe(32); // 16 delegates * 2
    expect(mockPrisma.systemLog.create).not.toHaveBeenCalled();

    for (const key of retentionDelegates) {
      expect(mockPrisma[key].count).toHaveBeenCalledTimes(1);
      expect(mockPrisma[key].deleteMany).not.toHaveBeenCalled();
    }
  });

  it('stays in dry-run mode on live production when DATA_RETENTION_DRY_RUN=true', async () => {
    process.env.APP_ENV = 'production';
    process.env.DATA_RETENTION_DRY_RUN = 'true';

    const report = await runDataRetentionJob({ now: new Date('2026-12-24T12:00:00.000Z') });
    expect(report.dryRun).toBe(true);
    expect(report.reason).toBe('dry_run_requested');
    expect(report.totals.deleted).toBe(0);
    expect(mockPrisma.systemLog.create).not.toHaveBeenCalled();
    for (const key of retentionDelegates) {
      expect(mockPrisma[key].deleteMany).not.toHaveBeenCalled();
    }
  });

  it('deletes only operational 24-month categories on live production and excludes statutory tables', async () => {
    process.env.APP_ENV = 'production';

    const report = await runDataRetentionJob({ now: new Date('2026-12-24T12:00:00.000Z') });
    expect(report.dryRun).toBe(false);
    expect(report.reason).toBe('live_production');
    expect(report.totals.deleted).toBe(32);
    expect(Object.keys(report.categories)).toHaveLength(12);
    expect(report.excludedStatutoryTables).toEqual(EXCLUDED_STATUTORY_TABLES);
    expect(mockPrisma.systemLog.create).toHaveBeenCalledTimes(1);

    for (const key of retentionDelegates) {
      expect(mockPrisma[key].deleteMany).toHaveBeenCalledTimes(1);
    }

    // Statutory & suppression tables must never be touched
    for (const excludedKey of [
      'coursePayment',
      'courseEnrollment',
      'audiobookPurchase',
      'masterclassEnrollment',
      'stripeEvent',
      'newsletterSubscriber',
    ]) {
      expect(mockPrisma[excludedKey].count).not.toHaveBeenCalled();
      expect(mockPrisma[excludedKey].deleteMany).not.toHaveBeenCalled();
    }
    expect(mockPrisma.consentAuditLog.upsert).not.toHaveBeenCalled();
  });
});

describe('Founder Pressure Scan — 3 Qualification Profiles', () => {
  it('Profile 1: IDEAL_CLIENT_PROFILE grants direct assessment access', () => {
    const result = evaluateFounderQualification({
      founderRole: 'Founder / Owner',
      employeeBand: '10-25',
      revenueBand: 'EUR_5M_TO_10M',
      currency: 'EUR',
      leadershipCount: '3-5',
      delegationYesNo: 'Yes',
      primaryObjective: 'Reduce founder dependency',
    });

    expect(result.status).toBe('IDEAL_CLIENT_PROFILE');
    expect(result.accessGranted).toBe(true);
    expect(result.isPriority).toBe(true);
  });

  it('Profile 2: MANUAL_REVIEW routes to advisor review without automatic access', () => {
    const result = evaluateFounderQualification({
      founderRole: 'Founder / Owner',
      employeeBand: '5-9',
      revenueBand: 'EUR_1M_TO_5M',
      currency: 'EUR',
      leadershipCount: '1-2',
      delegationYesNo: 'Yes',
      primaryObjective: 'Strengthen leadership and execution',
    });

    expect(result.status).toBe('MANUAL_REVIEW');
    expect(result.accessGranted).toBe(false);
    expect(result.isPriority).toBe(false);
  });

  it('Profile 3: NOT_QUALIFIED declines politely and references Knowledge Hub', () => {
    const result = evaluateFounderQualification({
      founderRole: 'Founder / Owner',
      employeeBand: '1-4',
      revenueBand: 'UNDER_1M',
      currency: 'EUR',
      leadershipCount: 'None',
      delegationYesNo: 'No',
      primaryObjective: 'Maintain current business operations',
    });

    expect(result.status).toBe('NOT_QUALIFIED');
    expect(result.accessGranted).toBe(false);
    expect(result.declineMessage).toContain('Knowledge Hub');
  });
});
