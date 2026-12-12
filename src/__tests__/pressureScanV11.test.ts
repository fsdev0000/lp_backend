import {
  evaluateFounderQualification,
  NOT_QUALIFIED_MESSAGE,
  signQualificationToken,
  verifyQualificationToken,
} from '../services/fpsQualificationService';
import {
  buildAdvisorDossierModules,
  computeContextualDiagnostics,
  parseAnswerScoreOrNa,
} from '../services/fpsDiagnosticsService';
import {
  buildFpsEmail01Completion,
  buildFpsEmail02BookingConfirmation,
  buildFpsEmail03PreSessionBriefing,
  buildFpsEmail04PostSessionSummary,
  computeCommunicationHash,
  isSafeToSendCommunication,
  editFpsCommunication,
  approveFpsCommunication,
  rescheduleFpsAppointmentComms,
  cancelFpsAppointmentComms,
  FPS_EMAIL_TYPES,
} from '../services/fpsCommunicationService';
import { prisma } from '../utils/prisma';

describe('Founder Pressure Scan V1.1 — Qualification Engine & Acceptance Tests (A–D, I, J)', () => {
  test('Test A — Independent founder with no employees (German Romanov profile): NOT_QUALIFIED & access denied', () => {
    const res = evaluateFounderQualification({
      founderRole: 'Founder / Owner',
      employeeBand: '0',
      usesExternalContractors: true, // External contractors must NOT count as employees
      revenueBand: 'Under €1 million',
      leadershipCount: 'None',
      delegationYesNo: 'No',
      primaryObjective: 'Accelerate business growth',
    });
    expect(res.status).toBe('NOT_QUALIFIED');
    expect(res.accessGranted).toBe(false);
    expect(res.declineMessage).toBe(NOT_QUALIFIED_MESSAGE);
    expect(res.normalized.usesExternalContractors).toBe(true);
  });

  test('Test B — Company with 7 employees and delegated leadership: MANUAL_REVIEW required', () => {
    const res = evaluateFounderQualification({
      founderRole: 'Founder / Owner',
      employeeBand: '5-9',
      revenueBand: '€1–5 million',
      leadershipCount: '1-2',
      delegationYesNo: 'Yes',
      primaryObjective: 'Reduce founder dependency',
    });
    expect(res.status).toBe('MANUAL_REVIEW');
    expect(res.accessGranted).toBe(false);
    expect(res.declineMessage).toBeNull();
  });

  test('Test C — Founder-led company with 25 employees, €8M revenue, delegated leadership: IDEAL_CLIENT_PROFILE', () => {
    const res = evaluateFounderQualification({
      founderRole: 'Founder / Owner',
      employeeBand: '10-25',
      revenueBand: '€5–10 million',
      leadershipCount: '3-5',
      delegationYesNo: 'Yes',
      primaryObjective: 'Strengthen leadership and execution',
    });
    expect(res.status).toBe('IDEAL_CLIENT_PROFILE');
    expect(res.accessGranted).toBe(true);
    expect(res.isPriority).toBe(true);
  });

  test('Test D — Company with 30 employees, €3M revenue, delegated leadership: QUALIFIED (outside ICP)', () => {
    const res = evaluateFounderQualification({
      founderRole: 'Co-founder',
      employeeBand: '26-50',
      revenueBand: '€1–5 million',
      leadershipCount: '3-5',
      delegationYesNo: 'Yes',
      primaryObjective: 'Improve profitability and performance',
    });
    expect(res.status).toBe('QUALIFIED');
    expect(res.accessGranted).toBe(true);
    expect(res.isPriority).toBe(false);
  });

  test('Test I — Meets employee & revenue thresholds but NO leadership or delegation: automatic access withheld', () => {
    const noLeadership = evaluateFounderQualification({
      founderRole: 'Founder / Owner',
      employeeBand: '26-50',
      revenueBand: '€5–10 million',
      leadershipCount: 'None',
      delegationYesNo: 'Yes',
      primaryObjective: 'Accelerate business growth',
    });
    expect(noLeadership.accessGranted).toBe(false);
    expect(noLeadership.status).toBe('NOT_QUALIFIED');

    const noDelegation = evaluateFounderQualification({
      founderRole: 'Founder / Owner',
      employeeBand: '26-50',
      revenueBand: '€5–10 million',
      leadershipCount: '1-2',
      delegationYesNo: 'No',
      primaryObjective: 'Accelerate business growth',
    });
    expect(noDelegation.accessGranted).toBe(false);
    expect(noDelegation.status).toBe('NOT_QUALIFIED');
  });

  test('Test J — Signed qualification tokens block direct access without valid token', () => {
    expect(verifyQualificationToken(undefined)).toBeNull();
    expect(verifyQualificationToken('invalid-token')).toBeNull();
    const token = signQualificationToken('qual-123', 'IDEAL_CLIENT_PROFILE');
    const verified = verifyQualificationToken(token);
    expect(verified).not.toBeNull();
    expect(verified?.qid).toBe('qual-123');
    expect(verified?.status).toBe('IDEAL_CLIENT_PROFILE');

    // Tampering fails verification
    expect(verifyQualificationToken(`${token}tampered`)).toBeNull();
  });

  test('International currency normalization maps AED/USD to EUR bands accurately', () => {
    // 25,000,000 AED * 0.25 = €6,250,000 -> EUR_5M_TO_10M -> IDEAL_CLIENT_PROFILE
    const res = evaluateFounderQualification({
      founderRole: 'Founder / Owner',
      employeeBand: '26-50',
      revenueBand: 'AED 25M',
      currency: 'AED',
      exactAnnualRevenueLocal: 25_000_000,
      leadershipCount: '3-5',
      delegationYesNo: 'Yes',
      primaryObjective: 'Accelerate business growth',
    });
    expect(res.normalized.revenueBandEur).toBe('EUR_5M_TO_10M');
    expect(res.status).toBe('IDEAL_CLIENT_PROFILE');
  });
});

describe('Founder Pressure Scan V1.1 — Contextual Diagnostics & German Romanov Safeguard', () => {
  test('N/A answers are excluded from scoring and never treated as low or high pressure', () => {
    const scores = [
      parseAnswerScoreOrNa(5, 1),
      parseAnswerScoreOrNa('N/A', 2), // Domain 1 mean = 5.0 (1 answered, 1 N/A)
      parseAnswerScoreOrNa({ notApplicable: true }, 3),
      parseAnswerScoreOrNa({ notApplicable: true }, 4), // Domain 2 = Not Applicable
      parseAnswerScoreOrNa(5, 5),
      parseAnswerScoreOrNa(2, 6), // Domain 3 divergent (spread = 3)
      parseAnswerScoreOrNa(3, 7),
      parseAnswerScoreOrNa(3, 8),
      parseAnswerScoreOrNa(5, 9),
      parseAnswerScoreOrNa(5, 10), // Domain 5 mean = 5.0 -> joint primary with Domain 1
    ];

    const diag = computeContextualDiagnostics(scores);
    expect(diag.answeredQuestionCount).toBe(7);
    expect(diag.naQuestionCount).toBe(3);
    expect(diag.domains[1].intensity).toBe('Not Applicable');
    expect(diag.domains[1].rawMean).toBeNull();
    expect(diag.isJointPrimary).toBe(true);
    expect(diag.primarySignalAreas).toEqual(['Founder Involvement', 'Operational Resilience']);
    expect(diag.divergentDomains).toContain('Execution');
  });

  test('Legacy / solo founder (German Romanov) does not receive management-team conclusions', () => {
    const diag = computeContextualDiagnostics([5, 5, 4, 4, 3, 3, 4, 4, 4, 4]);
    const { advisorIntelligence } = buildAdvisorDossierModules(diag, {
      qualificationStatus: 'LEGACY',
      employeeBand: '0',
    });
    expect(advisorIntelligence.contextualReviewRequired).toBe(true);
    expect(advisorIntelligence.confidentiality).toBe('ADVISOR_ONLY_CONFIDENTIAL');
    expect(advisorIntelligence.confirmedFindings.length).toBeGreaterThan(0);
    expect(advisorIntelligence.aiHypotheses[0]).toContain('requires manual context verification');
  });
});

describe('Founder Pressure Scan V1.1 — Communications & Acceptance Tests (E, F, G, H)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('Test F — Personalised message not approved cannot be sent', () => {
    const email03 = buildFpsEmail03PreSessionBriefing({
      firstName: 'Alex',
      companyName: 'Vertex',
      primaryFindings: ['Elevated Founder Involvement'],
      strategicQuestion: 'What decision rights need codifying?',
      reflectionQuestion: 'Which task will you delegate first?',
    });
    const gate = isSafeToSendCommunication({
      requiresApproval: true,
      status: 'pending_approval',
      subject: email03.subject,
      htmlBody: email03.htmlBody,
      approvedAt: null,
      approvedContentHash: null,
    });
    expect(gate.allowed).toBe(false);

    // Once approved with matching content hash, allowed
    const hash = computeCommunicationHash(email03.subject, email03.htmlBody);
    const approvedGate = isSafeToSendCommunication({
      requiresApproval: true,
      status: 'scheduled',
      subject: email03.subject,
      htmlBody: email03.htmlBody,
      approvedAt: new Date(),
      approvedContentHash: hash,
    });
    expect(approvedGate.allowed).toBe(true);
  });

  test('Test G — Editing an approved message invalidates approval and resets to pending_approval', async () => {
    const origSubject = 'Ahead of Today’s Strategic Review — Vertex';
    const origBody = '<p>Original approved body</p>';
    const origHash = computeCommunicationHash(origSubject, origBody);

    jest.spyOn(prisma.scheduledEmail, 'findUnique').mockResolvedValue({
      id: 'email-g-1',
      subject: origSubject,
      htmlBody: origBody,
      sendAt: new Date('2027-01-25T10:00:00Z'),
      status: 'scheduled',
      requiresApproval: true,
      contentVersion: 1,
      approvedContentHash: origHash,
      approvedAt: new Date(),
      approvedBy: 'lionel@leadersperformance.ae',
      auditLog: [],
    } as any);

    const updateSpy = jest
      .spyOn(prisma.scheduledEmail, 'update')
      .mockImplementation(async (args: any) => ({ id: 'email-g-1', ...args.data }) as any);

    const updated = await editFpsCommunication({
      emailId: 'email-g-1',
      htmlBody: '<p>Edited body after approval</p>',
      actorEmail: 'lionel@leadersperformance.ae',
    });

    expect(updateSpy).toHaveBeenCalled();
    expect(updated.status).toBe('pending_approval');
    expect(updated.approvedContentHash).toBeNull();
    expect(updated.approvedAt).toBeNull();
    expect(updated.contentVersion).toBe(2);
  });

  test('Test E — Rescheduling appointment updates Email 03 sendAt and flags validity check', async () => {
    const newAppt = new Date('2027-02-01T14:00:00Z');
    jest.spyOn(prisma.scheduledEmail, 'findMany').mockResolvedValue([
      {
        id: 'email-e-1',
        emailType: FPS_EMAIL_TYPES.EMAIL_03_PRE_SESSION_BRIEFING,
        status: 'scheduled',
        auditLog: [],
      } as any,
    ]);
    const updateSpy = jest.spyOn(prisma.scheduledEmail, 'update').mockResolvedValue({} as any);

    const count = await rescheduleFpsAppointmentComms({
      referenceNumber: 'LP-FPS-2026-TESTE',
      newAppointmentAt: newAppt,
    });

    expect(count).toBe(1);
    const updateCall = updateSpy.mock.calls[0][0] as any;
    expect(updateCall.data.sendAt.toISOString()).toBe('2027-02-01T12:00:00.000Z');
    expect(updateCall.data.validityCheckNeeded).toBe(true);
  });

  test('Test H — Cancelling appointment cancels all pending appointment-related communications', async () => {
    jest.spyOn(prisma.scheduledEmail, 'findMany').mockResolvedValue([
      { id: 'email-h-1', status: 'pending_approval', auditLog: [] } as any,
      { id: 'email-h-2', status: 'scheduled', auditLog: [] } as any,
    ]);
    const updateSpy = jest.spyOn(prisma.scheduledEmail, 'update').mockResolvedValue({} as any);

    const count = await cancelFpsAppointmentComms({
      referenceNumber: 'LP-FPS-2026-TESTH',
    });

    expect(count).toBe(2);
    expect((updateSpy.mock.calls[0][0] as any).data.status).toBe('cancelled');
    expect((updateSpy.mock.calls[1][0] as any).data.status).toBe('cancelled');
  });

  test('Approve communication binds hash and transitions to scheduled', async () => {
    jest.spyOn(prisma.scheduledEmail, 'findUnique').mockResolvedValue({
      id: 'email-app-1',
      subject: 'Subject',
      htmlBody: '<p>Body</p>',
      sendAt: new Date('2027-02-01T12:00:00Z'),
      status: 'pending_approval',
      contentVersion: 1,
      auditLog: [],
    } as any);
    const updateSpy = jest
      .spyOn(prisma.scheduledEmail, 'update')
      .mockImplementation(async (args: any) => ({ id: 'email-app-1', ...args.data }) as any);

    const approved = await approveFpsCommunication({
      emailId: 'email-app-1',
      actorEmail: 'lionel@leadersperformance.ae',
    });

    expect(updateSpy).toHaveBeenCalled();
    expect(approved.status).toBe('scheduled');
    expect(approved.approvedContentHash).toBe(computeCommunicationHash('Subject', '<p>Body</p>'));
    expect(approved.approvedBy).toBe('lionel@leadersperformance.ae');
  });

  test('Email 01, 02, 04 templates match required Section 9 subjects', () => {
    expect(buildFpsEmail01Completion({ firstName: 'Alex', bookingLink: 'https://leadersperformance.ae/book' }).subject).toBe(
      'Your Founder Pressure Scan — Next Step'
    );
    expect(
      buildFpsEmail02BookingConfirmation({
        firstName: 'Alex',
        appointmentDate: '21 Jan 2027',
        appointmentTimeAndTimezone: '10:00 GST',
        meetingDetails: 'https://zoom.us/j/123',
      }).subject
    ).toBe('Your Strategic Review Is Confirmed');
    expect(
      buildFpsEmail04PostSessionSummary({
        firstName: 'Alex',
        validatedFindings: ['Finding 1'],
        strategicPriorities: ['Priority 1'],
        recommendedNextStep: 'Next step',
      }).subject
    ).toBe('Strategic Review — Key Insights & Next Steps');
  });
});
