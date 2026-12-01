/**
 * One set of rules for website inquiries, shared by the Overview's "New inquiries", "Recent inquiries" and the traffic
 * trend's inquiry line, so the three always agree.
 */

/** Addresses used by automated tests: their scans and forms are never counted. */
export const TEST_LEAD_EMAILS = [
  'pdf@company.ae',
  'dossier@company.ae',
  'sanitize@company.ae',
  'tieddomains@company.ae',
  'domainmean@company.ae',
];

/** Team addresses (the list the LE sync already skipped): their own forms and scans are never counted. */
export const STAFF_EMAILS = [
  'asif@leadersperformance.ae',
  'mirza@leadersperformance.ae',
  'lionel@leadersperformance.ae',
  'info@leadersperformance.ae',
  'masif2024@gmail.com',
];

/** Domains and patterns used by automated tests or QA submissions: their scans and forms are never counted. */
export const TEST_EMAIL_DOMAINS = [
  'example.com',
  'test.com',
  'enterprise.ae',
];

/** Parts of an address that mark a test lead. */
const TEST_EMAIL_PARTS = ['alexander.vance', 'john.doe@', '.test@'];

export function isTestLeadEmail(email?: string | null): boolean {
  if (!email) return false;
  const lower = email.trim().toLowerCase();
  if ([...TEST_LEAD_EMAILS, ...STAFF_EMAILS].some((e) => e.toLowerCase() === lower)) return true;
  for (const dom of TEST_EMAIL_DOMAINS) {
    if (lower.endsWith(`@${dom}`) || lower.endsWith(`.${dom}`)) return true;
  }
  return TEST_EMAIL_PARTS.some((part) => lower.includes(part));
}

/** The rules of `isTestLeadEmail` as Prisma conditions for a `NOT`, case-insensitive like it. */
export function testEmailConditions(): Record<string, any>[] {
  return [
    ...[...TEST_LEAD_EMAILS, ...STAFF_EMAILS].map((e) => ({ email: { equals: e, mode: 'insensitive' } })),
    ...TEST_EMAIL_DOMAINS.flatMap((dom) => [
      { email: { endsWith: `@${dom}`, mode: 'insensitive' } },
      { email: { endsWith: `.${dom}`, mode: 'insensitive' } },
    ]),
    ...TEST_EMAIL_PARTS.map((part) => ({ email: { contains: part, mode: 'insensitive' } })),
  ];
}

/** Lead forms a Pressure Scan writes on its attribution visit. The scan itself is counted from its own table. */
export const SCAN_LEAD_FORMS = ['founder_pressure_scan', 'scan'];

export function isLeDomain(domain?: string): boolean {
  return Boolean(domain?.toLowerCase().includes('lioneleersteling'));
}

/** First day of each site's tracking (LP 25 Sep 2026, LE 11 Nov 2026): earlier days have no numbers. */
export function siteTrackingStartDate(domain?: string): string {
  return isLeDomain(domain) ? '2026-11-11' : '2026-09-25';
}

const LE_LANDING_HOSTS = ['https://lioneleersteling.com', 'https://www.lioneleersteling.com'];

/**
 * Attribution visits that belong to this site, by brand: Lionel Eersteling's contact form (lionelWebsite.service) or a
 * landing page on its host. leadersperformance.ae stores its landing pages as paths ('/'). A referrer or a link that
 * merely mentions the other site doesn't move a visit between brands.
 *
 * Combine it with other conditions through `AND`, never by spreading: it uses `AND` itself.
 */
export function siteVisitWhere(domain?: string): Record<string, any> {
  if (isLeDomain(domain)) {
    return {
      OR: [
        { leadForm: 'le_contact_form' },
        { module: 'le_website' },
        ...LE_LANDING_HOSTS.map((host) => ({ landingPage: { startsWith: host, mode: 'insensitive' } })),
      ],
    };
  }
  return {
    AND: [
      // Not a Lionel Eersteling row. NULL is spelled out: `not` alone would drop rows where the column is empty.
      { OR: [{ leadForm: null }, { leadForm: { not: 'le_contact_form' } }] },
      { OR: [{ module: null }, { module: { not: 'le_website' } }] },
      { NOT: LE_LANDING_HOSTS.map((host) => ({ landingPage: { startsWith: host, mode: 'insensitive' } })) },
      {
        OR: [
          { landingPage: { startsWith: '/' } },
          { landingPage: { contains: 'leadersperformance', mode: 'insensitive' } },
          { module: 'leaders_performance' },
        ],
      },
    ],
  };
}

/**
 * The live sites. Rows stored with another host (staging, a laptop, a preview) are test traffic and aren't counted;
 * rows without a host (older rows, server-side syncs) still are.
 */
export const PRODUCTION_SITE_HOSTS = [
  'leadersperformance.ae',
  'www.leadersperformance.ae',
  'unmasked.leadersperformance.ae',
  'lioneleersteling.com',
  'www.lioneleersteling.com',
];

/** Prisma condition: a production host or none (attribution visits and scans both have `host`). */
export function productionHostWhere(): Record<string, any> {
  return { OR: [{ host: null }, { host: { in: PRODUCTION_SITE_HOSTS } }] };
}

type CreatedAt = { gte: Date; lte: Date } | undefined;

/** Website form inquiries: this site's visits that carry an email, minus test and team addresses. */
export function inquiryVisitWhere(domain: string | undefined, createdAt?: CreatedAt): Record<string, any> {
  return {
    AND: [
      { email: { not: null } },
      {
        NOT: [
          ...testEmailConditions(),
          { leadName: { contains: 'Alexander Vance', mode: 'insensitive' } },
        ],
      },
      ...(createdAt ? [{ createdAt }] : []),
      productionHostWhere(),
      siteVisitWhere(domain),
    ],
  };
}

/** Visits that aren't a scan's own visit. `lead_form` is often empty, and NOT IN on NULL would drop those. */
export const NOT_SCAN_VISIT = { OR: [{ leadForm: null }, { leadForm: { notIn: SCAN_LEAD_FORMS } }] };

/** Pressure Scan submissions, minus test and team addresses. Scans exist on leadersperformance.ae only. */
export function scanWhere(createdAt?: CreatedAt): Record<string, any> {
  return {
    NOT: [
      ...testEmailConditions(),
      { fullName: { contains: 'Alexander Vance', mode: 'insensitive' } },
    ],
    ...(createdAt ? { createdAt } : {}),
    ...productionHostWhere(),
  };
}

/** How many different people: a person who sent a form and a scan (or several) counts once. */
export function countDistinctEmails(rows: Array<{ email: string | null }>): number {
  return new Set(
    rows
      .map((r) => r.email?.trim().toLowerCase())
      .filter((e): e is string => Boolean(e) && !isTestLeadEmail(e))
  ).size;
}
