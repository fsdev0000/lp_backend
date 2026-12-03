import dotenv from 'dotenv';
import path from 'path';
import Stripe from 'stripe';
import { prisma } from '../src/utils/prisma';
import { getEnvStripeSecretKey, isLiveStripeEnvironment } from '../src/services/stripeWebhookEnv';

dotenv.config({ path: path.resolve(__dirname, '../.env') });

const PRODUCT_NAME = 'Reset by Discipline';
const UNIT_AMOUNT = 25000; // US $250.00
const CURRENCY = 'usd';

async function ensureProductAndPrice(secretKey: string) {
  const mode = secretKey.startsWith('sk_live_') ? 'live' : 'test';
  const stripe = new Stripe(secretKey);

  const products = await stripe.products.list({ active: true, limit: 100 });
  let product = products.data.find(
    (p) => p.name.trim().toLowerCase() === PRODUCT_NAME.toLowerCase() || p.metadata?.courseSlug === 'reset-by-discipline'
  );

  if (!product) {
    product = await stripe.products.create({
      name: PRODUCT_NAME,
      description: 'Reset by Discipline — Recorded Founder-Led Masterclass by Lionel Eersteling (6 sessions)',
      metadata: {
        module: 'courses',
        courseSlug: 'reset-by-discipline',
      },
    });
  }

  const prices = await stripe.prices.list({ product: product.id, active: true, limit: 100 });
  let price = prices.data.find(
    (pr) => pr.currency === CURRENCY && pr.unit_amount === UNIT_AMOUNT && pr.type === 'one_time'
  );

  if (!price) {
    price = await stripe.prices.create({
      product: product.id,
      currency: CURRENCY,
      unit_amount: UNIT_AMOUNT,
      metadata: {
        module: 'courses',
        courseSlug: 'reset-by-discipline',
      },
    });
  }

  const existingCourse = await prisma.course.findUnique({ where: { slug: 'reset-by-discipline' } });
  let updatedCourseId: string | null = null;
  if (existingCourse) {
    const updated = await prisma.course.update({
      where: { id: existingCourse.id },
      data: {
        stripeProductId: product.id,
        ...(mode === 'live' ? { stripePriceIdLive: price.id } : { stripePriceIdTest: price.id }),
      },
      select: { id: true },
    });
    updatedCourseId = updated.id;
  }

  return {
    mode,
    productId: product.id,
    priceId: price.id,
    unitAmount: UNIT_AMOUNT,
    currency: CURRENCY,
    courseId: updatedCourseId,
  };
}

async function main() {
  const results: Array<Record<string, unknown>> = [];

  const liveKey = process.env.STRIPE_SECRET_KEY_PRODUCTION || (isLiveStripeEnvironment() ? getEnvStripeSecretKey() : '');
  const testKey =
    process.env.STRIPE_SECRET_KEY_STAGING ||
    (process.env.STRIPE_SECRET_KEY?.startsWith('sk_test_') ? process.env.STRIPE_SECRET_KEY : '');

  if (!liveKey && !testKey) {
    const fallback = getEnvStripeSecretKey();
    results.push(await ensureProductAndPrice(fallback));
  } else {
    if (liveKey) results.push(await ensureProductAndPrice(liveKey));
    if (testKey) results.push(await ensureProductAndPrice(testKey));
  }

  console.log(JSON.stringify({ ok: true, provisioned: results }));
}

main()
  .catch((err) => {
    console.error('[ensure-reset-stripe-product] Failed:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
