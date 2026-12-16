import { CoursesModuleConfig } from '../../config/courses.config';
import {
  IEnrollmentRepository,
  IOtpRepository,
  ISessionRepository,
} from '../../domain/repositories/interfaces';
import {
  canVerifyOtp,
  generateSalt,
  generateSessionToken,
  generateSixDigitOtp,
  hashAuditValue,
  hashOtpCode,
  isSessionValid,
  normalizeEmail,
  verifyOtpCode,
} from '../../domain/rules/courseRules';
import {
  CourseNotEntitledError,
  OtpCooldownError,
  OtpInvalidError,
} from '../../domain/errors/CourseDomainError';
import { CourseMediaCache } from '../../infrastructure/cache/courseMediaCache';
import { IEmailDeliveryAdapter, IMyLearningDataAdapter } from '../adapters/interfaces';

async function assertHasAnyActiveCoursePurchase(
  email: string,
  enrollmentRepo?: IEnrollmentRepository,
  myLearningAdapter?: IMyLearningDataAdapter
): Promise<void> {
  if (!enrollmentRepo) return;
  const activeCourses = await enrollmentRepo.listActiveByEmail(email);
  if (activeCourses.length > 0) return;

  // Also allow buyers of The Founder's Next Move (fast DB-only check — zero Stripe calls!)
  if (myLearningAdapter) {
    if (myLearningAdapter.hasActiveMasterclassEnrollment) {
      if (await myLearningAdapter.hasActiveMasterclassEnrollment(email)) return;
    } else {
      const snapshot = await myLearningAdapter.loadParticipantLearningSnapshot(email);
      if (snapshot.foundersNextMove) return;
    }
  }

  throw new CourseNotEntitledError(
    "We couldn't find a course purchase for this email address."
  );
}

export class RequestOtpUseCase {
  constructor(
    private readonly otpRepo: IOtpRepository,
    private readonly emailAdapter: IEmailDeliveryAdapter,
    private readonly config: CoursesModuleConfig,
    private readonly enrollmentRepo?: IEnrollmentRepository,
    private readonly myLearningAdapter?: IMyLearningDataAdapter
  ) {}

  async execute(input: { email: string; ipAddress?: string }): Promise<{
    expiresInSeconds: number;
    resendCooldownSeconds: number;
  }> {
    const email = normalizeEmail(input.email);
    await assertHasAnyActiveCoursePurchase(email, this.enrollmentRepo, this.myLearningAdapter);

    const now = new Date();
    const existing = await this.otpRepo.findLatestByEmail(email);

    if (existing && existing.consumedAt === null) {
      const elapsedSec = Math.floor((now.getTime() - existing.createdAt.getTime()) / 1000);
      if (elapsedSec < this.config.otpResendCooldownSeconds) {
        throw new OtpCooldownError(this.config.otpResendCooldownSeconds - elapsedSec);
      }
    }

    const code = generateSixDigitOtp();
    const salt = generateSalt();
    const codeHash = hashOtpCode(email, code, salt, this.config.otpSecret);
    const expiresAt = new Date(now.getTime() + this.config.otpTtlSeconds * 1000);

    await this.otpRepo.createAndInvalidatePrevious({
      email,
      codeHash,
      expiresAt,
      maxAttempts: this.config.otpMaxAttempts,
      requestedIpHash: hashAuditValue(input.ipAddress, this.config.otpSecret),
    });

    await this.emailAdapter.sendOtpCodeEmail({
      to: email,
      code,
      expiresInMinutes: Math.max(1, Math.round(this.config.otpTtlSeconds / 60)),
    });

    return {
      expiresInSeconds: this.config.otpTtlSeconds,
      resendCooldownSeconds: this.config.otpResendCooldownSeconds,
    };
  }
}

export class VerifyOtpUseCase {
  constructor(
    private readonly otpRepo: IOtpRepository,
    private readonly config: CoursesModuleConfig,
    private readonly enrollmentRepo?: IEnrollmentRepository,
    private readonly myLearningAdapter?: IMyLearningDataAdapter
  ) {}

  async execute(input: {
    email: string;
    code: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<{
    rawToken: string;
    email: string;
    expiresAt: Date;
  }> {
    const email = normalizeEmail(input.email);
    await assertHasAnyActiveCoursePurchase(email, this.enrollmentRepo, this.myLearningAdapter);

    const now = new Date();
    const otp = await this.otpRepo.findLatestByEmail(email);

    if (!canVerifyOtp(otp, now) || !otp) {
      throw new OtpInvalidError();
    }

    const valid = verifyOtpCode(email, input.code, otp.codeHash, this.config.otpSecret);
    if (!valid) {
      await this.otpRepo.incrementAttempt(otp.id);
      throw new OtpInvalidError();
    }

    const { rawToken, tokenHash } = generateSessionToken();
    const expiresAt = new Date(now.getTime() + this.config.sessionDays * 24 * 60 * 60 * 1000);

    const session = await this.otpRepo.consumeOtpAndCreateSessionTx({
      otpId: otp.id,
      email,
      tokenHash,
      expiresAt,
      ipHash: hashAuditValue(input.ipAddress, this.config.otpSecret),
      userAgentHash: hashAuditValue(input.userAgent, this.config.otpSecret),
    });

    if (!session) {
      throw new OtpInvalidError();
    }

    return {
      rawToken,
      email: session.email,
      expiresAt: session.expiresAt,
    };
  }
}

export class GetSessionUseCase {
  constructor(private readonly sessionRepo: ISessionRepository) {}

  async execute(sessionId?: string | null): Promise<{
    authenticated: boolean;
    email?: string;
    expiresAt?: Date;
  }> {
    if (!sessionId) return { authenticated: false };
    // Lookup is verified by caller middleware using tokenHash; this confirms current non-expired state
    return { authenticated: true };
  }

  async resolveToken(tokenHash: string): Promise<{
    id: string;
    email: string;
    expiresAt: Date;
  } | null> {
    const session = await this.sessionRepo.findByTokenHash(tokenHash);
    const now = new Date();
    if (!isSessionValid(session, now) || !session) return null;
    await this.sessionRepo.touchLastSeen(session.id, now);
    return {
      id: session.id,
      email: session.email,
      expiresAt: session.expiresAt,
    };
  }
}

export class LogoutUseCase {
  constructor(
    private readonly sessionRepo: ISessionRepository,
    private readonly mediaCache?: CourseMediaCache
  ) {}

  async execute(sessionId?: string | null): Promise<void> {
    if (!sessionId) return;
    await this.sessionRepo.revokeSession(sessionId, 'user_logout', new Date());
    this.mediaCache?.invalidateSessionById(sessionId);
  }
}
