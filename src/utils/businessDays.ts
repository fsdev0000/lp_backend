/**
 * Business-day (Mon–Fri) SLA helpers and configurable responsible-owner settings
 * for Founder Pressure Scan manual reviews and Strategic Conversation inquiries.
 */

const DUBAI_OFFSET_MS = 4 * 60 * 60 * 1000; // Asia/Dubai (UTC+4, no DST)

export function addBusinessDays(from: Date, businessDays: number): Date {
  // Shift into Asia/Dubai wall-clock time so weekends are evaluated on the Dubai calendar.
  const dubaiShifted = new Date(from.getTime() + DUBAI_OFFSET_MS);
  if (!Number.isFinite(businessDays) || businessDays <= 0) {
    return new Date(from.getTime());
  }

  let remaining = Math.floor(businessDays);
  while (remaining > 0) {
    dubaiShifted.setUTCDate(dubaiShifted.getUTCDate() + 1);
    const day = dubaiShifted.getUTCDay(); // 0 = Sun, 6 = Sat
    if (day !== 0 && day !== 6) {
      remaining -= 1;
    }
  }
  return new Date(dubaiShifted.getTime() - DUBAI_OFFSET_MS);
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
