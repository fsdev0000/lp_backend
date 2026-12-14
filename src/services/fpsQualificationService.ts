import crypto from 'crypto';

/**
 * Founder Pressure Scan V1.1 — Configurable Qualification Engine
 *
 * Implements Sections 2, 4, 5, 6, 11 of Founder Pressure Scan V1.1:
 * - Deterministic, configurable business rules (no hardcoded thresholds)
 * - Non-overlapping EUR revenue boundaries + international currency normalization
 * - Strict separation between employee count and external contractors
 * - Signed qualification tokens to prevent direct-URL bypass (Test J)
 */

export const QUALIFICATION_RULE_VERSION = '1.1.0';

export const NOT_QUALIFIED_MESSAGE =
  'Thank you for exploring the Founder Pressure Scan. This assessment is specifically designed for established founder-led organisations with existing teams and leadership responsibilities. Based on your responses, other resources, tools and programmes within Leaders Performance may be better suited to your current business situation and future ambitions. We invite you to explore our free Knowledge Centre and discover what aligns with your personal and professional development.';

export type FounderRoleOption =
  | 'Founder / Owner'
  | 'Co-founder'
  | 'CEO of a founder-led company'
  | 'Other';

export type EmployeeBandOption =
  | '0'
  | '1-4'
  | '5-9'
  | '10-25'
  | '26-50'
  | '51-70'
  | '71-150'
  | '151+';

export type RevenueBandEurKey =
  | 'UNDER_1M' // < €1,000,000
  | 'EUR_1M_TO_5M' // €1,000,000 to < €5,000,000
  | 'EUR_5M_TO_10M' // €5,000,000 to < €10,000,000
  | 'EUR_10M_TO_25M' // €10,000,000 to < €25,000,000
  | 'EUR_25M_TO_50M' // €25,000,000 to <= €50,000,000
  | 'OVER_50M'; // > €50,000,000

export type LeadershipCountOption = 'None' | '1-2' | '3-5' | '6+';
export type DelegationOption = 'Yes' | 'No';

export type PrimaryObjectiveOption =
  | 'Accelerate business growth'
  | 'Reduce founder dependency'
  | 'Strengthen leadership and execution'
  | 'Improve profitability and performance'
  | 'Prepare for succession or exit'
  | 'Maintain current business operations';

export type QualificationStatus =
  | 'IDEAL_CLIENT_PROFILE'
  | 'QUALIFIED'
  | 'MANUAL_REVIEW'
  | 'NOT_QUALIFIED';

export interface QualificationRulesConfig {
  ruleVersion: string;
  minEmployeesAutomatic: number;
  minEmployeesManualReview: number;
  idealEmployeesMin: number;
  idealEmployeesMax: number;
  minRevenueEur: number;
  idealRevenueMinEur: number;
  idealRevenueMaxEur: number;
  allowedFounderRoles: FounderRoleOption[];
  idealObjectives: PrimaryObjectiveOption[];
}

export const DEFAULT_QUALIFICATION_RULES: QualificationRulesConfig = {
  ruleVersion: QUALIFICATION_RULE_VERSION,
  minEmployeesAutomatic: 10,
  minEmployeesManualReview: 5,
  idealEmployeesMin: 10,
  idealEmployeesMax: 70,
  minRevenueEur: 1_000_000,
  idealRevenueMinEur: 5_000_000,
  idealRevenueMaxEur: 50_000_000,
  allowedFounderRoles: ['Founder / Owner', 'Co-founder', 'CEO of a founder-led company'],
  idealObjectives: [
    'Accelerate business growth',
    'Reduce founder dependency',
    'Strengthen leadership and execution',
    'Improve profitability and performance',
    'Prepare for succession or exit',
  ],
};

/** Non-overlapping numeric bounds for employee bands (excl. founders; contractors excluded). */
export const EMPLOYEE_BAND_BOUNDS: Record<EmployeeBandOption, { min: number; max: number | null }> = {
  '0': { min: 0, max: 0 },
  '1-4': { min: 1, max: 4 },
  '5-9': { min: 5, max: 9 },
  '10-25': { min: 10, max: 25 },
  '26-50': { min: 26, max: 50 },
  '51-70': { min: 51, max: 70 },
  '71-150': { min: 71, max: 150 },
  '151+': { min: 151, max: null },
};

/** Non-overlapping EUR revenue boundaries (min inclusive, max exclusive except OVER_50M). */
export const REVENUE_BAND_EUR_BOUNDS: Record<
  RevenueBandEurKey,
  { label: string; minEur: number; maxEurExclusive: number | null }
> = {
  UNDER_1M: { label: 'Under €1 million', minEur: 0, maxEurExclusive: 1_000_000 },
  EUR_1M_TO_5M: { label: '€1–5 million', minEur: 1_000_000, maxEurExclusive: 5_000_000 },
  EUR_5M_TO_10M: { label: '€5–10 million', minEur: 5_000_000, maxEurExclusive: 10_000_000 },
  EUR_10M_TO_25M: { label: '€10–25 million', minEur: 10_000_000, maxEurExclusive: 25_000_000 },
  EUR_25M_TO_50M: { label: '€25–50 million', minEur: 25_000_000, maxEurExclusive: 50_000_001 },
  OVER_50M: { label: 'Over €50 million', minEur: 50_000_001, maxEurExclusive: null },
};

/** Reference FX rates to EUR for international qualification normalization (configurable via env if needed). */
const FX_TO_EUR: Record<string, number> = {
  EUR: 1.0,
  USD: 0.92,
  GBP: 1.17,
  AED: 0.25,
  SAR: 0.245,
  CHF: 1.05,
  CAD: 0.67,
  AUD: 0.60,
};

export function normalizeEmployeeBand(raw: string): EmployeeBandOption | null {
  const s = (raw || '').trim().replace(/[–—]/g, '-').replace(/\s+/g, '');
  const map: Record<string, EmployeeBandOption> = {
    '0': '0',
    '1-4': '1-4',
    '5-9': '5-9',
    '10-25': '10-25',
    '26-50': '26-50',
    '51-70': '51-70',
    '71-150': '71-150',
    '151+': '151+',
  };
  return map[s] ?? null;
}

export function normalizeRevenueBandToEur(
  rawBand: string,
  currency: string = 'EUR',
  exactAmountLocal?: number
): { revenueBandEur: RevenueBandEurKey; originalCurrency: string } | null {
  const curr = (currency || 'EUR').trim().toUpperCase();
  const fx = FX_TO_EUR[curr] ?? 1.0;

  if (typeof exactAmountLocal === 'number' && Number.isFinite(exactAmountLocal) && exactAmountLocal >= 0) {
    const eur = exactAmountLocal * fx;
    if (eur < 1_000_000) return { revenueBandEur: 'UNDER_1M', originalCurrency: curr };
    if (eur < 5_000_000) return { revenueBandEur: 'EUR_1M_TO_5M', originalCurrency: curr };
    if (eur < 10_000_000) return { revenueBandEur: 'EUR_5M_TO_10M', originalCurrency: curr };
    if (eur < 25_000_000) return { revenueBandEur: 'EUR_10M_TO_25M', originalCurrency: curr };
    if (eur <= 50_000_000) return { revenueBandEur: 'EUR_25M_TO_50M', originalCurrency: curr };
    return { revenueBandEur: 'OVER_50M', originalCurrency: curr };
  }

  const key = (rawBand || '').trim().toUpperCase();
  if (key in REVENUE_BAND_EUR_BOUNDS) {
    return { revenueBandEur: key as RevenueBandEurKey, originalCurrency: curr };
  }

  const clean = (rawBand || '').trim().toLowerCase().replace(/[–—]/g, '-').replace(/\s+/g, ' ');
  const labelMap: Record<string, RevenueBandEurKey> = {
    'under €1 million': 'UNDER_1M',
    'under €1m': 'UNDER_1M',
    '€1-5 million': 'EUR_1M_TO_5M',
    '€1m-€5m': 'EUR_1M_TO_5M',
    '€5-10 million': 'EUR_5M_TO_10M',
    '€5m-€10m': 'EUR_5M_TO_10M',
    '€10-25 million': 'EUR_10M_TO_25M',
    '€10m-€25m': 'EUR_10M_TO_25M',
    '€25-50 million': 'EUR_25M_TO_50M',
    '€25m-€50m': 'EUR_25M_TO_50M',
    'over €50 million': 'OVER_50M',
    '€50m+': 'OVER_50M',
  };
  const direct = labelMap[clean];
  if (!direct) return null;

  // If non-EUR currency band label was chosen, normalize midpoint to EUR band
  if (curr !== 'EUR' && fx !== 1.0) {
    const midpoints: Record<RevenueBandEurKey, number> = {
      UNDER_1M: 500_000,
      EUR_1M_TO_5M: 3_000_000,
      EUR_5M_TO_10M: 7_500_000,
      EUR_10M_TO_25M: 17_500_000,
      EUR_25M_TO_50M: 37_500_000,
      OVER_50M: 75_000_000,
    };
    return normalizeRevenueBandToEur('', curr, midpoints[direct]);
  }

  return { revenueBandEur: direct, originalCurrency: curr };
}

export interface QualificationInput {
  founderRole: string;
  employeeBand: string;
  usesExternalContractors?: boolean;
  contractorDetails?: string;
  revenueBand: string;
  currency?: string;
  exactAnnualRevenueLocal?: number;
  leadershipCount: string;
  delegationYesNo: string;
  primaryObjective: string;
}

export interface QualificationEvaluation {
  status: QualificationStatus;
  accessGranted: boolean;
  isPriority: boolean;
  ruleVersion: string;
  outcomeReason: string;
  declineMessage: string | null;
  normalized: {
    founderRole: string;
    employeeBand: EmployeeBandOption;
    usesExternalContractors: boolean;
    revenueBandEur: RevenueBandEurKey;
    originalCurrency: string;
    leadershipCount: LeadershipCountOption;
    delegationYesNo: DelegationOption;
    primaryObjective: string;
  };
}

/**
 * Deterministic Qualification Engine (Sections 2 & 5)
 *
 * Rules:
 * - Status D (NOT_QUALIFIED): < 5 employees (0 or 1-4), OR missing leadership ('None'), OR no delegation ('No'),
 *   OR non-founder-led role ('Other') when below automatic criteria.
 * - Status C (MANUAL_REVIEW): 5-9 employees WITH leadership (>=1) and delegation ('Yes'); OR >=10 employees +
 *   leadership + delegation but Under €1M revenue or 'Other' role.
 * - Status A (IDEAL_CLIENT_PROFILE): Meets all minimum criteria AND 10-70 employees AND €5M-€50M EUR AND ideal objective.
 * - Status B (QUALIFIED): Meets all minimum criteria (founder-led role, >=10 employees, >=€1M EUR, >=1 leader, delegation Yes).
 */
export function evaluateFounderQualification(
  input: QualificationInput,
  rules: QualificationRulesConfig = DEFAULT_QUALIFICATION_RULES
): QualificationEvaluation {
  const empBand = normalizeEmployeeBand(input.employeeBand);
  if (!empBand) {
    throw new Error(`Invalid employeeBand: "${input.employeeBand}".`);
  }

  const revNorm = normalizeRevenueBandToEur(
    input.revenueBand,
    input.currency || 'EUR',
    input.exactAnnualRevenueLocal
  );
  if (!revNorm) {
    throw new Error(`Invalid revenueBand: "${input.revenueBand}".`);
  }

  const leadership = (input.leadershipCount || '').trim().replace(/[–—]/g, '-') as LeadershipCountOption;
  if (!['None', '1-2', '3-5', '6+'].includes(leadership)) {
    throw new Error(`Invalid leadershipCount: "${input.leadershipCount}".`);
  }

  const delegation = (input.delegationYesNo || '').trim() as DelegationOption;
  if (!['Yes', 'No'].includes(delegation)) {
    throw new Error(`Invalid delegationYesNo: "${input.delegationYesNo}".`);
  }

  const role = (input.founderRole || '').trim();
  const objective = (input.primaryObjective || '').trim().replace(/\.$/, '');
  const usesExternalContractors = Boolean(input.usesExternalContractors);

  const normalized = {
    founderRole: role,
    employeeBand: empBand,
    usesExternalContractors,
    revenueBandEur: revNorm.revenueBandEur,
    originalCurrency: revNorm.originalCurrency,
    leadershipCount: leadership,
    delegationYesNo: delegation,
    primaryObjective: objective,
  };

  const empBounds = EMPLOYEE_BAND_BOUNDS[empBand];
  const revBounds = REVENUE_BAND_EUR_BOUNDS[revNorm.revenueBandEur];

  const hasFounderRole = rules.allowedFounderRoles.includes(role as FounderRoleOption);
  const hasLeadership = leadership !== 'None';
  const hasDelegation = delegation === 'Yes';
  const meetsMinRevenue = revBounds.minEur >= rules.minRevenueEur;
  const meetsMinEmployees = empBounds.min >= rules.minEmployeesAutomatic;
  const meetsManualEmployees = empBounds.min >= rules.minEmployeesManualReview;

  // Hard disqualifier 1: Fewer than 5 employees (0 or 1-4) — contractors never substitute for employees
  if (!meetsManualEmployees) {
    return {
      status: 'NOT_QUALIFIED',
      accessGranted: false,
      isPriority: false,
      ruleVersion: rules.ruleVersion,
      outcomeReason: `Employee count (${empBand}, excluding founders and external contractors) is below the minimum threshold of ${rules.minEmployeesManualReview}.`,
      declineMessage: NOT_QUALIFIED_MESSAGE,
      normalized,
    };
  }

  // Hard disqualifier 2: No leadership structure or no operational delegation (Test I)
  if (!hasLeadership || !hasDelegation) {
    const missing: string[] = [];
    if (!hasLeadership) missing.push('non-founder leadership structure');
    if (!hasDelegation) missing.push('delegated operational responsibilities');
    return {
      status: 'NOT_QUALIFIED',
      accessGranted: false,
      isPriority: false,
      ruleVersion: rules.ruleVersion,
      outcomeReason: `Automatic access withheld: missing ${missing.join(' and ')}.`,
      declineMessage: NOT_QUALIFIED_MESSAGE,
      normalized,
    };
  }

  // Status C: Manual Review Required (5-9 employees with leadership & delegation, OR >=10 employees with under €1M or 'Other' role)
  if (!meetsMinEmployees || !meetsMinRevenue || !hasFounderRole) {
    const reasons: string[] = [];
    if (!meetsMinEmployees) reasons.push(`employee band ${empBand} (5–9 advisor review tier)`);
    if (!meetsMinRevenue) reasons.push(`annual revenue ${revBounds.label} (below €1M automatic threshold)`);
    if (!hasFounderRole) reasons.push(`role "${role}" requires advisor confirmation of founder-led structure`);
    return {
      status: 'MANUAL_REVIEW',
      accessGranted: false,
      isPriority: false,
      ruleVersion: rules.ruleVersion,
      outcomeReason: `Manual advisor qualification required: ${reasons.join('; ')}.`,
      declineMessage: null,
      normalized,
    };
  }

  // Status A: Ideal Client Profile (10-70 employees, €5M-€50M EUR, ideal growth/leadership objective)
  const inIdealEmployees =
    empBounds.min >= rules.idealEmployeesMin &&
    empBounds.max !== null &&
    empBounds.max <= rules.idealEmployeesMax;
  const inIdealRevenue =
    revBounds.minEur >= rules.idealRevenueMinEur &&
    revBounds.maxEurExclusive !== null &&
    revBounds.maxEurExclusive <= rules.idealRevenueMaxEur + 1;
  const inIdealObjective = rules.idealObjectives.includes(objective as PrimaryObjectiveOption);

  if (inIdealEmployees && inIdealRevenue && inIdealObjective) {
    return {
      status: 'IDEAL_CLIENT_PROFILE',
      accessGranted: true,
      isPriority: true,
      ruleVersion: rules.ruleVersion,
      outcomeReason: `Meets Ideal Client Profile (${empBand} employees, ${revBounds.label} EUR, delegated leadership structure, "${objective}").`,
      declineMessage: null,
      normalized,
    };
  }

  // Status B: Qualified (meets minimum automatic criteria outside ideal commercial profile)
  return {
    status: 'QUALIFIED',
    accessGranted: true,
    isPriority: false,
    ruleVersion: rules.ruleVersion,
    outcomeReason: `Meets minimum qualification criteria (${empBand} employees, ${revBounds.label} EUR, delegated leadership structure), outside primary Ideal Client Profile band.`,
    declineMessage: null,
    normalized,
  };
}

/**
 * Signed qualification access token (HMAC-SHA256) preventing direct-URL bypass (Test J).
 * Scoped to qualificationId + status + expiry (default 14 days).
 */
const EPHEMERAL_TEST_SECRET =
  process.env.NODE_ENV === 'test' ? crypto.randomBytes(32).toString('hex') : '';

function getSigningSecret(): string {
  const secret =
    process.env.FPS_QUALIFICATION_SECRET ||
    process.env.JWT_SECRET ||
    process.env.SESSION_SECRET;
  if (secret && secret.trim().length >= 16) {
    return secret.trim();
  }
  if (process.env.NODE_ENV === 'test' && EPHEMERAL_TEST_SECRET) {
    return EPHEMERAL_TEST_SECRET;
  }
  throw new Error(
    'FPS_QUALIFICATION_SECRET (or JWT_SECRET / SESSION_SECRET, >= 16 chars) must be configured to sign/verify qualification tokens.'
  );
}

export interface QualificationTokenPayload {
  qid: string;
  status: 'IDEAL_CLIENT_PROFILE' | 'QUALIFIED' | 'MANUAL_APPROVED';
  exp: number;
}

export function signQualificationToken(
  qualificationId: string,
  status: QualificationTokenPayload['status'],
  ttlDays: number = 14
): string {
  const payload: QualificationTokenPayload = {
    qid: qualificationId,
    status,
    exp: Math.floor(Date.now() / 1000) + ttlDays * 24 * 60 * 60,
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getSigningSecret()).update(body).digest('base64url');
  return `fpsq.${body}.${sig}`;
}

export function verifyQualificationToken(token: string | undefined | null): QualificationTokenPayload | null {
  if (!token || typeof token !== 'string' || !token.startsWith('fpsq.')) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [, body, sig] = parts;
  const expected = crypto.createHmac('sha256', getSigningSecret()).update(body).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as QualificationTokenPayload;
    if (!parsed.qid || !parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}
