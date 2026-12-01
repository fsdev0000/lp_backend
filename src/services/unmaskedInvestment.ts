// UNMASKED PRIVATE investment brackets. No imports on purpose: unit-tested without a database.

export interface RoutingResult {
  outcome: 'PENDING_PERSONAL_REVIEW' | 'BELOW_INVESTMENT_THRESHOLD';
  redirectUrl: string;
  isQualified: boolean;
}

export const INVESTMENT_LABELS: Record<string, string> = {
  UP_TO_5K: 'Up to AED 5,000',
  FROM_5K_TO_10K: 'AED 5,001–9,999',
  FROM_10K_TO_15K: 'AED 10,000–14,999',
  FROM_15K_TO_20K: 'AED 15,000–19,999',
  OVER_20K: 'AED 20,000 or more',
};

const INVESTMENT_KEYS = ['UP_TO_5K', 'FROM_5K_TO_10K', 'FROM_10K_TO_15K', 'FROM_15K_TO_20K', 'OVER_20K', 'VALUE_DEPENDENT'];

// Case, spacing and the kind of dash don't matter; everything else in the label must match.
function canonicalLabel(value: string): string {
  return value.trim().replace(/\s+/g, ' ').replace(/[‐-―-]/g, '–').toLowerCase();
}

const KEY_BY_LABEL = new Map(
  Object.entries(INVESTMENT_LABELS).map(([key, label]) => [canonicalLabel(label), key])
);

// Maps the enum keys or the website's full labels to the canonical investment key. Labels are matched whole:
// "AED 15,000–19,999" contains "9,999", so substring checks put it in the 5–10k bracket.
export function normalizeInvestmentReadiness(val: string): string {
  if (!val) return '';
  const s = String(val).trim();
  if (INVESTMENT_KEYS.includes(s)) {
    return s;
  }
  const byLabel = KEY_BY_LABEL.get(canonicalLabel(s));
  if (byLabel) return byLabel;

  const lower = s.toLowerCase();
  if (
    lower.includes('appropriate investment') ||
    lower.includes('depends on the value') ||
    lower.includes('proposed scope') ||
    lower.includes('value')
  ) {
    return 'VALUE_DEPENDENT';
  }
  return s;
}

// Evaluates investment readiness threshold
export function evaluateInvestmentRouting(investmentReadiness: string): RoutingResult {
  const normalized = normalizeInvestmentReadiness(investmentReadiness);
  const belowThresholdBrackets = ['UP_TO_5K', 'FROM_5K_TO_10K'];
  const isQualified = !belowThresholdBrackets.includes(normalized);

  if (isQualified) {
    return {
      outcome: 'PENDING_PERSONAL_REVIEW',
      redirectUrl: '/unmasked-private/thank-you',
      isQualified: true,
    };
  }

  return {
    outcome: 'BELOW_INVESTMENT_THRESHOLD',
    redirectUrl: '/unmasked-private/not-ready-yet',
    isQualified: false,
  };
}
