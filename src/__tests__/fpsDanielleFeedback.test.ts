import express from 'express';
import request from 'supertest';

const mockQualCreate = jest.fn();
const mockQualFindUnique = jest.fn();
const mockQualFindMany = jest.fn();
const mockQualUpdate = jest.fn();
const mockSchedUpsert = jest.fn().mockResolvedValue({ id: 'sched_1' });
const mockSchedFindMany = jest.fn().mockResolvedValue([]);
const mockSchedUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
const mockSchedUpdate = jest.fn().mockResolvedValue({});
const mockStrategicCreate = jest.fn();
const mockStrategicFindUnique = jest.fn();
const mockStrategicFindMany = jest.fn();
const mockStrategicUpdate = jest.fn();
const mockInboxNotify = jest.fn().mockResolvedValue({ createdCount: 1, recipients: [], emailQueued: false });
const mockSendEmail = jest.fn().mockResolvedValue({ success: true });
const mockUpsertContact = jest.fn().mockResolvedValue('ghl_contact_test');
const mockCreateContactTask = jest.fn().mockResolvedValue('ghl_task_123');
const mockSubmissionFindFirst = jest.fn();
const mockSubmissionCreate = jest.fn();

jest.mock('../utils/prisma', () => ({
  prisma: {
    pressureScanQualification: {
      create: (...args: any[]) => mockQualCreate(...args),
      findUnique: (...args: any[]) => mockQualFindUnique(...args),
      findMany: (...args: any[]) => mockQualFindMany(...args),
      update: (...args: any[]) => mockQualUpdate(...args),
    },
    pressureScanSubmission: {
      findFirst: (...args: any[]) => mockSubmissionFindFirst(...args),
      create: (...args: any[]) => mockSubmissionCreate(...args),
    },
    scheduledEmail: {
      upsert: (...args: any[]) => mockSchedUpsert(...args),
      findMany: (...args: any[]) => mockSchedFindMany(...args),
      updateMany: (...args: any[]) => mockSchedUpdateMany(...args),
      update: (...args: any[]) => mockSchedUpdate(...args),
    },
    strategicConversationRequest: {
      create: (...args: any[]) => mockStrategicCreate(...args),
      findUnique: (...args: any[]) => mockStrategicFindUnique(...args),
      findMany: (...args: any[]) => mockStrategicFindMany(...args),
      update: (...args: any[]) => mockStrategicUpdate(...args),
    },
  },
}));

jest.mock('../middleware/cmsAuth', () => ({
  requireCmsAdmin: (req: any, _res: any, next: any) => {
    req.cmsAdminUser = { email: 'lionel@leadersperformance.ae', role: 'super_admin' };
    next();
  },
}));

jest.mock('../modules/automation/notifications/inbox.service', () => ({
  inboxService: {
    notify: (...args: any[]) => mockInboxNotify(...args),
  },
}));

jest.mock('../services/ghl', () => ({
  upsertContact: (...args: any[]) => mockUpsertContact(...args),
  sendEmail: (...args: any[]) => mockSendEmail(...args),
  createContactTask: (...args: any[]) => mockCreateContactTask(...args),
  watchEmailSends: jest.fn(async (fn: any) => {
    await fn();
    return { sentTo: [], failures: [] };
  }),
}));

jest.mock('../services/attributionService', () => ({
  syncLeadAttribution: jest.fn().mockResolvedValue(undefined),
  siteHostFromRequest: jest.fn().mockReturnValue('staging.leadersperformance.ae'),
}));

jest.mock('../services/unmaskedPrivateService', () => ({
  retryUnmaskedGhlSyncs: jest.fn().mockResolvedValue(undefined),
}));

import { addBusinessDays, getResponsibleOwnerEmail } from '../utils/businessDays';
import { pressureScanV11Router } from '../api/routes/pressureScanV11';
import { contactRouter } from '../api/routes/contact';
import { NOT_QUALIFIED_MESSAGE, signQualificationToken } from '../services/fpsQualificationService';
import {
  buildManualReviewApproveEmail,
  buildManualReviewDeclineEmail,
  FPS_INTERNAL_REMINDER_TYPES,
  INTERNAL_REMINDER_STATUSES,
} from '../services/fpsCommunicationService';
import { buildAdvisorDossierModules, computeContextualDiagnostics } from '../services/fpsDiagnosticsService';
import { buildAdminBriefingEmail } from '../services/email';
import { generatePressureScanPdf } from '../services/pressureScanPdfService';
import { processScheduledEmails } from '../services/reminderService';
import { ResponseValidator } from '../services/ai/daisy/ResponseValidator';
import { CmsService } from '../modules/cms/services/cms.service';

describe("Danielle's 5 Approved FPS & Strategic Conversation Points", () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/pressure-scan', pressureScanV11Router);
  app.use('/api/v1', contactRouter);

  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.FPS_QUALIFICATION_SECRET = 'test-fps-qual-secret-32-chars-min';
    process.env.FPS_REVIEW_OWNER_EMAIL = 'owner@leadersperformance.ae';
    process.env.FRONTEND_URL = 'https://leadersperformance.ae';
    process.env.GHL_API_KEY = 'pit-mock-key';
    process.env.GHL_LOCATION_ID = 'mock-location';
    process.env.GHL_BASE = 'https://services.leadconnectorhq.com';
    delete process.env.GHL_RESPONSIBLE_USER_ID;

    global.fetch = jest.fn<any>().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ contact: { id: 'ghl_admin_1' } }),
    }) as any;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    delete process.env.FPS_REVIEW_OWNER_EMAIL;
  });

  describe('Business-day (Mon–Fri) SLA calculation', () => {
    it('advances across weekends accurately', () => {
      const friday = new Date('2026-12-18T10:00:00.000Z'); // Friday
      expect(addBusinessDays(friday, 1).toISOString()).toBe('2026-12-21T10:00:00.000Z'); // Monday
      expect(addBusinessDays(friday, 2).toISOString()).toBe('2026-12-22T10:00:00.000Z'); // Tuesday

      const saturday = new Date('2026-12-19T10:00:00.000Z'); // Saturday
      expect(addBusinessDays(saturday, 1).toISOString()).toBe('2026-12-21T10:00:00.000Z'); // Monday
      expect(addBusinessDays(saturday, 2).toISOString()).toBe('2026-12-22T10:00:00.000Z'); // Tuesday

      const wednesday = new Date('2026-12-16T09:30:00.000Z'); // Wednesday
      expect(addBusinessDays(wednesday, 2).toISOString()).toBe('2026-12-18T09:30:00.000Z'); // Friday

      // Saturday 01:00 Dubai (Friday 21:00 UTC) must be treated as Saturday, not Friday
      const saturdayDubai = new Date('2026-12-18T21:00:00.000Z');
      expect(addBusinessDays(saturdayDubai, 1).toISOString()).toBe('2026-12-20T21:00:00.000Z'); // Monday 01:00 Dubai
      expect(addBusinessDays(saturdayDubai, 2).toISOString()).toBe('2026-12-21T21:00:00.000Z'); // Tuesday 01:00 Dubai
    });

    it('reads configurable owner email from env', () => {
      expect(getResponsibleOwnerEmail()).toBe('owner@leadersperformance.ae');
      delete process.env.FPS_REVIEW_OWNER_EMAIL;
      expect(getResponsibleOwnerEmail()).toBe('lionel@leadersperformance.ae');
    });
  });

  describe('Point 1 & Point 2 — Multi-select objectives, locale, SLA & manual review reminder', () => {
    it('persists additionalObjectives (deduped, primary stripped) and locale without changing eligibility', async () => {
      mockQualCreate.mockImplementationOnce(async ({ data }: any) => ({
        id: 'qual-mr-1',
        ...data,
      }));

      const res = await request(app)
        .post('/api/v1/pressure-scan/qualify')
        .send({
          email: 'founder@example.com',
          fullName: 'Jane Founder',
          companyName: 'Acme NL',
          founderRole: 'Founder / Owner',
          employeeBand: '5-9',
          revenueBand: '€1–5 million',
          leadershipCount: '1-2',
          delegationYesNo: 'Yes',
          primaryObjective: 'Reduce founder dependency',
          additionalObjectives: [
            'Reduce founder dependency', // duplicate of primary — must be stripped
            'Accelerate business growth',
          ],
          locale: 'nl',
        });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('MANUAL_REVIEW');
      expect(res.body.accessGranted).toBe(false);
      expect(res.body.assignedTo).toBe('owner@leadersperformance.ae');
      expect(res.body.responseDueAt).toBeTruthy();

      const createData = mockQualCreate.mock.calls[0][0].data;
      expect(createData.primaryObjective).toBe('Reduce founder dependency');
      expect(createData.additionalObjectives).toEqual(['Accelerate business growth']);
      expect(createData.locale).toBe('nl');
      expect(createData.assignedTo).toBe('owner@leadersperformance.ae');
      expect(createData.responseDueAt).toBeInstanceOf(Date);

      expect(mockSchedUpsert).toHaveBeenCalledTimes(1);
      const schedCall = mockSchedUpsert.mock.calls[0][0];
      expect(schedCall.create.emailType).toBe(FPS_INTERNAL_REMINDER_TYPES.MANUAL_REVIEW_REMINDER);
      expect(schedCall.create.status).toBe(INTERNAL_REMINDER_STATUSES.PENDING);
      expect(schedCall.create.contactEmail).toBe('owner@leadersperformance.ae');
      expect(schedCall.create.referenceNumber).toBe('qual-mr-1');

      expect(mockInboxNotify).toHaveBeenCalledTimes(1);
      const notifyArg = mockInboxNotify.mock.calls[0][0];
      expect(notifyArg.type).toBe('FPS_MANUAL_REVIEW_REQUESTED');
      expect(notifyArg.message).toContain('Primary objective: Reduce founder dependency');
      expect(notifyArg.message).toContain('Additional objectives: Accelerate business growth');
      expect(notifyArg.recipients).toContain('owner@leadersperformance.ae');
    });

    it('rejects more than 2 additionalObjectives', async () => {
      const res = await request(app)
        .post('/api/v1/pressure-scan/qualify')
        .send({
          email: 'founder@example.com',
          founderRole: 'Founder / Owner',
          employeeBand: '10-25',
          revenueBand: '€5–10 million',
          leadershipCount: '3-5',
          delegationYesNo: 'Yes',
          primaryObjective: 'Reduce founder dependency',
          additionalObjectives: ['A', 'B', 'C'],
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('INVALID_QUALIFICATION_INPUT');
    });

    it('exposes Primary and Additional objectives separately in verify-access and GET /crm/qualifications', async () => {
      const token = signQualificationToken('qual-icp-1', 'IDEAL_CLIENT_PROFILE');
      const row = {
        id: 'qual-icp-1',
        email: 'icp@example.com',
        fullName: 'Max ICP',
        companyName: 'Scale Co',
        founderRole: 'Founder / Owner',
        employeeBand: '26-50',
        revenueBandEur: 'EUR_5M_TO_10M',
        originalCurrency: 'EUR',
        originalRevenueBand: '€5–10 million',
        primaryObjective: 'Strengthen leadership and execution',
        additionalObjectives: ['Reduce founder dependency', 'Accelerate business growth'],
        locale: 'en',
        status: 'IDEAL_CLIENT_PROFILE',
      };
      mockQualFindUnique.mockResolvedValueOnce(row);
      mockQualFindMany.mockResolvedValueOnce([row]);

      const verifyRes = await request(app).get(`/api/v1/pressure-scan/verify-access?token=${encodeURIComponent(token)}`);
      expect(verifyRes.status).toBe(200);
      expect(verifyRes.body.eligibility.primaryObjective).toBe('Strengthen leadership and execution');
      expect(verifyRes.body.eligibility.additionalObjectives).toEqual([
        'Reduce founder dependency',
        'Accelerate business growth',
      ]);
      expect(verifyRes.body.eligibility.locale).toBe('en');

      const crmRes = await request(app).get('/api/v1/pressure-scan/crm/qualifications');
      expect(crmRes.status).toBe(200);
      expect(crmRes.body.data[0].objectives).toEqual({
        primary: 'Strengthen leadership and execution',
        additional: ['Reduce founder dependency', 'Accelerate business growth'],
      });
    });

    it('separates Primary and Additional in advisor dossier, briefing email, and advisor PDF', async () => {
      const diag = computeContextualDiagnostics([4, 4, 3, 3, 2, 2, 3, 3, 2, 2]);
      const built = buildAdvisorDossierModules(diag, {
        qualificationStatus: 'IDEAL_CLIENT_PROFILE',
        employeeBand: '26-50',
        revenueBandEur: 'EUR_5M_TO_10M',
        leadershipCount: '3-5',
        delegationYesNo: 'Yes',
        primaryObjective: 'Reduce founder dependency',
        additionalObjectives: ['Accelerate business growth'],
        initialReason: 'decision_load',
        additionalReasons: ['execution_rhythm', 'operational_resilience'],
      });

      expect(built.advisorIntelligence.objectives).toEqual({
        primary: 'Reduce founder dependency',
        additional: ['Accelerate business growth'],
      });
      expect(built.advisorIntelligence.initialReasons).toEqual({
        primary: 'Too many decisions continue to concentrate around me',
        additional: [
          'Execution and commitments slip without repeated intervention',
          'The organisation struggles when I am unavailable or focused elsewhere',
        ],
      });
      expect(built.advisorIntelligence.organisationalContextSummary).toContain('Primary objective: Reduce founder dependency.');
      expect(built.advisorIntelligence.organisationalContextSummary).toContain('Additional objectives: Accelerate business growth.');

      const briefing = await buildAdminBriefingEmail({
        name: 'Alice Founder',
        company: 'Growth BV',
        reference_number: 'FPS-2026-0999',
        primary_objective: 'Reduce founder dependency',
        additional_objectives: ['Accelerate business growth'],
        initial_reason: 'decision_load',
        additional_reasons: ['execution_rhythm'],
      });
      expect(briefing.html).toContain('PRIMARY OBJECTIVE');
      expect(briefing.html).toContain('Reduce founder dependency');
      expect(briefing.html).toContain('ADDITIONAL OBJECTIVES');
      expect(briefing.html).toContain('Accelerate business growth');
      expect(briefing.html).toContain('Primary:');
      expect(briefing.html).toContain('Too many decisions continue to concentrate around me');
      expect(briefing.html).toContain('Additional:');
      expect(briefing.html).toContain('Execution and commitments slip without repeated intervention');

      const pdfBuf = generatePressureScanPdf(
        {
          referenceNumber: 'FPS-2026-0999',
          fullName: 'Alice Founder',
          email: 'alice@example.com',
          companyName: 'Growth BV',
          submittedContext: {
            primaryObjective: 'Reduce founder dependency',
            additionalObjectives: ['Accelerate business growth'],
            initial_reason: 'decision_load',
            additional_reasons: ['execution_rhythm'],
          },
          answers: Array.from({ length: 10 }, (_, i) => ({ questionNumber: i + 1, score: 3 })),
          overallRawMean: 3,
          overallNormalised: 50,
          domainScores: [
            { domain: 'Founder Involvement', mean: 3, normalised: 50 },
            { domain: 'Decision Load', mean: 3, normalised: 50 },
            { domain: 'Execution Rhythm', mean: 3, normalised: 50 },
            { domain: 'Leadership Ownership', mean: 3, normalised: 50 },
            { domain: 'Operational Resilience', mean: 3, normalised: 50 },
          ],
          primarySignalAreas: ['Decision Load'],
          signalClassification: 'Active Signal',
        },
        'internal'
      );
      const pdfText = pdfBuf.toString('latin1');
      expect(pdfText).toContain('STATED OBJECTIVES & INITIAL REASONS');
      expect(pdfText).toContain('Primary Objective: Reduce founder dependency');
      expect(pdfText).toContain('Additional Objectives: Accelerate business growth');
      expect(pdfText).toContain('Primary Initial Reason: Too many decisions');
      expect(pdfText).toContain('Additional Initial Reasons: Execution and commitments');
    });
  });

  describe('Point 3 — Manual Review DECLINE & APPROVE emails (EN & NL)', () => {
    it('builds Danielle exact approved EN & NL decline emails linking to Knowledge Hub', () => {
      const en = buildManualReviewDeclineEmail({ fullName: 'John Doe', locale: 'en', siteBase: 'https://leadersperformance.ae' });
      expect(en.knowledgeHubUrl).toBe('https://leadersperformance.ae/knowledge');
      expect(en.html).toContain(
        'Thank you for your interest in the Founder Pressure Scan. Following our review, we believe that other resources within Leaders Performance may be better aligned with your current business profile and stage of development. We invite you to explore our free Knowledge Hub, where you will find relevant insights and resources to support your next steps.'
      );

      const nl = buildManualReviewDeclineEmail({ fullName: 'Jan Jansen', locale: 'nl', siteBase: 'https://leadersperformance.ae' });
      expect(nl.knowledgeHubUrl).toBe('https://leadersperformance.ae/nl/knowledge');
      expect(nl.subject).toContain('je aanvraag');
      expect(nl.subject).not.toMatch(/\buw\b/i);
      expect(nl.html).toContain(
        'Bedankt voor je interesse in de Founder Pressure Scan. Na beoordeling van je aanvraag denken wij dat andere mogelijkheden binnen Leaders Performance op dit moment beter aansluiten bij je bedrijfsprofiel en huidige ontwikkelingsfase. We nodigen je graag uit om ons gratis Knowledge Hub te ontdekken, waar je relevante inzichten en hulpmiddelen vindt voor jouw volgende stappen.'
      );
    });

    it('cancels pending reminder and sends localized NL decline email on override DECLINE', async () => {
      const existing = {
        id: 'qual-decline-nl',
        email: 'jan@example.nl',
        fullName: 'Jan Jansen',
        status: 'MANUAL_REVIEW',
        locale: 'nl',
        primaryObjective: 'Accelerate business growth',
        additionalObjectives: [],
        overrideHistory: [],
      };
      mockQualFindUnique.mockResolvedValueOnce(existing);
      mockQualUpdate.mockResolvedValueOnce({ ...existing, status: 'NOT_QUALIFIED' });

      const res = await request(app)
        .post('/api/v1/pressure-scan/crm/qualifications/qual-decline-nl/override')
        .send({ decision: 'DECLINE', reason: 'Outside current criteria.' });

      expect(res.status).toBe(200);
      expect(res.body.declineEmailSent).toBe(true);
      expect(mockSchedUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            emailType: FPS_INTERNAL_REMINDER_TYPES.MANUAL_REVIEW_REMINDER,
            referenceNumber: 'qual-decline-nl',
            status: { in: [INTERNAL_REMINDER_STATUSES.PENDING, 'pending', 'scheduled'] },
          }),
          data: expect.objectContaining({ status: 'cancelled' }),
        })
      );
      expect(mockSendEmail).toHaveBeenCalledTimes(1);
      expect(mockSendEmail.mock.calls[0][2]).toContain('https://leadersperformance.ae/nl/knowledge');
      expect(mockSendEmail.mock.calls[0][2]).toContain('Bedankt voor je interesse in de Founder Pressure Scan.');
    });

    it('localizes approve email and accessUrl for Dutch applicants', async () => {
      const existing = {
        id: 'qual-approve-nl',
        email: 'piet@example.nl',
        fullName: 'Piet Bakker',
        status: 'MANUAL_REVIEW',
        locale: 'nl',
        primaryObjective: 'Reduce founder dependency',
        additionalObjectives: [],
        overrideHistory: [],
      };
      mockQualFindUnique.mockResolvedValueOnce(existing);
      mockQualUpdate.mockResolvedValueOnce({ ...existing, status: 'QUALIFIED' });

      const res = await request(app)
        .post('/api/v1/pressure-scan/crm/qualifications/qual-approve-nl/override')
        .send({ decision: 'APPROVE', reason: 'Confirmed established leadership team.' });

      expect(res.status).toBe(200);
      expect(res.body.accessLinkEmailSent).toBe(true);
      expect(res.body.accessUrl).toContain('https://leadersperformance.ae/nl/diagnostics?qt=');
      const approveEmail = buildManualReviewApproveEmail({
        fullName: 'Piet Bakker',
        locale: 'nl',
        accessUrl: res.body.accessUrl,
      });
      expect(approveEmail.subject).toContain('Je toegang');
      expect(approveEmail.subject).not.toMatch(/\buw\b/i);
      expect(approveEmail.html).toContain('Start je Founder Pressure Scan');
      expect(approveEmail.html).not.toMatch(/\buw\b/i);
      expect(mockSendEmail.mock.calls[0][2]).toContain('Start je Founder Pressure Scan');
    });
  });

  describe('Point 4 — Strategic Conversation owner, 2-business-day SLA, GHL task, reminder & follow-up status', () => {
    it('creates GHL task, DB follow-up record, and schedules 1-business-day reminder on /contact', async () => {
      mockStrategicCreate.mockResolvedValueOnce({ id: 'sc-req-1' });

      const res = await request(app)
        .post('/api/v1/contact')
        .send({
          first_name: 'Maria',
          last_name: 'Visser',
          company: 'Visser Holding',
          role: 'CEO',
          email: 'maria@visser.nl',
          preferred_contact_method: 'Email',
          message: 'Exploring executive alignment ahead of international expansion.',
        });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, contactId: 'ghl_contact_test' });

      // Wait briefly for the non-blocking follow-up persistence task
      await new Promise((r) => setTimeout(r, 30));

      expect(mockCreateContactTask).toHaveBeenCalledTimes(1);
      expect(mockStrategicCreate).toHaveBeenCalledTimes(1);
      expect(mockStrategicCreate.mock.calls[0][0].data.assignedTo).toBe('owner@leadersperformance.ae');
      expect(mockStrategicCreate.mock.calls[0][0].data.followUpStatus).toBe('PENDING');
      expect(mockSchedUpsert).toHaveBeenCalledTimes(1);
      expect(mockSchedUpsert.mock.calls[0][0].create.emailType).toBe(
        FPS_INTERNAL_REMINDER_TYPES.STRATEGIC_CONVERSATION_REMINDER
      );
      expect(mockSchedUpsert.mock.calls[0][0].create.status).toBe(INTERNAL_REMINDER_STATUSES.PENDING);
    });

    it('updates follow-up status via CRM PATCH and cancels pending reminder when RESPONDED', async () => {
      const existing = {
        id: 'sc-req-1',
        followUpStatus: 'PENDING',
        respondedAt: null,
        assignedTo: 'owner@leadersperformance.ae',
      };
      mockStrategicFindUnique.mockResolvedValueOnce(existing);
      mockStrategicUpdate.mockResolvedValueOnce({
        ...existing,
        followUpStatus: 'RESPONDED',
        respondedAt: new Date(),
      });

      const res = await request(app)
        .patch('/api/v1/crm/strategic-conversations/sc-req-1')
        .send({ followUpStatus: 'RESPONDED', followUpNotes: 'Initial response sent.' });

      expect(res.status).toBe(200);
      expect(res.body.data.followUpStatus).toBe('RESPONDED');
      expect(mockSchedUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            emailType: FPS_INTERNAL_REMINDER_TYPES.STRATEGIC_CONVERSATION_REMINDER,
            referenceNumber: 'sc-req-1',
            status: { in: [INTERNAL_REMINDER_STATUSES.PENDING, 'pending', 'scheduled'] },
          }),
          data: expect.objectContaining({ status: 'cancelled' }),
        })
      );
    });
  });

  describe('Reminder worker handlers for manual review & strategic conversation', () => {
    it('dispatches CRM notification + email when pending, and cancels when already resolved', async () => {
      // 1. Manual review still MANUAL_REVIEW -> sends notification + email
      mockSchedFindMany
        .mockResolvedValueOnce([
          {
            id: 'se-1',
            emailType: FPS_INTERNAL_REMINDER_TYPES.MANUAL_REVIEW_REMINDER,
            contactEmail: 'owner@leadersperformance.ae',
            referenceNumber: 'qual-open',
            status: INTERNAL_REMINDER_STATUSES.PENDING,
            requiresApproval: false,
            sendAt: new Date(Date.now() - 1000),
            subject: 'Reminder',
            htmlBody: '',
          },
          {
            id: 'se-2',
            emailType: FPS_INTERNAL_REMINDER_TYPES.STRATEGIC_CONVERSATION_REMINDER,
            contactEmail: 'owner@leadersperformance.ae',
            referenceNumber: 'sc-done',
            status: INTERNAL_REMINDER_STATUSES.PENDING,
            requiresApproval: false,
            sendAt: new Date(Date.now() - 1000),
            subject: 'Reminder',
            htmlBody: '',
          },
        ])
        .mockResolvedValueOnce([]); // overdueUnapproved

      mockSchedUpdateMany.mockResolvedValue({ count: 1 });
      mockQualFindUnique.mockResolvedValueOnce({
        id: 'qual-open',
        status: 'MANUAL_REVIEW',
        fullName: 'Pending Founder',
        email: 'pending@example.com',
        companyName: 'Pending BV',
        primaryObjective: 'Reduce founder dependency',
        additionalObjectives: ['Accelerate business growth'],
        assignedTo: 'owner@leadersperformance.ae',
        responseDueAt: new Date('2026-12-23T10:00:00.000Z'),
      });
      mockStrategicFindUnique.mockResolvedValueOnce({
        id: 'sc-done',
        followUpStatus: 'RESPONDED',
      });

      const stats = await processScheduledEmails();
      expect(stats.sent).toBe(1);
      expect(stats.cancelled).toBe(1);
      expect(mockSchedUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: 'se-1',
            status: { in: [INTERNAL_REMINDER_STATUSES.PENDING, 'pending', 'scheduled'] },
          }),
          data: expect.objectContaining({ status: INTERNAL_REMINDER_STATUSES.PROCESSING }),
        })
      );
      expect(mockInboxNotify).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'FPS_MANUAL_REVIEW_REMINDER',
          recipients: ['owner@leadersperformance.ae'],
        })
      );
      expect(mockSendEmail).toHaveBeenCalledTimes(1);
      expect(mockSendEmail.mock.calls[0][1]).toContain('Manual Review Response Due');
    });
  });

  describe('Point 5 — Knowledge Hub everywhere', () => {
    it('uses Knowledge Hub in NOT_QUALIFIED_MESSAGE and CMS fallback navigation', () => {
      expect(NOT_QUALIFIED_MESSAGE).toContain('Knowledge Hub');
      expect(NOT_QUALIFIED_MESSAGE).not.toContain('Knowledge Centre');

      const cms = new CmsService();
      const header = (cms as any).getFallbackNavigation('header_main');
      const knowledgeItem = header.items.find((i: any) => i.href === '/knowledge');
      expect(knowledgeItem).toEqual(
        expect.objectContaining({ label: 'Knowledge Hub', href: '/knowledge' })
      );
    });

    it('allows Daisy to mention Knowledge Hub while still blocking UNMASKED & Capital Protection', () => {
      const allowed = ResponseValidator.validate('You can explore our free Knowledge Hub for related articles.');
      expect(allowed.passed).toBe(true);
      expect(allowed.sanitizedText).toContain('Knowledge Hub');

      const blocked = ResponseValidator.validate('You should consider UNMASKED and Capital Protection.');
      expect(blocked.passed).toBe(false);
      expect(blocked.sanitizedText).not.toContain('UNMASKED');
    });
  });
});
