import {
  INVESTMENT_LABELS,
  normalizeInvestmentReadiness,
  evaluateInvestmentRouting,
} from '../services/unmaskedInvestment';

// The exact values lp_frontend's UnmaskedPrivateApplicationForm sends as step3.investmentReadiness.
const WEBSITE_OPTIONS: Array<[string, string, boolean]> = [
  ['Up to AED 5,000', 'UP_TO_5K', false],
  ['AED 5,001–9,999', 'FROM_5K_TO_10K', false],
  ['AED 10,000–14,999', 'FROM_10K_TO_15K', true],
  ['AED 15,000–19,999', 'FROM_15K_TO_20K', true],
  ['AED 20,000 or more', 'OVER_20K', true],
];

describe('UNMASKED PRIVATE investment brackets', () => {
  test.each(WEBSITE_OPTIONS)('website label "%s" maps to %s', (label, key, qualified) => {
    expect(normalizeInvestmentReadiness(label)).toBe(key);
    expect(evaluateInvestmentRouting(label).isQualified).toBe(qualified);
  });

  test.each(WEBSITE_OPTIONS)('enum key for "%s" (%s) maps to itself', (_label, key, qualified) => {
    expect(normalizeInvestmentReadiness(key)).toBe(key);
    expect(evaluateInvestmentRouting(key).isQualified).toBe(qualified);
  });

  test.each(Object.entries(INVESTMENT_LABELS))('label of %s round-trips', (key, label) => {
    expect(normalizeInvestmentReadiness(label)).toBe(key);
  });

  test('15,000–19,999 is not read as 5,001–9,999 (it contains "9,999")', () => {
    expect(normalizeInvestmentReadiness('AED 15,000–19,999')).toBe('FROM_15K_TO_20K');
    expect(evaluateInvestmentRouting('AED 15,000–19,999').outcome).toBe('PENDING_PERSONAL_REVIEW');
  });

  test('hyphen instead of en dash, extra spaces and case still match', () => {
    expect(normalizeInvestmentReadiness('  aed 15,000-19,999 ')).toBe('FROM_15K_TO_20K');
  });

  test('partial labels are not matched', () => {
    expect(normalizeInvestmentReadiness('9,999')).toBe('9,999');
    expect(normalizeInvestmentReadiness('20,000')).toBe('20,000');
  });

  test('below-threshold brackets go to not-ready-yet', () => {
    expect(evaluateInvestmentRouting('UP_TO_5K').redirectUrl).toBe('/unmasked-private/not-ready-yet');
    expect(evaluateInvestmentRouting('FROM_5K_TO_10K').outcome).toBe('BELOW_INVESTMENT_THRESHOLD');
  });
});
