import { createHmac } from 'crypto';

/**
 * Signed booking token: HMAC of the scan reference (or, for a booking without a scan, the GHL appointment id).
 * Reschedule and cancel require it. Without BOOKING_TOKEN_SECRET no token is issued and both are refused.
 */
export function signBookingToken(key: string): string | null {
  const secret = (process.env.BOOKING_TOKEN_SECRET || '').trim();
  if (!secret || !key) return null;
  return createHmac('sha256', secret).update(`booking:${key}`).digest('base64url');
}
