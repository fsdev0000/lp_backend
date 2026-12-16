export class CourseDomainError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  constructor(statusCode: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = new.target.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export class ValidationError extends CourseDomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(400, 'VALIDATION_ERROR', message, details);
  }
}

export class MissingRequiredFieldsError extends CourseDomainError {
  public readonly missingKeys: string[];

  constructor(missingKeys: string[], message = 'All required fields for this stage must be completed.') {
    super(400, 'MISSING_REQUIRED_FIELDS', message, { missingKeys });
    this.missingKeys = missingKeys;
  }
}

export class OtpInvalidError extends CourseDomainError {
  constructor(message = 'The verification code is invalid or has expired.') {
    super(401, 'OTP_INVALID_OR_EXPIRED', message);
  }
}

export class OtpCooldownError extends CourseDomainError {
  constructor(retryAfterSeconds: number) {
    super(
      429,
      'OTP_COOLDOWN',
      `Please wait ${retryAfterSeconds} seconds before requesting a new verification code.`,
      { retryAfterSeconds }
    );
  }
}

export class SessionRequiredError extends CourseDomainError {
  constructor(message = 'Authentication required. Please verify your email code.') {
    super(401, 'SESSION_REQUIRED', message);
  }
}

export class SessionExpiredError extends CourseDomainError {
  constructor(message = 'Your 7-day course session has expired. Request a new email code to sign in.') {
    super(401, 'SESSION_EXPIRED', message);
  }
}

export class CourseNotEntitledError extends CourseDomainError {
  constructor(message = 'Active course enrollment is required to access this content.') {
    super(403, 'COURSE_NOT_ENTITLED', message);
  }
}

export class ForbiddenError extends CourseDomainError {
  constructor(message = 'You do not have permission to perform this action.') {
    super(403, 'FORBIDDEN', message);
  }
}

export class StepLockedError extends CourseDomainError {
  constructor(step: string) {
    super(403, 'STEP_LOCKED', `Step "${step}" is locked until the previous step is completed.`, { step });
  }
}

export class CourseNotCompletedError extends CourseDomainError {
  constructor(
    message = 'Complete the Reset by Discipline masterclass (including the closing step) before creating your 30-Day Plan.'
  ) {
    super(403, 'COURSE_NOT_COMPLETED', message);
  }
}

export class NotFoundError extends CourseDomainError {
  constructor(message = 'Requested resource was not found.') {
    super(404, 'NOT_FOUND', message);
  }
}

export class ConflictError extends CourseDomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(409, 'CONFLICT', message, details);
  }
}

export class SlotTakenError extends CourseDomainError {
  constructor(message = 'This time slot was just taken. Please select another available slot.') {
    super(409, 'SLOT_TAKEN', message);
  }
}

export class ReviewAlreadySubmittedError extends CourseDomainError {
  constructor(message = 'Your Day 30 review has already been submitted and is read-only.') {
    super(409, 'REVIEW_ALREADY_SUBMITTED', message);
  }
}

export class CourseNotPublishableError extends CourseDomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(422, 'COURSE_NOT_PUBLISHABLE', message, details);
  }
}
