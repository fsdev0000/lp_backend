import { prisma } from '../src/utils/prisma';

interface StepSeed {
  step: string;
  title: string;
  durationSeconds: number;
  sortOrder: number;
}

const RESET_STEPS: StepSeed[] = [
  { step: 'orientation', title: 'Orientation', durationSeconds: 143, sortOrder: 1 },
  { step: 'stage-1', title: 'Stage 1', durationSeconds: 228, sortOrder: 2 },
  { step: 'stage-2', title: 'Stage 2', durationSeconds: 191, sortOrder: 3 },
  { step: 'stage-3', title: 'Stage 3', durationSeconds: 173, sortOrder: 4 },
  { step: 'stage-4', title: 'Stage 4', durationSeconds: 152, sortOrder: 5 },
  { step: 'closing', title: 'Closing', durationSeconds: 139, sortOrder: 6 },
];

async function main() {
  const publish = process.argv.includes('--publish');

  const course = await prisma.course.upsert({
    where: { slug: 'reset-by-discipline' },
    create: {
      workspaceId: 'leaders_performance',
      slug: 'reset-by-discipline',
      title: 'Reset by Discipline',
      subtitle: 'Recorded Founder-Led Program by Mr. Lionel Eersteling',
      description:
        'Six structured recorded sessions (Orientation, Stages 1-4, and Closing) designed to rebuild personal discipline and weekly execution rhythm.',
      thumbnailStorageKey: 'reset-by-discipline/orientation.webp',
      coverStorageKey: 'reset-by-discipline/orientation.webp',
      priceMinor: 25000,
      currency: 'usd',
      accessType: 'PAID',
      status: publish ? 'PUBLISHED' : 'DRAFT',
      visibility: 'PUBLIC',
      publishedAt: publish ? new Date() : null,
      stripeProductId: process.env.STRIPE_RESET_PRODUCT_ID || null,
      stripePriceIdTest: process.env.STRIPE_RESET_PRICE_ID_TEST || null,
      stripePriceIdLive: process.env.STRIPE_RESET_PRICE_ID_LIVE || null,
    },
    update: {
      title: 'Reset by Discipline',
      priceMinor: 25000,
      currency: 'usd',
      accessType: 'PAID',
      ...(process.env.STRIPE_RESET_PRODUCT_ID ? { stripeProductId: process.env.STRIPE_RESET_PRODUCT_ID } : {}),
      ...(process.env.STRIPE_RESET_PRICE_ID_TEST ? { stripePriceIdTest: process.env.STRIPE_RESET_PRICE_ID_TEST } : {}),
      ...(process.env.STRIPE_RESET_PRICE_ID_LIVE ? { stripePriceIdLive: process.env.STRIPE_RESET_PRICE_ID_LIVE } : {}),
      ...(publish ? { status: 'PUBLISHED', publishedAt: new Date() } : {}),
    },
  });

  const section = await prisma.courseSection.upsert({
    where: {
      courseId_sectionKey: {
        courseId: course.id,
        sectionKey: 'course-steps',
      },
    },
    create: {
      courseId: course.id,
      sectionKey: 'course-steps',
      title: 'Reset by Discipline Program',
      description: 'Core recorded steps: Orientation, Stages 1-4, and Closing.',
      sortOrder: 1,
      isPublished: true,
    },
    update: {
      title: 'Reset by Discipline Program',
      isPublished: true,
    },
  });

  for (const item of RESET_STEPS) {
    await prisma.courseVideo.upsert({
      where: {
        courseId_videoKey: {
          courseId: course.id,
          videoKey: item.step,
        },
      },
      create: {
        courseId: course.id,
        sectionId: section.id,
        videoKey: item.step,
        title: item.title,
        videoProvider: 'supabase',
        providerVideoRef: `reset-by-discipline/${item.step}.mp4`,
        thumbnailStorageKey: `reset-by-discipline/${item.step}.webp`,
        durationSeconds: item.durationSeconds,
        sortOrder: item.sortOrder,
        isPreview: false,
        isPublished: true,
      },
      update: {
        sectionId: section.id,
        title: item.title,
        providerVideoRef: `reset-by-discipline/${item.step}.mp4`,
        thumbnailStorageKey: `reset-by-discipline/${item.step}.webp`,
        durationSeconds: item.durationSeconds,
        sortOrder: item.sortOrder,
        isPublished: true,
      },
    });
  }

  console.log(
    JSON.stringify({
      seededCourseId: course.id,
      slug: course.slug,
      status: course.status,
      stepsCount: RESET_STEPS.length,
    })
  );
}

main()
  .catch((err) => {
    console.error('[seed-reset-by-discipline] Failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
