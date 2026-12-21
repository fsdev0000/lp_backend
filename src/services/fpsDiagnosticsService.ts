/**
 * Founder Pressure Scan V1.1 — Contextual Diagnostic Intelligence & Dossier Modules (B & C)
 *
 * Implements Sections 7, 8, and 11:
 * - Deterministic scoring excluding genuinely N/A answers (never scored as low or high by default)
 * - Configurable intensity classifications
 * - Joint primary signal identification & divergent response pattern detection
 * - Contextual Module B (Advisor Intelligence) strictly separating confirmedFindings vs. aiHypotheses
 * - Safeguard: Never auto-generates management/delegation conclusions for solo/legacy cases without context
 * - Module C (Session Preparation) default structure
 */

export const FPS_DOMAINS = [
  { key: 'founder_involvement', name: 'Founder Involvement', questionIndices: [0, 1] },
  { key: 'decision_making', name: 'Decision-Making', questionIndices: [2, 3] },
  { key: 'execution', name: 'Execution', questionIndices: [4, 5] },
  { key: 'leadership_ownership', name: 'Leadership Ownership', questionIndices: [6, 7] },
  { key: 'operational_resilience', name: 'Operational Resilience', questionIndices: [8, 9] },
] as const;

export interface IntensityThresholds {
  elevatedMin: number; // e.g. >= 4.0
  moderateMin: number; // e.g. >= 2.75
  jointPrimaryTolerance: number; // e.g. within 0.25 of top score
  divergentSpreadMin: number; // e.g. >= 2 points apart within same domain
}

export const DEFAULT_INTENSITY_THRESHOLDS: IntensityThresholds = {
  elevatedMin: 4.0,
  moderateMin: 2.75,
  jointPrimaryTolerance: 0.25,
  divergentSpreadMin: 2,
};

export interface DomainScoreDetail {
  key: string;
  name: string;
  answeredCount: number;
  naCount: number;
  rawMean: number | null; // null if both questions were N/A
  normalised: number | null; // 0-100 scale
  intensity: 'Elevated' | 'Moderate' | 'Low' | 'Not Applicable';
  divergent: boolean;
  spread: number;
}

export interface DiagnosticSummary {
  overallRawMean: number;
  overallNormalised: number;
  answeredQuestionCount: number;
  naQuestionCount: number;
  domains: DomainScoreDetail[];
  primarySignalAreas: string[];
  isJointPrimary: boolean;
  divergentDomains: string[];
  signalClassification: string;
}

/**
 * Parses an answer item into integer 1..5 or null (for explicit N/A).
 * Throws on invalid non-N/A values.
 */
export function parseAnswerScoreOrNa(item: any, questionNumber: number): number | null {
  if (item === null || item === undefined) {
    throw new Error(`Question ${questionNumber} answer is missing.`);
  }
  let val: any = item;
  if (typeof item === 'object') {
    if (item.notApplicable === true || item.na === true) return null;
    val = item.score ?? item.value ?? item.rating ?? item.answer ?? item.val;
  }
  if (typeof val === 'string' && ['na', 'n/a', 'not_applicable', 'not applicable'].includes(val.trim().toLowerCase())) {
    return null;
  }
  if (typeof val !== 'number' || Number.isNaN(val) || !Number.isInteger(val) || val < 1 || val > 5) {
    throw new Error(`Question ${questionNumber} score must be an integer 1–5 or "N/A".`);
  }
  return val;
}

/**
 * Deterministic V1.1 scoring engine with N/A exclusion, joint primary signals, and divergent pattern detection.
 */
export function computeContextualDiagnostics(
  scores: (number | null)[],
  thresholds: IntensityThresholds = DEFAULT_INTENSITY_THRESHOLDS
): DiagnosticSummary {
  if (!Array.isArray(scores) || scores.length !== 10) {
    throw new Error('Exactly 10 question slots (1–5 or N/A) are required.');
  }

  const domains: DomainScoreDetail[] = FPS_DOMAINS.map((domain) => {
    const vals = domain.questionIndices
      .map((i) => scores[i])
      .filter((v): v is number => typeof v === 'number');
    const naCount = domain.questionIndices.length - vals.length;

    if (vals.length === 0) {
      return {
        key: domain.key,
        name: domain.name,
        answeredCount: 0,
        naCount,
        rawMean: null,
        normalised: null,
        intensity: 'Not Applicable',
        divergent: false,
        spread: 0,
      };
    }

    const rawMean = Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(2));
    const normalised = Number((((rawMean - 1) / 4) * 100).toFixed(1));
    const spread = vals.length === 2 ? Math.abs(vals[0] - vals[1]) : 0;
    const divergent = spread >= thresholds.divergentSpreadMin;

    let intensity: DomainScoreDetail['intensity'] = 'Low';
    if (rawMean >= thresholds.elevatedMin) intensity = 'Elevated';
    else if (rawMean >= thresholds.moderateMin) intensity = 'Moderate';

    return {
      key: domain.key,
      name: domain.name,
      answeredCount: vals.length,
      naCount,
      rawMean,
      normalised,
      intensity,
      divergent,
      spread,
    };
  });

  const validScores = scores.filter((v): v is number => typeof v === 'number');
  if (validScores.length === 0) {
    throw new Error('At least one assessment question must be answered (cannot be all N/A).');
  }

  const overallRawMean = Number(
    (validScores.reduce((a, b) => a + b, 0) / validScores.length).toFixed(2)
  );
  const overallNormalised = Number((((overallRawMean - 1) / 4) * 100).toFixed(1));

  const scoredDomains = domains.filter((d) => d.rawMean !== null);
  const maxMean = Math.max(...scoredDomains.map((d) => d.rawMean as number));
  const primaryDomains = scoredDomains.filter(
    (d) => (d.rawMean as number) >= maxMean - thresholds.jointPrimaryTolerance
  );
  const primarySignalAreas = primaryDomains.map((d) => d.name);
  const isJointPrimary = primarySignalAreas.length > 1;
  const divergentDomains = scoredDomains.filter((d) => d.divergent).map((d) => d.name);

  let signalClassification = 'Low Structural Pressure';
  if (overallRawMean >= thresholds.elevatedMin) signalClassification = 'Elevated Structural Pressure';
  else if (overallRawMean >= thresholds.moderateMin) signalClassification = 'Moderate Structural Pressure';

  return {
    overallRawMean,
    overallNormalised,
    answeredQuestionCount: validScores.length,
    naQuestionCount: scores.length - validScores.length,
    domains,
    primarySignalAreas,
    isJointPrimary,
    divergentDomains,
    signalClassification,
  };
}

import { resolveOptionalPressureReasonLabel } from '../utils/pressureReasonLabels';

export interface OrganisationalContext {
  qualificationStatus?: string;
  employeeBand?: string;
  usesExternalContractors?: boolean;
  revenueBandEur?: string;
  leadershipCount?: string;
  delegationYesNo?: string;
  primaryObjective?: string;
  additionalObjectives?: string[];
  initialReason?: string;
  additionalReasons?: string[];
  companyName?: string;
}

export interface AdvisorIntelligenceModule {
  generatedAt: string;
  confidentiality: 'ADVISOR_ONLY_CONFIDENTIAL';
  organisationalContextSummary: string;
  contextualReviewRequired: boolean;
  objectives?: { primary: string | null; additional: string[] };
  initialReasons?: { primary: string | null; additional: string[] };
  confirmedFindings: string[];
  aiHypotheses: string[]; // Explicitly separated from confirmed findings (Section 7)
  crossDomainPatterns: string[];
  alternativeExplanations: string[];
  businessImplications: string[];
  missingInformation: string[];
  strategicOpportunities: string[];
  resetBlueprintAlignment: Array<{ pillar: 'Rhythm' | 'Energy' | 'Systems' | 'Execution' | 'Tracking'; focus: string }>;
  recommendedNextSteps: string[];
}

export interface SessionPreparationModule {
  agenda: string[];
  discoveryQuestions: string[];
  hypothesesToValidate: string[];
  advisorNotes: string;
  agreedActions: string[];
  completedAt: string | null;
  completedBy: string | null;
}

/**
 * Builds Module B (Confidential Advisor Intelligence) & Module C (Session Preparation).
 * Enforces Section 11 safeguard: solo / legacy scans without organisational context do NOT receive
 * automated management-team or delegation conclusions.
 */
export function buildAdvisorDossierModules(
  diagnostics: DiagnosticSummary,
  context: OrganisationalContext
): { advisorIntelligence: AdvisorIntelligenceModule; sessionPreparation: SessionPreparationModule } {
  const isLegacyOrUnqualified =
    !context.qualificationStatus ||
    context.qualificationStatus === 'LEGACY' ||
    context.qualificationStatus === 'NOT_QUALIFIED' ||
    context.employeeBand === '0' ||
    context.employeeBand === '1-4';

  const confirmedFindings: string[] = [
    `Overall structural pressure score: ${diagnostics.overallRawMean}/5 (${diagnostics.overallNormalised}/100) across ${diagnostics.answeredQuestionCount} answered questions (${diagnostics.naQuestionCount} marked N/A).`,
    diagnostics.isJointPrimary
      ? `Joint primary signal areas detected: ${diagnostics.primarySignalAreas.join(' & ')}.`
      : `Primary signal area: ${diagnostics.primarySignalAreas[0]}.`,
  ];

  if (diagnostics.divergentDomains.length > 0) {
    confirmedFindings.push(
      `Divergent response patterns observed within: ${diagnostics.divergentDomains.join(', ')}.`
    );
  }

  const additionalObjectives = Array.isArray(context.additionalObjectives)
    ? context.additionalObjectives.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const primaryObjective = (context.primaryObjective || '').trim() || null;
  const primaryReasonLabel = resolveOptionalPressureReasonLabel(context.initialReason);
  const additionalReasonLabels = Array.isArray(context.additionalReasons)
    ? context.additionalReasons
        .map((k) => resolveOptionalPressureReasonLabel(k))
        .filter((v): v is string => Boolean(v))
    : [];

  // Safeguard for solo founders / legacy scans without org context (Section 11 — German Romanov test case)
  if (isLegacyOrUnqualified) {
    const contextLines = [
      'Legacy or non-qualified profile without confirmed delegated management structure. Organisational and management-team conclusions are intentionally withheld.',
    ];
    if (primaryObjective) contextLines.push(`Primary objective: ${primaryObjective}.`);
    if (additionalObjectives.length > 0) contextLines.push(`Additional objectives: ${additionalObjectives.join('; ')}.`);
    if (primaryReasonLabel) contextLines.push(`Primary initial reason: ${primaryReasonLabel}.`);
    if (additionalReasonLabels.length > 0) contextLines.push(`Additional initial reasons: ${additionalReasonLabels.join('; ')}.`);

    const advisorIntelligence: AdvisorIntelligenceModule = {
      generatedAt: new Date().toISOString(),
      confidentiality: 'ADVISOR_ONLY_CONFIDENTIAL',
      organisationalContextSummary: contextLines.join(' '),
      contextualReviewRequired: true,
      objectives: { primary: primaryObjective, additional: additionalObjectives },
      initialReasons: { primary: primaryReasonLabel, additional: additionalReasonLabels },
      confirmedFindings,
      aiHypotheses: [
        'Hypothesis (requires manual context verification): Elevated founder-involvement scores may reflect an independent/solo operating model rather than organisational inefficiency.',
      ],
      crossDomainPatterns: [],
      alternativeExplanations: [
        'Business operates without employees or delegated management layers, making centralised decision-making inherent to the model.',
      ],
      businessImplications: ['Manual advisor context review required before interpreting scores.'],
      missingInformation: [
        'Confirmed employee count (excluding founders and external contractors)',
        'Presence of non-founder management/functional leaders',
        'Current operational delegation model and annual revenue band',
      ],
      strategicOpportunities: ['Clarify whether the founder plans to build a delegated team or stay lean.'],
      resetBlueprintAlignment: [
        { pillar: 'Rhythm', focus: 'Clarify personal operating cadence before organisational scaling.' },
      ],
      recommendedNextSteps: ['Conduct manual contextual review before drawing organisational conclusions.'],
    };

    return {
      advisorIntelligence,
      sessionPreparation: {
        agenda: [
          '1. Clarify current company structure (employees vs. contractors)',
          '2. Review raw scan responses in context of business model',
          '3. Determine whether a Leaders Performance programme is appropriate',
        ],
        discoveryQuestions: [
          'How is delivery currently structured between you and any external contractors?',
          'Are you intending to build an internal leadership team in the next 12 months?',
        ],
        hypothesesToValidate: advisorIntelligence.aiHypotheses,
        advisorNotes: '',
        agreedActions: [],
        completedAt: null,
        completedBy: null,
      },
    };
  }

  // Qualified company contextual intelligence
  const orgSummaryParts = [
    `Founder-led organisation (${context.employeeBand || '10+'} employees${
      context.usesExternalContractors ? ' + external contractors' : ''
    }, ${context.revenueBandEur || '€1M+'} EUR, ${context.leadershipCount || '1+'} non-founder leaders, delegation: ${
      context.delegationYesNo || 'Yes'
    }).`,
    `Primary objective: ${primaryObjective || 'Growth'}.`,
    `Additional objectives: ${additionalObjectives.length > 0 ? additionalObjectives.join('; ') : 'None'}.`,
  ];
  if (primaryReasonLabel) orgSummaryParts.push(`Primary initial reason: ${primaryReasonLabel}.`);
  if (additionalReasonLabels.length > 0) {
    orgSummaryParts.push(`Additional initial reasons: ${additionalReasonLabels.join('; ')}.`);
  }
  const orgSummary = orgSummaryParts.join(' ');

  const isLowOverall = diagnostics.overallRawMean < 2.5;
  const isModerateOverall = diagnostics.overallRawMean >= 2.5 && diagnostics.overallRawMean < 3.5;

  const aiHypotheses: string[] = diagnostics.primarySignalAreas.map((area) => {
    const domain = diagnostics.domains.find((d) => d.name === area);
    const domainMean = domain?.rawMean ?? diagnostics.overallRawMean;
    if (domainMean < 2.5) {
      return `AI Hypothesis (${area}): Reported pressure in ${area} is currently low (${domainMean}/5) within a ${context.employeeBand}-employee organisation. Confirm whether delegation and leadership structures are genuinely mature or whether responses reflect an optimistic self-assessment.`;
    }
    if (domainMean < 3.5) {
      return `AI Hypothesis (${area}): Moderate pressure in ${area} (${domainMean}/5) within a ${context.employeeBand}-employee organisation suggests early structural friction as the company scales (${context.revenueBandEur}).`;
    }
    return `AI Hypothesis (${area}): Elevated pressure in ${area} (${domainMean}/5) within a ${context.employeeBand}-employee organisation suggests decision rights or operating cadence have not scaled with revenue (${context.revenueBandEur}).`;
  });

  const crossDomainPatterns: string[] = [];
  if (diagnostics.isJointPrimary && !isLowOverall) {
    crossDomainPatterns.push(
      `Coupled pressure between ${diagnostics.primarySignalAreas.join(' and ')} indicates structural bottlenecks reinforcing each other across leadership and execution.`
    );
  } else if (isLowOverall) {
    crossDomainPatterns.push(
      'Uniformly low pressure across domains suggests either strong operational stability or potential under-reporting of emerging growth constraints.'
    );
  }
  if (diagnostics.divergentDomains.length > 0) {
    crossDomainPatterns.push(
      `Divergent answers inside ${diagnostics.divergentDomains.join(', ')} suggest uneven capability across teams or selective delegation.`
    );
  }

  const advisorIntelligence: AdvisorIntelligenceModule = {
    generatedAt: new Date().toISOString(),
    confidentiality: 'ADVISOR_ONLY_CONFIDENTIAL',
    organisationalContextSummary: orgSummary,
    contextualReviewRequired: false,
    objectives: { primary: primaryObjective, additional: additionalObjectives },
    initialReasons: { primary: primaryReasonLabel, additional: additionalReasonLabels },
    confirmedFindings,
    aiHypotheses,
    crossDomainPatterns,
    alternativeExplanations: [
      isLowOverall
        ? 'Current operations may be stable at present scale, with latent bottlenecks only surfacing during the next growth or expansion phase.'
        : 'Recent rapid growth, a key leadership vacancy, or a temporary major client transition may be elevating short-term pressure.',
      context.usesExternalContractors
        ? 'Reliance on external contractors may be creating coordination overhead distinct from internal employee management.'
        : 'Internal role clarity and meeting cadence may not yet be formally documented.',
    ],
    businessImplications: [
      isLowOverall
        ? `Low current friction creates a favourable window to proactively strengthen ${diagnostics.primarySignalAreas.join(' / ')} ahead of "${
            context.primaryObjective || 'future expansion'
          }".`
        : `${isModerateOverall ? 'Emerging' : 'Sustained'} pressure in ${diagnostics.primarySignalAreas.join(' / ')} directly impacts the stated objective: "${
            context.primaryObjective || 'scaling sustainably'
          }".`,
    ],
    missingInformation: [
      'Tenure and decision authority of the current leadership team',
      'Weekly breakdown of founder hours spent on operational vs. strategic work',
      'Recent 90-day commercial or delivery bottlenecks',
    ],
    strategicOpportunities: [
      `Establishing clear decision boundaries and operating rhythm around ${diagnostics.primarySignalAreas[0]} can unlock immediate executive bandwidth.`,
    ],
    resetBlueprintAlignment: [
      { pillar: 'Rhythm', focus: 'Establish predictable weekly leadership cadence and decision rhythms.' },
      { pillar: 'Energy', focus: 'Protect founder cognitive capacity from operational escalations.' },
      { pillar: 'Systems', focus: 'Document decision rights and scalable operational ownership.' },
      { pillar: 'Execution', focus: 'Translate strategic priorities into accountable 30-day leadership outcomes.' },
      { pillar: 'Tracking', focus: 'Measure delegation progress and leadership KPIs weekly.' },
    ],
    recommendedNextSteps: [
      'Validate primary signal hypotheses during the 30-minute Strategic Review.',
      'Identify the top 2–3 structural priorities and evaluate RESET Blueprint® fit.',
    ],
  };

  const sessionPreparation: SessionPreparationModule = {
    agenda: [
      '1. Context check: confirm team structure, leadership roles, and 12-month objective (5 min)',
      `2. Validate primary pressure signal(s): ${diagnostics.primarySignalAreas.join(' & ')} (10 min)`,
      '3. Explore root causes, divergent patterns, and alternative explanations (10 min)',
      '4. Agree top strategic priorities and recommended next step (5 min)',
    ],
    discoveryQuestions: [
      `Where in ${diagnostics.primarySignalAreas[0]} are decisions still coming back to you despite having ${context.leadershipCount} leaders?`,
      ...(diagnostics.divergentDomains.length > 0
        ? [
            `In ${diagnostics.divergentDomains[0]}, your responses showed a noticeable contrast — what works well there versus where does it break down?`,
          ]
        : []),
      `If you resolved the top bottleneck over the next 90 days, how would that accelerate "${context.primaryObjective}"?`,
    ],
    hypothesesToValidate: aiHypotheses,
    advisorNotes: '',
    agreedActions: [],
    completedAt: null,
    completedBy: null,
  };

  return { advisorIntelligence, sessionPreparation };
}
