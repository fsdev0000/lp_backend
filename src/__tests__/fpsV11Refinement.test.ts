import express from 'express';
import request from 'supertest';

const mockFindFirstSubmission = jest.fn();
const mockUpdateSubmission = jest.fn();
const mockFindFirstScheduledEmail = jest.fn();
const mockFindUniqueQualification = jest.fn();
const mockUpdateManyScheduledEmail = jest.fn();
const mockSendEmail = jest.fn().mockResolvedValue({ success: true });
const mockUpsertContact = jest.fn().mockResolvedValue('ghl_contact_1');
const mockGetMonthAvailability = jest.fn();
const mockUpdateAppointment = jest.fn().mockResolvedValue({ id: 'appt_1' });
const mockCancelAppointment = jest.fn().mockResolvedValue({ success: true });

jest.mock('../utils/prisma', () => ({
  prisma: {
    pressureScanSubmission: {
      findFirst: (...args: any[]) => mockFindFirstSubmission(...args),
      update: (...args: any[]) => mockUpdateSubmission(...args),
    },
    scheduledEmail: {
      findFirst: (...args: any[]) => mockFindFirstScheduledEmail(...args),
      updateMany: (...args: any[]) => mockUpdateManyScheduledEmail(...args),
      findMany: jest.fn().mockResolvedValue([]),
      upsert: jest.fn().mockResolvedValue({}),
    },
    pressureScanQualification: {
      findUnique: (...args: any[]) => mockFindUniqueQualification(...args),
    },
  },
}));

jest.mock('../services/ghl', () => ({
  upsertContact: (...args: any[]) => mockUpsertContact(...args),
  sendEmail: (...args: any[]) => mockSendEmail(...args),
  bookAppointment: jest.fn().mockResolvedValue({ id: 'appt_new' }),
  updateAppointment: (...args: any[]) => mockUpdateAppointment(...args),
  cancelAppointment: (...args: any[]) => mockCancelAppointment(...args),
  getFreeSlots: jest.fn().mockResolvedValue([]),
  getMonthAvailability: (...args: any[]) => mockGetMonthAvailability(...args),
  getCalendarInfo: jest.fn().mockResolvedValue({ duration: 30, name: 'Strategic Review' }),
  createOpportunity: jest.fn().mockResolvedValue({}),
  createOpportunityWithDedup: jest.fn().mockResolvedValue({}),
  watchEmailSends: jest.fn(async (fn: any) => {
    await fn();
    return { sentTo: [], failures: [] };
  }),
}));

jest.mock('../services/reminderService', () => ({
  scheduleAppointmentReminders: jest.fn().mockResolvedValue({}),
  updateRescheduledAppointmentReminders: jest.fn().mockResolvedValue({ updatedCount: 1, cancelledCount: 0 }),
  cancelAppointmentReminders: jest.fn().mockResolvedValue(2),
  processScheduledEmails: jest.fn().mockResolvedValue({}),
  formatDubaiDateTime: jest.fn(() => 'Monday, 11 January 2027 at 15:00 (Dubai GST)'),
  sendScanStaffBriefing: jest.fn().mockResolvedValue([]),
  sendScanResultsEmail: jest.fn().mockResolvedValue(true),
  queueScanEmailRetry: jest.fn().mockResolvedValue(undefined),
  serializeBookingTimezoneMeta: (tz?: string | null) => (tz && tz.trim() ? JSON.stringify({ timezone: tz.trim() }) : ''),
  extractBookingTimezoneMeta: (htmlBody?: string | null, ctx?: any) => {
    if (htmlBody && htmlBody.trim().startsWith('{')) {
      try {
        const p = JSON.parse(htmlBody);
        if (p?.timezone) return p.timezone;
      } catch {}
    }
    return ctx?.bookingTimezone;
  },
}));

jest.mock('../modules/automation/notifications/inbox.service', () => ({
  inboxService: {
    notify: jest.fn().mockResolvedValue(undefined),
  },
}));

import { apiRoutes } from '../api/routes/index';
import { pressureScanV11Router } from '../api/routes/pressureScanV11';
import { OFFICIAL_QUESTIONS, analyzeScoreDistinction } from '../services/pressureScanPdfService';
import { formatAppointmentDateTime, resolvePressureReasonLabel } from '../services/email';
import { buildFpsEmail02BookingConfirmation } from '../services/fpsCommunicationService';
import { signBookingToken } from '../utils/bookingToken';
import { signQualificationToken } from '../services/fpsQualificationService';

describe('FPS V1.1 Final Refinement — Questions, 24h Rule, Jan 5 2027 Min Date, Emails & Verify-Access', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', apiRoutes);
  app.use('/api/v1/pressure-scan', pressureScanV11Router);

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.BOOKING_TOKEN_SECRET = 'test-booking-secret-32-chars-minimum';
    process.env.FPS_QUALIFICATION_SECRET = 'test-fps-qual-secret-32-chars-min';
    process.env.BOOKING_MIN_DATE = '2027-01-05';
    process.env.FRONTEND_URL = 'https://staging.leadersperformance.ae';
  });

  it('has exact updated wording for Q2 and Q6–Q10 in OFFICIAL_QUESTIONS', () => {
    const byNum = new Map(OFFICIAL_QUESTIONS.map((q) => [q.qNum, q.text]));
    expect(byNum.get(2)).toBe(
      'How often does day-to-day work slow down or stop when you are unavailable or focused elsewhere?'
    );
    expect(byNum.get(6)).toBe(
      'How often do you need to intervene personally to keep work on schedule?'
    );
    expect(byNum.get(7)).toBe(
      'How often do leaders wait for your direction before acting on problems where the next step is unclear?'
    );
    expect(byNum.get(8)).toBe(
      'How often do leaders pass responsibility for important outcomes back to you instead of resolving issues themselves?'
    );
    expect(byNum.get(9)).toBe(
      'How often do unexpected operational problems disrupt the normal rhythm of your organisation?'
    );
    expect(byNum.get(10)).toBe(
      'How often does performance decline when you or key team members are under sustained pressure?'
    );
  });

  it('includes 24-hour free reschedule/cancel policy and manage link in Email 02 (and reschedule variant)', () => {
    const manageUrl = 'https://staging.leadersperformance.ae/diagnostics?book=LP-FPS-2027-0001&t=abc123';
    const confirmEmail = buildFpsEmail02BookingConfirmation({
      firstName: 'Alex',
      appointmentDate: 'Tuesday, 5 January 2027',
      appointmentTimeAndTimezone: '15:00 (Dubai GST)',
      meetingDetails: 'https://zoom.us/j/123',
      manageUrl,
    });
    const escapedManageUrl = manageUrl.replace(/&/g, '&amp;');
    expect(confirmEmail.subject).toBe('Your Strategic Review Is Confirmed');
    expect(confirmEmail.htmlBody).toContain('Rescheduling and cancellation are available up to 24 hours before');
    expect(confirmEmail.htmlBody).toContain(escapedManageUrl);

    const rescheduleEmail = buildFpsEmail02BookingConfirmation({
      firstName: 'Alex',
      appointmentDate: 'Wednesday, 6 January 2027',
      appointmentTimeAndTimezone: '16:00 (Dubai GST)',
      meetingDetails: 'https://zoom.us/j/123',
      manageUrl,
      isReschedule: true,
    });
    expect(rescheduleEmail.subject).toBe('Your Strategic Review Has Been Rescheduled');
    expect(rescheduleEmail.htmlBody).toContain('rescheduled to a new time');
    expect(rescheduleEmail.htmlBody).toContain(escapedManageUrl);
  });

  it('refuses /booking/reschedule and /booking/cancel with 400 when existing appointment starts in < 24 hours', async () => {
    const ref = 'LP-FPS-2027-1001';
    const token = signBookingToken(ref);
    const soonAppt = new Date(Date.now() + 6 * 60 * 60 * 1000); // 6 hours from now

    mockFindFirstSubmission.mockResolvedValue({
      id: 'sub_1',
      referenceNumber: ref,
      email: 'founder@example.com',
      fullName: 'Alex Founder',
      companyName: 'Acme Corp',
      phone: null,
      scheduledReviewAt: soonAppt,
    });
    mockFindFirstScheduledEmail.mockResolvedValue({
      appointmentId: 'appt_soon',
      contactEmail: 'founder@example.com',
    });

    const reschedRes = await request(app)
      .post('/api/v1/booking/reschedule')
      .send({
        reference: ref,
        token,
        date: '2027-01-12',
        time: '03:00 PM',
      })
      .expect(400);
    expect(reschedRes.body.error).toContain('24 hours');
    expect(mockUpdateAppointment).not.toHaveBeenCalled();

    const cancelRes = await request(app)
      .post('/api/v1/booking/cancel')
      .send({
        reference: ref,
        token,
        reason: 'Too late',
      })
      .expect(400);
    expect(cancelRes.body.error).toContain('24 hours');
    expect(mockCancelAppointment).not.toHaveBeenCalled();
  });

  it('allows /booking/cancel when existing appointment is >= 24h away and sends visitor cancellation email', async () => {
    const ref = 'LP-FPS-2027-1002';
    const token = signBookingToken(ref);
    const farAppt = new Date('2027-01-15T15:00:00+04:00');

    mockFindFirstSubmission.mockResolvedValue({
      id: 'sub_2',
      referenceNumber: ref,
      email: 'founder2@example.com',
      fullName: 'Sara Founder',
      companyName: 'Beta Ltd',
      phone: null,
      scheduledReviewAt: farAppt,
    });
    mockFindFirstScheduledEmail.mockResolvedValue({
      appointmentId: 'appt_far',
      contactEmail: 'founder2@example.com',
    });
    mockUpdateSubmission.mockResolvedValue({});
    mockUpdateManyScheduledEmail.mockResolvedValue({ count: 1 });

    const cancelRes = await request(app)
      .post('/api/v1/booking/cancel')
      .send({
        reference: ref,
        token,
        reason: 'Schedule change',
      })
      .expect(200);
    expect(cancelRes.body.success).toBe(true);
    expect(mockCancelAppointment).toHaveBeenCalledWith('appt_far');

    // Allow fire-and-forget cancellation email promise to settle
    await new Promise((r) => setTimeout(r, 30));
    expect(mockSendEmail).toHaveBeenCalled();
    const visitorEmailCall = mockSendEmail.mock.calls.find(
      (c: any[]) => String(c[1]).includes('Cancelled')
    );
    expect(visitorEmailCall).toBeDefined();
    expect(String(visitorEmailCall[2])).toContain('has been cancelled.');
  });

  it('enforces minimum date 2027-01-05 in /bookings/availability/month and /booking/schedule', async () => {
    mockGetMonthAvailability.mockResolvedValue({
      '2027-01-03': ['14:00', '15:00'],
      '2027-01-04': ['14:00', '15:00'],
      '2027-01-05': ['14:00', '15:00'],
      '2027-01-06': ['16:00'],
    });

    const availRes = await request(app)
      .get('/api/v1/bookings/availability/month?year=2027&month=1')
      .expect(200);
    expect(availRes.body['2027-01-03']).toBeUndefined();
    expect(availRes.body['2027-01-04']).toBeUndefined();
    expect(availRes.body['2027-01-05']).toEqual(['14:00', '15:00']);
    expect(availRes.body['2027-01-06']).toEqual(['16:00']);

    const earlySchedule = await request(app)
      .post('/api/v1/booking/schedule')
      .send({
        email: 'early@example.com',
        name: 'Early Bird',
        date: '2027-01-04',
        time: '03:00 PM',
      })
      .expect(400);
    expect(earlySchedule.body.error).toContain('5 January 2027');
  });

  it('returns eligibility answers from GET /pressure-scan/verify-access for ?qt= links', async () => {
    const qid = 'qual-uuid-1234';
    const token = signQualificationToken(qid, 'QUALIFIED');
    mockFindUniqueQualification.mockResolvedValue({
      email: 'approved@example.com',
      fullName: 'Approved Founder',
      companyName: 'Growth BV',
      founderRole: 'Founder / CEO',
      revenueBandEur: '€5–10 million',
      originalCurrency: 'EUR',
      originalRevenueBand: '€5–10 million',
      employeeBand: '10–25',
      primaryObjective: 'Scale leadership team',
    });

    const res = await request(app)
      .get(`/api/v1/pressure-scan/verify-access?token=${encodeURIComponent(token)}`)
      .expect(200);

    expect(res.body.accessGranted).toBe(true);
    expect(res.body.qualificationId).toBe(qid);
    expect(res.body.eligibility).toEqual({
      revenueBand: '€5–10 million',
      revenueBandEur: '€5–10 million',
      currency: 'EUR',
      role: 'Founder / CEO',
      employeeBand: '10–25',
      primaryObjective: 'Scale leadership team',
      additionalObjectives: [],
      locale: null,
      companyName: 'Growth BV',
      email: 'approved@example.com',
      fullName: 'Approved Founder',
    });
  });

  it('uses booking email (not scan.email) on cancel, formats dual timezone (Amsterdam + Dubai), and signs as Strategic Growth Partner', async () => {
    // Dual timezone formatter check
    const dual = formatAppointmentDateTime('2027-01-05T15:00:00+04:00', 'Europe/Amsterdam');
    expect(dual.timeLabel).toBe('12:00 Amsterdam (15:00 Dubai)');
    const diffDay = formatAppointmentDateTime('2027-01-05T18:00:00+04:00', 'Pacific/Auckland');
    expect(diffDay.fullLabel).toContain('Wednesday, 6 January 2027');
    expect(diffDay.fullLabel).toContain('Tuesday, 5 January 2027');
    const dubaiOnly = formatAppointmentDateTime('2027-01-05T15:00:00+04:00', 'Asia/Dubai');
    expect(dubaiOnly.timeLabel).toBe('15:00 (Dubai GST)');

    // Cancel uses ledger.contactEmail (booking email) instead of scan.email
    const ref = 'LP-FPS-2027-2001';
    const token = signBookingToken(ref);
    mockFindFirstSubmission.mockResolvedValue({
      id: 'sub_diff_email',
      referenceNumber: ref,
      email: 'scan-original@example.com',
      fullName: 'Jan Founder',
      companyName: 'NL Corp',
      phone: null,
      scheduledReviewAt: new Date('2027-01-05T15:00:00+04:00'),
      submittedContext: { bookingTimezone: 'Europe/Amsterdam' },
    });
    mockFindFirstScheduledEmail.mockResolvedValue({
      appointmentId: 'appt_nl_1',
      contactEmail: 'booking-typed@example.com',
      htmlBody: JSON.stringify({ timezone: 'Europe/Amsterdam' }),
    });
    mockUpdateSubmission.mockResolvedValue({});
    mockUpdateManyScheduledEmail.mockResolvedValue({ count: 1 });

    await request(app)
      .post('/api/v1/booking/cancel')
      .send({ reference: ref, token })
      .expect(200);

    await new Promise((r) => setTimeout(r, 30));
    expect(mockUpsertContact).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'booking-typed@example.com' })
    );
    const cancelEmailCall = mockSendEmail.mock.calls.find((c: any[]) =>
      String(c[1]).includes('Cancelled')
    );
    expect(cancelEmailCall).toBeDefined();
    expect(String(cancelEmailCall[2])).toContain('12:00 Amsterdam (15:00 Dubai)');
    expect(String(cancelEmailCall[2])).toContain('Strategic Growth Partner');
    expect(String(cancelEmailCall[2])).not.toContain('Founder — Leaders Performance');
  });

  it('prints actual equal domain score (not hardcoded 5.00/5.00) in Advisor PDF analysis', () => {
    const equalDomains = [
      { domain: 'Founder Involvement', mean: 2.0, normalised: 25 },
      { domain: 'Decision Load', mean: 2.0, normalised: 25 },
      { domain: 'Execution Rhythm', mean: 2.0, normalised: 25 },
      { domain: 'Leadership Ownership', mean: 2.0, normalised: 25 },
      { domain: 'Operational Resilience', mean: 2.0, normalised: 25 },
    ];
    const analysis = analyzeScoreDistinction(equalDomains);
    expect(analysis.isAllTied).toBe(true);
    expect(analysis.distinctionSummary).toContain('2.00/5.00');
    expect(analysis.distinctionSummary).not.toContain('5.00/5.00');
  });

  it('maps raw pressure keys (e.g. founder_involvement) to human-readable labels for team briefing email', () => {
    expect(resolvePressureReasonLabel('founder_involvement')).toBe(
      'Progress still depends heavily on my personal involvement'
    );
    expect(resolvePressureReasonLabel('decision_load')).toBe(
      'Too many decisions continue to concentrate around me'
    );
    expect(resolvePressureReasonLabel('Custom founder note')).toBe('Custom founder note');
  });

  it('withholds PII on GET /scan/lookup?ref= without a valid booking token, and returns it with ?t=', async () => {
    const ref = 'LP-FPS-2027-3001';
    const token = signBookingToken(ref);
    mockFindFirstSubmission.mockResolvedValue({
      id: 'sub_lookup_1',
      referenceNumber: ref,
      fullName: 'Private Founder',
      companyName: 'Secret Holdings',
      email: 'private@secret.ae',
      scheduledReviewAt: new Date('2027-01-12T15:00:00+04:00'),
      zoomMeetingUrl: 'https://zoom.us/j/999999999',
    });

    const noTok = await request(app)
      .get(`/api/v1/scan/lookup?ref=${ref}`)
      .expect(200);
    expect(noTok.body.found).toBe(true);
    expect(noTok.body.submission.fullName).toBeUndefined();
    expect(noTok.body.submission.email).toBeUndefined();
    expect(noTok.body.submission.companyName).toBeUndefined();
    expect(noTok.body.submission.zoomJoinUrl).toBeUndefined();

    const withTok = await request(app)
      .get(`/api/v1/scan/lookup?ref=${ref}&t=${encodeURIComponent(token)}`)
      .expect(200);
    expect(withTok.body.found).toBe(true);
    expect(withTok.body.submission.fullName).toBe('Private Founder');
    expect(withTok.body.submission.email).toBe('private@secret.ae');
    expect(withTok.body.submission.companyName).toBe('Secret Holdings');
    expect(withTok.body.submission.zoomJoinUrl).toBe('https://zoom.us/j/999999999');
  });

  it('returns 409 ALREADY_CANCELLED and sends zero emails when cancelling an already cancelled booking', async () => {
    const ref = 'LP-FPS-2027-3002';
    const token = signBookingToken(ref);
    mockFindFirstSubmission.mockResolvedValue({
      id: 'sub_already_cancelled',
      referenceNumber: ref,
      email: 'already@cancelled.ae',
      fullName: 'Cancelled Founder',
      companyName: 'Done Corp',
      phone: null,
      scheduledReviewAt: null, // Already cancelled!
    });
    mockFindFirstScheduledEmail.mockResolvedValue({
      appointmentId: 'appt_done',
      contactEmail: 'already@cancelled.ae',
    });

    const res = await request(app)
      .post('/api/v1/booking/cancel')
      .send({ reference: ref, token })
      .expect(409);
    expect(res.body.error).toBe('ALREADY_CANCELLED');
    expect(mockCancelAppointment).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
});
