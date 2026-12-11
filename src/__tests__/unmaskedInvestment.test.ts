import {
  INVESTMENT_LABELS,
  LEGACY_INVESTMENT_LABELS,
  normalizeInvestmentReadiness,
  evaluateInvestmentRouting,
  investmentLabel,
  investmentTag,
} from '../services/unmaskedInvestment';

// The exact values lp_frontend's UnmaskedPrivateApplicationForm sends as step3.investmentReadiness (since 11 Dec 2026).
const WEBSITE_OPTIONS: Array<[string, string, boolean]> = [
  ['Below AED 10,000', 'BELOW_10K', false],
  ['AED 10,000–15,000', 'FROM_10K_TO_15K', true],
  ['AED 15,001–25,000', 'FROM_15K_TO_25K', true],
  ['AED 25,001–50,000', 'FROM_25K_TO_50K', true],
  ['Above AED 50,000', 'OVER_50K', true],
];

// The options before 11 Dec 2026: older applications and a form opened before the change.
const LEGACY_OPTIONS: Array<[string, string, boolean]> = [
  ['Up to AED 5,000', 'UP_TO_5K', false],
  ['AED 5,001–9,999', 'FROM_5K_TO_10K', false],
  ['AED 10,000–14,999', 'FROM_10K_TO_15K', true],
  ['AED 15,000–19,999', 'FROM_15K_TO_20K', true],
  ['AED 20,000 or more', 'OVER_20K', true],
];

describe('UNMASKED PRIVATE investment brackets', () => {
  test.each([...WEBSITE_OPTIONS, ...LEGACY_OPTIONS])('website label "%s" maps to %s', (label, key, qualified) => {
    expect(normalizeInvestmentReadiness(label)).toBe(key);
    expect(evaluateInvestmentRouting(label).isQualified).toBe(qualified);
  });

  test.each([...WEBSITE_OPTIONS, ...LEGACY_OPTIONS])('enum key for "%s" (%s) maps to itself', (_label, key, qualified) => {
    expect(normalizeInvestmentReadiness(key)).toBe(key);
    expect(evaluateInvestmentRouting(key).isQualified).toBe(qualified);
  });

  test.each(Object.entries(INVESTMENT_LABELS))('label of %s round-trips', (key, label) => {
    expect(normalizeInvestmentReadiness(label)).toBe(key);
    expect(investmentLabel(key)).toBe(label);
  });

  test('older keys keep a readable label', () => {
    expect(investmentLabel('UP_TO_5K')).toBe(LEGACY_INVESTMENT_LABELS.UP_TO_5K);
    expect(investmentLabel('OVER_20K')).toBe('AED 20,000 or more');
  });

  test('15,000–19,999 is not read as 5,001–9,999 (it contains "9,999")', () => {
    expect(normalizeInvestmentReadiness('AED 15,000–19,999')).toBe('FROM_15K_TO_20K');
    expect(evaluateInvestmentRouting('AED 15,000–19,999').outcome).toBe('PENDING_PERSONAL_REVIEW');
  });

  test('hyphen instead of en dash, extra spaces and case still match', () => {
    expect(normalizeInvestmentReadiness('  aed 15,001-25,000 ')).toBe('FROM_15K_TO_25K');
  });

  test('partial labels are not matched', () => {
    expect(normalizeInvestmentReadiness('9,999')).toBe('9,999');
    expect(normalizeInvestmentReadiness('20,000')).toBe('20,000');
  });

  test('below-threshold brackets go to not-ready-yet', () => {
    expect(evaluateInvestmentRouting('BELOW_10K').redirectUrl).toBe('/unmasked-private/not-ready-yet');
    expect(evaluateInvestmentRouting('UP_TO_5K').redirectUrl).toBe('/unmasked-private/not-ready-yet');
    expect(evaluateInvestmentRouting('FROM_5K_TO_10K').outcome).toBe('BELOW_INVESTMENT_THRESHOLD');
  });

  test('every range gets its own GHL tag', () => {
    expect(investmentTag('Below AED 10,000')).toBe('unmasked-investment-below-10k');
    expect(investmentTag('AED 25,001–50,000')).toBe('unmasked-investment-from-25k-to-50k');
    expect(investmentTag('OVER_50K')).toBe('unmasked-investment-over-50k');
    expect(investmentTag('something else')).toBeNull();
  });
});
