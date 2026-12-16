import { normalizeEmail } from '../../domain/rules/courseRules';
import { IMyLearningDataAdapter } from '../adapters/interfaces';

export interface MyLearningCourseItem {
  slug: 'founders-next-move';
  lessonsCompleted: number;
  lessonsTotal: number;
  percent: number;
  nextLesson: { key: string; title: string } | null;
  continueUrl: string;
}

export interface MyLearningPaymentItem {
  id: string;
  courseSlug: string;
  status: 'PAID' | 'REFUNDED';
  amountMinor: number;
  currency: string;
  paidAt: string;
  receiptUrl: string | null;
  invoiceUrl: string | null;
}

export interface MyLearningResponseData {
  participant: {
    email: string;
    fullName: string | null;
  };
  courses: MyLearningCourseItem[];
  payments: MyLearningPaymentItem[];
  totalPaid: Array<{ currency: string; amountMinor: number }>;
}

const FNM_STAGES: Array<{ key: string; title: string }> = [
  { key: 'stage-1', title: 'Define the Next Stage' },
  { key: 'stage-2', title: 'Success Changes the Game' },
  { key: 'stage-3', title: 'Prepare for Performance' },
  { key: 'stage-4', title: 'Your Next Move' },
];

export class GetMyLearningUseCase {
  constructor(private readonly myLearningAdapter: IMyLearningDataAdapter) {}

  async execute(rawEmail: string): Promise<MyLearningResponseData> {
    const email = normalizeEmail(rawEmail);
    const snapshot = await this.myLearningAdapter.loadParticipantLearningSnapshot(email);

    // 1. Participant fullName (from course_enrollments.full_name or masterclass_enrollments.full_name, else null)
    const fullName = snapshot.fullName && snapshot.fullName.trim().length > 0
      ? snapshot.fullName.trim()
      : null;

    // 2. courses[]: Only The Founder's Next Move (Reset by Discipline uses /reset-by-discipline/progress)
    const courses: MyLearningCourseItem[] = [];
    if (snapshot.foundersNextMove) {
      const fnm = snapshot.foundersNextMove;
      const lessonsTotal = FNM_STAGES.length;
      const isSubmitted = fnm.submissionStatus === 'submitted' || fnm.courseProgress >= 100;
      const fromProgress = Math.round((Math.max(0, Math.min(100, fnm.courseProgress)) / 100) * lessonsTotal);
      const fromStage = Math.max(0, Math.min(lessonsTotal, (fnm.currentStage || 1) - 1));
      const lessonsCompleted = isSubmitted
        ? lessonsTotal
        : Math.min(lessonsTotal, Math.max(fromProgress, fromStage));
      const percent = Math.round((lessonsCompleted / lessonsTotal) * 100);
      const nextLesson = lessonsCompleted >= lessonsTotal ? null : FNM_STAGES[lessonsCompleted] ?? null;

      courses.push({
        slug: 'founders-next-move',
        lessonsCompleted,
        lessonsTotal,
        percent,
        nextLesson,
        continueUrl: '/masterclass',
      });
    }

    // 3. payments[]: PAID or REFUNDED payments across all courses, newest first, zero card details
    const payments: MyLearningPaymentItem[] = snapshot.payments
      .filter((p) => p.status === 'PAID' || p.status === 'REFUNDED')
      .map((p) => ({
        id: p.id,
        courseSlug: p.courseSlug,
        status: p.status,
        amountMinor: Math.max(0, Math.round(p.amountMinor)),
        currency: (p.currency || 'usd').trim().toLowerCase(),
        paidAt: p.paidAt.toISOString(),
        receiptUrl: p.receiptUrl ?? null,
        invoiceUrl: p.invoiceUrl ?? null,
      }))
      .sort((a, b) => new Date(b.paidAt).getTime() - new Date(a.paidAt).getTime());

    // 4. totalPaid[]: Per currency, refunds excluded
    const totalsByCurrency = new Map<string, number>();
    for (const p of payments) {
      if (p.status !== 'PAID') continue;
      totalsByCurrency.set(p.currency, (totalsByCurrency.get(p.currency) || 0) + p.amountMinor);
    }
    const totalPaid = Array.from(totalsByCurrency.entries()).map(([currency, amountMinor]) => ({
      currency,
      amountMinor,
    }));

    return {
      participant: { email, fullName },
      courses,
      payments,
      totalPaid,
    };
  }
}
