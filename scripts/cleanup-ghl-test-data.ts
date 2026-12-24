/**
 * Safe CLI utility to inspect and clean up GoHighLevel test contacts, appointments,
 * opportunities, and (optionally, non-production only) matching staging DB rows after
 * a digital business card / booking / Founder Pressure Scan test run.
 *
 * Defaults to DRY-RUN mode. Pass --execute to perform deletions.
 *
 * Usage:
 *   npx ts-node scripts/cleanup-ghl-test-data.ts --email test+booking@example.com
 *   npx ts-node scripts/cleanup-ghl-test-data.ts --email test+booking@example.com --execute
 *   npx ts-node scripts/cleanup-ghl-test-data.ts --email test+booking@example.com --execute --include-db
 */
import dotenv from 'dotenv';
dotenv.config();

import { isLiveProduction } from '../src/config/appEnv';
import { prisma } from '../src/utils/prisma';
import {
  cancelAppointment,
  deleteContact,
  deleteOpportunity,
  findContactByEmailPublic,
  getOpenOpportunitiesForContact,
  listAppointmentsForContact,
} from '../src/services/ghl';

const BLOCKED_STAFF_EMAILS = new Set([
  'lionel@leadersperformance.ae',
  'info@leadersperformance.ae',
]);

function parseArgs(argv: string[]) {
  const emailIdx = argv.indexOf('--email');
  const email = emailIdx >= 0 ? (argv[emailIdx + 1] || '').trim().toLowerCase() : '';
  const execute = argv.includes('--execute');
  const includeDb = argv.includes('--include-db');
  return { email, execute, includeDb };
}

async function main() {
  const { email, execute, includeDb } = parseArgs(process.argv.slice(2));

  if (!email || !email.includes('@')) {
    console.error('Usage: npx ts-node scripts/cleanup-ghl-test-data.ts --email <test-email> [--execute] [--include-db]');
    process.exit(1);
  }

  if (BLOCKED_STAFF_EMAILS.has(email)) {
    console.error(`[REFUSED] "${email}" is a protected staff email and cannot be deleted.`);
    process.exit(1);
  }

  if (includeDb && execute && isLiveProduction()) {
    console.error('[REFUSED] --include-db with --execute is blocked when APP_ENV/NODE_ENV is production.');
    process.exit(1);
  }

  console.log(`[GHL Cleanup] Mode: ${execute ? 'EXECUTE' : 'DRY-RUN'} | Email: ${email} | Include DB: ${includeDb}`);

  const contact = await findContactByEmailPublic(email);
  let appointments: any[] = [];
  let opportunities: any[] = [];

  if (contact?.id) {
    appointments = await listAppointmentsForContact(contact.id).catch((err) => {
      console.warn('[GHL Cleanup] Could not list appointments:', err?.message || err);
      return [];
    });
    opportunities = await getOpenOpportunitiesForContact(contact.id);
    console.log(`[GHL] Contact found: id=${contact.id} | appointments=${appointments.length} | openOpportunities=${opportunities.length}`);
  } else {
    console.log('[GHL] No contact found for this email.');
  }

  const dbCounts = {
    pressureScanSubmissions: await prisma.pressureScanSubmission.count({ where: { email } }),
    pressureScanQualifications: await prisma.pressureScanQualification.count({ where: { email } }),
    scheduledEmails: await prisma.scheduledEmail.count({ where: { contactEmail: email } }),
    strategicConversationRequests: await prisma.strategicConversationRequest.count({ where: { email } }),
  };
  console.log('[DB] Matching rows:', JSON.stringify(dbCounts));

  if (!execute) {
    console.log('[GHL Cleanup] Dry-run complete. No records were modified. Re-run with --execute to delete.');
    return;
  }

  if (contact?.id) {
    for (const appt of appointments) {
      if (!appt?.id) continue;
      if (String(appt.appointmentStatus || appt.status || '').toLowerCase() === 'cancelled') {
        console.log(`[GHL] Appointment ${appt.id} is already cancelled.`);
        continue;
      }
      await cancelAppointment(appt.id);
      console.log(`[GHL] Cancelled appointment ${appt.id}.`);
    }

    for (const opp of opportunities) {
      if (!opp?.id) continue;
      const deleted = await deleteOpportunity(opp.id);
      console.log(`[GHL] Opportunity ${opp.id}: ${deleted ? 'deleted' : 'failed'}.`);
    }

    const contactDeleted = await deleteContact(contact.id);
    console.log(`[GHL] Contact ${contact.id}: ${contactDeleted ? 'deleted' : 'failed'}.`);
  }

  if (includeDb) {
    const [subs, quals, sched, strat] = await Promise.all([
      prisma.pressureScanSubmission.deleteMany({ where: { email } }),
      prisma.pressureScanQualification.deleteMany({ where: { email } }),
      prisma.scheduledEmail.deleteMany({ where: { contactEmail: email } }),
      prisma.strategicConversationRequest.deleteMany({ where: { email } }),
    ]);
    console.log(
      '[DB] Deleted staging rows:',
      JSON.stringify({
        pressureScanSubmissions: subs.count,
        pressureScanQualifications: quals.count,
        scheduledEmails: sched.count,
        strategicConversationRequests: strat.count,
      })
    );
  }
}

main()
  .catch((err) => {
    console.error('[GHL Cleanup] Error:', err?.message || err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
