// UNMASKED PRIVATE investment brackets. No imports on purpose: unit-tested without a database.

export interface RoutingResult {
  outcome: 'PENDING_PERSONAL_REVIEW' | 'BELOW_INVESTMENT_THRESHOLD';
  redirectUrl: string;
  isQualified: boolean;
}

// The application's options since 11 Dec 2026. AED 10,000 or more goes to Lionel's personal review.
export const INVESTMENT_LABELS: Record<string, string> = {
  BELOW_10K: 'Below AED 10,000',
  FROM_10K_TO_15K: 'AED 10,000–15,000',
  FROM_15K_TO_25K: 'AED 15,001–25,000',
  FROM_25K_TO_50K: 'AED 25,001–50,000',
  OVER_50K: 'Above AED 50,000',
};

// The options before 11 Dec 2026: older applications, and a form opened before the change, still send them.
export const LEGACY_INVESTMENT_LABELS: Record<string, string> = {
  UP_TO_5K: 'Up to AED 5,000',
  FROM_5K_TO_10K: 'AED 5,001–9,999',
  FROM_10K_TO_15K: 'AED 10,000–14,999',
  FROM_15K_TO_20K: 'AED 15,000–19,999',
  OVER_20K: 'AED 20,000 or more',
};

const INVESTMENT_KEYS = [...Object.keys(INVESTMENT_LABELS), ...Object.keys(LEGACY_INVESTMENT_LABELS), 'VALUE_DEPENDENT'];

const BELOW_THRESHOLD_KEYS = ['BELOW_10K', 'UP_TO_5K', 'FROM_5K_TO_10K'];

// Case, spacing and the kind of dash don't matter; everything else in the label must match.
function canonicalLabel(value: string): string {
  return value.trim().replace(/\s+/g, ' ').replace(/[‐-―-]/g, '–').toLowerCase();
}

const KEY_BY_LABEL = new Map(
  [...Object.entries(LEGACY_INVESTMENT_LABELS), ...Object.entries(INVESTMENT_LABELS)].map(([key, label]) => [
    canonicalLabel(label),
    key,
  ])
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

// Readable label of a key or label, the older options included (emails, CRM).
export function investmentLabel(val: string): string {
  const key = normalizeInvestmentReadiness(val);
  return INVESTMENT_LABELS[key] || LEGACY_INVESTMENT_LABELS[key] || val;
}

// GHL tag with the selected range (e.g. unmasked-investment-below-10k), so every applicant can be followed up by range.
export function investmentTag(val: string): string | null {
  const key = normalizeInvestmentReadiness(val);
  if (!INVESTMENT_LABELS[key] && !LEGACY_INVESTMENT_LABELS[key]) return null;
  return `unmasked-investment-${key.toLowerCase().replace(/_/g, '-')}`;
}

// Evaluates investment readiness threshold
export function evaluateInvestmentRouting(investmentReadiness: string): RoutingResult {
  const normalized = normalizeInvestmentReadiness(investmentReadiness);
  const isQualified = !BELOW_THRESHOLD_KEYS.includes(normalized);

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
