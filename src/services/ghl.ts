import dotenv from 'dotenv';
import { AsyncLocalStorage } from 'async_hooks';
import { getSecret } from './secrets';
dotenv.config();

const GHL_BASE = 'https://services.leadconnectorhq.com';
const PIPELINE_ID = 'qFBbAlnrhlBtkM5r9VEZ';
const STAGE_NEW_LEAD = 'acb058c4-2c8d-4c63-b9ba-b7019fb83b24';
const STAGE_CALL_BOOKED = 'a062e213-fbef-4a54-a11a-18751f0b3db3';

async function ghlHeaders() {
  const apiKey = await getSecret('GHL_API_KEY');
  if (!apiKey) throw new Error('GHL_API_KEY not configured in Vault or env');
  return {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    Version: '2021-07-28',
  };
}

/**
 * The contact GHL holds for this email, or null when there is none (the same search as the Unmasked duplicate
 * check). Throws when GHL doesn't answer, so nothing is written without knowing.
 */
async function findContactByEmail(email: string, locationId: string, headers: Record<string, string>): Promise<any | null> {
  const wanted = email.trim().toLowerCase();
  const res = await fetch(
    `${GHL_BASE}/contacts/?locationId=${encodeURIComponent(locationId)}&query=${encodeURIComponent(wanted)}`,
    { headers }
  );
  if (!res.ok) {
    throw new Error(`Contact lookup failed (${res.status}): ${(await res.text().catch(() => '')).slice(0, 300)}`);
  }
  const data: any = await res.json();
  const contacts: any[] = Array.isArray(data?.contacts) ? data.contacts : [];
  return contacts.find((c) => String(c?.email || '').trim().toLowerCase() === wanted) || null;
}

/** Adds tags to a contact and keeps the tags it has. */
export async function addContactTags(contactId: string, tags: string[]): Promise<void> {
  const headers = await ghlHeaders();
  const res = await fetch(`${GHL_BASE}/contacts/${encodeURIComponent(contactId)}/tags`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ tags }),
  });
  if (!res.ok) {
    throw new Error(`Adding contact tags failed (${res.status}): ${(await res.text().catch(() => '')).slice(0, 300)}`);
  }
}

/**
 * Public forms send whatever a visitor typed, and anyone can type anyone's email. So an existing contact's name,
 * phone and company are only filled in where GHL has none, and tags are added with the add-tag call
 * (POST /contacts/{id}/tags): nothing here shows whether upsert merges a `tags` list or replaces the contact's tags,
 * which would wipe tags such as Newsletter or unmasked-private.
 */
export async function upsertContact(payload: {
  email: string;
  firstName?: string;
  lastName?: string;
  phone?: string;
  companyName?: string;
  source?: string;
  tags?: string[];
  howDidYouHear?: string;
  attribution?: Record<string, any>;
  customFields?: { id?: string; key?: string; name?: string; value?: any; field_value?: any }[];
}) {
  const locationId = await getSecret('GHL_LOCATION_ID');
  if (!locationId) throw new Error('GHL_LOCATION_ID not configured in Vault or env');

  const formattedCustomFields: any[] = payload.customFields ? [...payload.customFields] : [];

  if (payload.howDidYouHear) {
    formattedCustomFields.push({ name: 'Lead Source — User', value: payload.howDidYouHear });
  }

  if (payload.attribution) {
    const attr = payload.attribution;
    const ft = attr.first_touch || {};
    const lt = attr.latest_touch || {};

    if (attr.utm_source) formattedCustomFields.push({ name: 'UTM Source', value: attr.utm_source });
    if (attr.utm_medium) formattedCustomFields.push({ name: 'UTM Medium', value: attr.utm_medium });
    if (attr.utm_campaign) formattedCustomFields.push({ name: 'UTM Campaign', value: attr.utm_campaign });
    if (attr.utm_content) formattedCustomFields.push({ name: 'UTM Content', value: attr.utm_content });
    if (attr.referrer) formattedCustomFields.push({ name: 'Referrer', value: attr.referrer });

    const ftSource = ft.utm_source || ft.referrer || attr.utm_source || payload.source || '';
    const ltSource = lt.utm_source || lt.referrer || attr.utm_source || payload.source || '';
    const ftLanding = ft.landing_page || attr.landing_page || '';
    const ltLanding = lt.landing_page || attr.landing_page || '';

    if (ftSource) formattedCustomFields.push({ name: 'Lead Source — First Touch', value: ftSource });
    if (ltSource) formattedCustomFields.push({ name: 'Lead Source — Latest Touch', value: ltSource });
    if (ftLanding) formattedCustomFields.push({ name: 'First Landing Page', value: ftLanding });
    if (ltLanding) formattedCustomFields.push({ name: 'Latest Landing Page', value: ltLanding });
  }

  const headers = await ghlHeaders();
  const existing = await findContactByEmail(payload.email, locationId, headers);
  const isEmpty = (value: unknown) => value === undefined || value === null || String(value).trim() === '';

  const body: any = {
    locationId,
    email: payload.email,
    source: payload.source || 'Leaders Performance Website',
  };
  // The name as a whole, so a stored first name never gets someone else's last name.
  if (!existing || (isEmpty(existing.firstName) && isEmpty(existing.lastName))) {
    if (payload.firstName) body.firstName = payload.firstName;
    if (payload.lastName) body.lastName = payload.lastName;
  }
  if (payload.phone && (!existing || isEmpty(existing.phone))) body.phone = payload.phone;
  if (payload.companyName && (!existing || isEmpty(existing.companyName))) body.companyName = payload.companyName;

  if (formattedCustomFields.length > 0) {
    body.customFields = formattedCustomFields;
  }

  const res = await fetch(`${GHL_BASE}/contacts/upsert`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  
  if (!res.ok) {
    const errorData = await res.text();
    throw new Error(`Contact upsert failed: ${errorData}`);
  }
  
  const data: any = await res.json();
  const contactId = data.contact?.id;
  const tags = payload.tags || ['Scan Lead'];
  if (contactId && tags.length > 0) {
    await addContactTags(contactId, tags);
  }
  return contactId;
}

// Lets a caller see which sends GHL accepted inside a helper that only logs its errors (the email.ts senders).
const emailSendWatch = new AsyncLocalStorage<{ sentTo: string[]; failures: string[] }>();

/** Runs `run` and returns the contact ids GHL accepted an email for during it, and the send errors. */
export async function watchEmailSends(run: () => Promise<unknown>): Promise<{ sentTo: string[]; failures: string[] }> {
  const watch = { sentTo: [] as string[], failures: [] as string[] };
  await emailSendWatch.run(watch, run);
  return watch;
}

export async function sendEmail(
  contactId: string,
  subject: string,
  html: string,
  emailHeaders?: Record<string, string>,
  attachments?: string[],
  emailFrom?: string
) {
  const watch = emailSendWatch.getStore();
  try {
    const result = await deliverEmail(contactId, subject, html, emailHeaders, attachments, emailFrom);
    watch?.sentTo.push(contactId);
    return result;
  } catch (err: any) {
    watch?.failures.push(String(err?.message || err));
    throw err;
  }
}

async function deliverEmail(
  contactId: string,
  subject: string,
  html: string,
  emailHeaders?: Record<string, string>,
  attachments?: string[],
  emailFrom?: string
) {
  // ─── IRONCLAD DEV/TEST SAFEGUARD ───────────────────────────────────────────
  // Strictly prevent automated test emails from spamming Lionel or real inboxes
  const isProduction = process.env.NODE_ENV === 'production';
  const allowOutbound = process.env.ENABLE_OUTBOUND_EMAILS === 'true';
  const isManualTest = emailHeaders?.['X-Manual-Test'] === 'true';

  if (!isProduction && !allowOutbound && !isManualTest) {
    console.log(`[SAFEGUARD - AUTO EMAIL SUPPRESSED IN DEV/TEST]
  Contact ID:  ${contactId}
  Subject:     "${subject}"
  Attachments: ${attachments?.length || 0}
  Status:      Blocked safely to prevent spamming staff inboxes during development.
  (Set ENABLE_OUTBOUND_EMAILS=true in .env only when doing deliberate manual test)`);
    return { success: true, mocked: true, message: 'Email suppressed in development/test environment' };
  }

  const headers = await ghlHeaders();
  const payload: any = {
    type: 'Email',
    contactId,
    subject,
    html,
  };
  if (emailHeaders) {
    payload.emailHeaders = emailHeaders;
    payload.headers = emailHeaders;
  }
  if (attachments && attachments.length > 0) {
    payload.attachments = attachments;
  }
  if (emailFrom) {
    payload.emailFrom = emailFrom;
  }
  const res = await fetch(`${GHL_BASE}/conversations/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  
  if (!res.ok) {
    const errorData = await res.text();
    console.error('Email send failed:', errorData);
    throw new Error(`Email send failed: ${errorData}`);
  }
  return await res.json();
}

export async function getCalendarInfo(): Promise<{ name: string; duration: number }> {
  const calendarId = await getSecret('GHL_CALENDAR_ID');
  if (!calendarId) throw new Error('GHL_CALENDAR_ID not configured in Vault or env');

  const headers = await ghlHeaders();
  const res = await fetch(`${GHL_BASE}/calendars/${calendarId}`, { headers });
  if (!res.ok) throw new Error(`GHL Calendar fetch failed: ${res.status}`);

  const data: any = await res.json();
  const cal = data.calendar || data;

  return {
    name: cal.name || 'Strategic Review',
    duration: cal.slotDuration || cal.appointmentPerSlot || 45,
  };
}

export async function getFreeSlots(date: string) {
  const calendarId = await getSecret('GHL_CALENDAR_ID');
  if (!calendarId) throw new Error('GHL_CALENDAR_ID not configured in Vault or env');

  const startMs = new Date(`${date}T00:00:00+04:00`).getTime();
  const endMs = new Date(`${date}T23:59:59+04:00`).getTime();

  const url = `${GHL_BASE}/calendars/${calendarId}/free-slots?startDate=${startMs}&endDate=${endMs}&timezone=Asia/Dubai`;
  
  const headers = await ghlHeaders();
  const res = await fetch(url, { headers });
  const data: any = await res.json();

  if (!res.ok) throw new Error(`GHL API error: ${JSON.stringify(data)}`);

  const freeSlotTimes = new Set<string>();
  
  if (data) {
    let slots: string[] = [];
    const dateKey = Object.keys(data).find((k: string) => k.includes(date));
    if (dateKey && data[dateKey]?.slots) {
      slots = data[dateKey].slots;
    } else if (data.slots) {
      if (Array.isArray(data.slots)) {
        slots = data.slots;
      } else {
        const slotDateKey = Object.keys(data.slots).find((k: string) => k.includes(date));
        if (slotDateKey) slots = data.slots[slotDateKey];
      }
    }

    for (const slot of slots) {
      try {
        let timeStr = slot.includes('T') ? slot.split('T')[1].substring(0, 5) : slot.substring(0, 5);
        // Limit available slots to Masterclass 45-min slot windows (13:30 - 18:00 Dubai time)
        if (timeStr >= '13:30' && timeStr <= '18:00') {
          freeSlotTimes.add(timeStr);
        }
      } catch (e) {}
    }
  }

  return Array.from(freeSlotTimes);
}

export async function getMonthAvailability(year: number, month: number) {
  const calendarId = await getSecret('GHL_CALENDAR_ID');
  if (!calendarId) throw new Error('GHL_CALENDAR_ID not configured in Vault or env');

  // Create exact Dubai-timezone start and end timestamps for the requested month
  const monthPrefix = `${year}-${String(month).padStart(2, '0')}-`;
  const startDateStr = `${monthPrefix}01T00:00:00+04:00`;
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const nextMonthStartStr = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01T00:00:00+04:00`;
  const startMs = new Date(startDateStr).getTime();
  const endMs = new Date(nextMonthStartStr).getTime() - 1;

  const url = `${GHL_BASE}/calendars/${calendarId}/free-slots?startDate=${startMs}&endDate=${endMs}&timezone=Asia/Dubai`;
  
  const headers = await ghlHeaders();
  const res = await fetch(url, { headers });
  const data: any = await res.json();

  if (!res.ok) throw new Error(`GHL API error: ${JSON.stringify(data)}`);

  const availabilityMap: Record<string, string[]> = {};
  
  if (data) {
    const slotsObj = data.slots || data;
    for (const dateKey of Object.keys(slotsObj)) {
      if (dateKey.match(/^\d{4}-\d{2}-\d{2}$/) && dateKey.startsWith(monthPrefix)) {
         let slots = [];
         if (Array.isArray(slotsObj[dateKey])) {
           slots = slotsObj[dateKey];
         } else if (slotsObj[dateKey]?.slots) {
           slots = slotsObj[dateKey].slots;
         }
         
         const freeSlotTimes = new Set<string>();
         for (const slot of slots) {
           try {
             let timeStr = slot.includes('T') ? slot.split('T')[1].substring(0, 5) : slot.substring(0, 5);
             // Limit available slots to Masterclass 45-min slot windows (13:30 - 18:00 Dubai time)
             if (timeStr >= '13:30' && timeStr <= '18:00') {
               freeSlotTimes.add(timeStr);
             }
           } catch (e) {}
         }
         availabilityMap[dateKey] = Array.from(freeSlotTimes);
      }
    }
  }

  return availabilityMap;
}

export async function bookAppointment(
  contactId: string,
  dateTime: string,
  title: string,
  durationMinutes?: number
) {
  const calendarId = await getSecret('GHL_CALENDAR_ID');
  const locationId = await getSecret('GHL_LOCATION_ID');
  
  let duration = durationMinutes || 30;
  if (!durationMinutes) {
    try {
      const calInfo = await getCalendarInfo();
      if (calInfo.duration) duration = calInfo.duration;
    } catch (e) {
      console.warn('Could not fetch calendar duration, defaulting to 30 min');
    }
  }

  const startTime = dateTime.includes('+') ? dateTime : `${dateTime}+04:00`;
  const startDate = new Date(startTime);
  const endDate = new Date(startDate.getTime() + duration * 60 * 1000);

  const dubaiEnd = new Date(endDate.getTime() + (4 * 60 * 60 * 1000));
  const endTime = `${dubaiEnd.toISOString().replace('.000Z', '').substring(0, 19)}+04:00`;

  const headers = await ghlHeaders();
  const res = await fetch(`${GHL_BASE}/calendars/events/appointments`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      calendarId,
      locationId,
      contactId,
      startTime,
      endTime,
      title,
      appointmentStatus: 'confirmed',
      assignedUserId: ''
    }),
  });

  const data: any = await res.json();
  if (!res.ok) throw new Error(`Appointment creation failed: ${JSON.stringify(data)}`);
  
  // Move to booked stage: the contact's open opportunity in this pipeline (the scan's "New Lead") is moved; a new
  // one is created only when there is none.
  try {
    const openOpps = await getOpenOpportunitiesForContact(contactId);
    const existing = openOpps.find((o: any) => o?.pipelineId === PIPELINE_ID && o?.id);
    const oppRes = existing
      ? await fetch(`${GHL_BASE}/opportunities/${encodeURIComponent(existing.id)}`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({
            pipelineId: PIPELINE_ID,
            pipelineStageId: STAGE_CALL_BOOKED,
          }),
        })
      : await fetch(`${GHL_BASE}/opportunities/`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            pipelineId: PIPELINE_ID,
            locationId,
            pipelineStageId: STAGE_CALL_BOOKED,
            contactId,
            name: title,
            status: 'open',
          }),
        });
    if (!oppRes.ok) {
      console.error(`Failed to move opportunity to booked stage (${oppRes.status}):`, await oppRes.text().catch(() => ''));
    }
  } catch (e) {
    console.error('Failed to move opportunity to booked stage:', e);
  }

  return data;
}

export async function updateAppointment(
  appointmentId: string,
  dateTime: string,
  title: string,
  durationMinutes: number = 45
) {
  const calendarId = await getSecret('GHL_CALENDAR_ID');
  const startTime = dateTime.includes('+') ? dateTime : `${dateTime}+04:00`;
  const startDate = new Date(startTime);
  const endDate = new Date(startDate.getTime() + durationMinutes * 60 * 1000);

  const dubaiEnd = new Date(endDate.getTime() + (4 * 60 * 60 * 1000));
  const endTime = `${dubaiEnd.toISOString().replace('.000Z', '').substring(0, 19)}+04:00`;

  const headers = await ghlHeaders();
  const res = await fetch(`${GHL_BASE}/calendars/events/appointments/${appointmentId}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      calendarId,
      startTime,
      endTime,
      title,
      appointmentStatus: 'confirmed',
    }),
  });

  const data: any = await res.json();
  if (!res.ok) throw new Error(`Appointment update failed: ${JSON.stringify(data)}`);
  return data;
}

export async function cancelAppointment(appointmentId: string) {
  const calendarId = await getSecret('GHL_CALENDAR_ID');
  const headers = await ghlHeaders();
  const res = await fetch(`${GHL_BASE}/calendars/events/appointments/${encodeURIComponent(appointmentId)}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      calendarId,
      appointmentStatus: 'cancelled',
    }),
  });

  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Appointment cancellation failed: ${JSON.stringify(data)}`);
  return data;
}

export async function getOpenOpportunitiesForContact(contactId: string): Promise<any[]> {
    try {
        const locationId = await getSecret('GHL_LOCATION_ID');
        if (!locationId) return [];
        const headers = await ghlHeaders();
        const res = await fetch(`${GHL_BASE}/opportunities/search?contact_id=${encodeURIComponent(contactId)}&location_id=${encodeURIComponent(locationId || '')}&status=open`, {
            method: 'GET',
            headers,
        });
        if (!res.ok) return [];
        const data: any = await res.json();
        return data.opportunities || [];
    } catch (err) {
        console.error('Failed to search opportunities for contact:', err);
        return [];
    }
}

export async function addContactNote(contactId: string, noteBody: string): Promise<void> {
    try {
        const headers = await ghlHeaders();
        await fetch(`${GHL_BASE}/contacts/${encodeURIComponent(contactId)}/notes`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ body: noteBody }),
        });
    } catch (err) {
        console.error('Failed to add note to contact:', err);
    }
}

export async function createContactTask(
    contactId: string,
    params: { title: string; body?: string; dueDate: Date; assignedToUserId?: string }
): Promise<string | null> {
    try {
        const headers = await ghlHeaders();
        const payload: Record<string, any> = {
            title: params.title,
            dueDate: params.dueDate.toISOString(),
            completed: false,
        };
        if (params.body) payload.body = params.body;
        if (params.assignedToUserId) payload.assignedTo = params.assignedToUserId;

        const res = await fetch(`${GHL_BASE}/contacts/${encodeURIComponent(contactId)}/tasks`, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
        });
        if (!res.ok) {
            const errText = await res.text().catch(() => '');
            console.warn(`[GHL Task] Failed to create task (${res.status}):`, errText.slice(0, 300));
            return null;
        }
        const data: any = await res.json().catch(() => ({}));
        return data?.task?.id || data?.id || null;
    } catch (err: any) {
        console.warn('[GHL Task] Error creating contact task:', err?.message || err);
        return null;
    }
}

export async function createOpportunityWithDedup(contactId: string, title: string, referenceNumber: string) {
    try {
        const openOpps = await getOpenOpportunitiesForContact(contactId);
        if (openOpps && openOpps.length > 0) {
            console.log(`[GHL Dedup] Open opportunity exists for contact ${contactId}. Appending note instead of duplicate.`);
            await addContactNote(contactId, `Repeat Founder Pressure Scan submitted: ${referenceNumber}`);
            return { duplicated: false, existingId: openOpps[0]?.id };
        }

        const locationId = await getSecret('GHL_LOCATION_ID');
        const headers = await ghlHeaders();
        const res = await fetch(`${GHL_BASE}/opportunities/`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                pipelineId: PIPELINE_ID,
                locationId,
                pipelineStageId: STAGE_NEW_LEAD,
                contactId,
                name: title,
                status: 'open',
            }),
        });
        const oppData = await res.json().catch(() => ({}));
        if (!res.ok) {
            console.error(`Failed to create opportunity (${res.status}):`, JSON.stringify(oppData).slice(0, 300));
            return null;
        }
        return { duplicated: false, createdId: (oppData as any)?.opportunity?.id };
    } catch (e) {
        console.error('Failed to create opportunity with dedup:', e);
        return null;
    }
}

export async function createOpportunity(contactId: string, title: string) {
    const locationId = await getSecret('GHL_LOCATION_ID');
    const headers = await ghlHeaders();
    try {
        const res = await fetch(`${GHL_BASE}/opportunities/`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                pipelineId: PIPELINE_ID,
                locationId,
                pipelineStageId: STAGE_NEW_LEAD,
                contactId,
                name: title,
                status: 'open',
            }),
        });
        if (!res.ok) {
            console.error(`Failed to create opportunity (${res.status}):`, await res.text().catch(() => ''));
        }
    } catch (e) {
        console.error('Failed to create opportunity:', e);
    }
}

export async function sendAssessmentEmail(contactId: string, data: { tier: string, firstName: string, score: number }) {
    const subject = `Your Founder Pressure Scan Results`;
    const html = `<p>Hi ${data.firstName},</p><p>Your score is ${data.score} (${data.tier}).</p><p>Best,</p><p>Leaders Performance</p>`;
    return sendEmail(contactId, subject, html);
}

export async function sendAdminBriefing(data: any, adminIds: string[]) {
    const subject = `New Scan: ${data.name}`;
    const html = `<p>A new scan was completed by ${data.name} (${data.company}).</p><p>Score: ${data.score} (${data.tier})</p>`;
    for (const id of adminIds) {
        if (id) {
           await sendEmail(id, subject, html).catch(e => console.error(e));
        }
    }
}

export async function findContactByEmailPublic(email: string): Promise<any | null> {
  const locationId = await getSecret('GHL_LOCATION_ID');
  if (!locationId) throw new Error('GHL_LOCATION_ID not configured in Vault or env');
  const headers = await ghlHeaders();
  return findContactByEmail(email, locationId, headers);
}

export async function listAppointmentsForContact(contactId: string): Promise<any[]> {
  const headers = await ghlHeaders();
  const res = await fetch(`${GHL_BASE}/contacts/${encodeURIComponent(contactId)}/appointments`, {
    method: 'GET',
    headers,
  });
  if (!res.ok) {
    throw new Error(`GHL appointments fetch failed (${res.status}): ${(await res.text().catch(() => '')).slice(0, 300)}`);
  }
  const data: any = await res.json().catch(() => ({}));
  return Array.isArray(data?.events)
    ? data.events
    : Array.isArray(data?.appointments)
      ? data.appointments
      : [];
}

export async function deleteOpportunity(opportunityId: string): Promise<boolean> {
  const headers = await ghlHeaders();
  const res = await fetch(`${GHL_BASE}/opportunities/${encodeURIComponent(opportunityId)}`, {
    method: 'DELETE',
    headers,
  });
  if (!res.ok) {
    console.warn(`[GHL] Failed to delete opportunity ${opportunityId} (${res.status}): ${(await res.text().catch(() => '')).slice(0, 200)}`);
    return false;
  }
  return true;
}

export async function deleteContact(contactId: string): Promise<boolean> {
  const headers = await ghlHeaders();
  const res = await fetch(`${GHL_BASE}/contacts/${encodeURIComponent(contactId)}`, {
    method: 'DELETE',
    headers,
  });
  if (!res.ok) {
    console.warn(`[GHL] Failed to delete contact ${contactId} (${res.status}): ${(await res.text().catch(() => '')).slice(0, 200)}`);
    return false;
  }
  return true;
}
