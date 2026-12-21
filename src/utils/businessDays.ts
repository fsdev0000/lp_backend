/**
 * Business-day (Mon–Fri) SLA helpers and configurable responsible-owner settings
 * for Founder Pressure Scan manual reviews and Strategic Conversation inquiries.
 */

export function addBusinessDays(from: Date, businessDays: number): Date {
  const result = new Date(from.getTime());
  if (!Number.isFinite(businessDays) || businessDays <= 0) {
    return result;
  }

  let remaining = Math.floor(businessDays);
  while (remaining > 0) {
    result.setUTCDate(result.getUTCDate() + 1);
    const day = result.getUTCDay(); // 0 = Sun, 6 = Sat
    if (day !== 0 && day !== 6) {
      remaining -= 1;
    }
  }
  return result;
}

export function getResponsibleOwnerEmail(): string {
  const raw =
    process.env.FPS_REVIEW_OWNER_EMAIL ||
    process.env.FPS_MANUAL_REVIEW_OWNER_EMAIL ||
    process.env.STRATEGIC_INQUIRY_OWNER_EMAIL ||
    'lionel@leadersperformance.ae';
  return raw.trim().toLowerCase();
}

export function getGhlResponsibleUserId(): string | undefined {
  const raw = (process.env.GHL_RESPONSIBLE_USER_ID || '').trim();
  return raw || undefined;
}

export function formatSlaDeadline(date: Date): string {
  const formatted = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Dubai',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
  return `${formatted} (Dubai GST)`;
}
