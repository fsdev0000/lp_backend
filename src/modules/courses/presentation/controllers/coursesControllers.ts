import { Request, Response } from 'express';
import { ZodError } from 'zod';
import { MediaStreamResult } from '../../application/adapters/interfaces';
import { CoursesModuleConfig } from '../../config/courses.config';
import { CourseDomainError, MissingRequiredFieldsError } from '../../domain/errors/CourseDomainError';
import {
  getMasterclassWorksheetPdfBuffer,
  getWorksheetReviewDossier,
  renderWorksheetReviewHtml,
} from '../../../../services/masterclassService';
import {
  ArchiveCourseUseCase,
  CreateCourseUseCase,
  CreateResourceUseCase,
  CreateSectionUseCase,
  CreateVideoUseCase,
  DeleteVideoUseCase,
  ListAdminCoursesUseCase,
  PublishCourseUseCase,
  UpdateCourseUseCase,
  UpdateSectionUseCase,
  UpdateVideoUseCase,
} from '../../application/use-cases/adminUseCases';
import { LogoutUseCase, RequestOtpUseCase, VerifyOtpUseCase } from '../../application/use-cases/authUseCases';
import { GetPublicCourseBySlugUseCase, ListPublicCoursesUseCase } from '../../application/use-cases/catalogUseCases';
import {
  ConfirmCourseCheckoutUseCase,
  CreateCourseCheckoutUseCase,
  ManualGrantEnrollmentUseCase,
  RevokeEnrollmentUseCase,
} from '../../application/use-cases/enrollmentUseCases';
import {
  isCheckoutSessionId,
  takeCheckoutSessionLookup,
} from '../../../../services/stripeWebhookEnv';
import {
  CompleteVideoUseCase,
  GetCourseContentUseCase,
  GetCourseProgressUseCase,
  GetCourseVideosUseCase,
  GetMyCoursesUseCase,
  GetVideoPlaybackUseCase,
  StreamCourseImageUseCase,
  StreamCourseResourceUseCase,
  StreamCourseVideoThumbnailUseCase,
  StreamCourseVideoUseCase,
  UpdateVideoProgressUseCase,
} from '../../application/use-cases/learningUseCases';
import { GetMyLearningUseCase } from '../../application/use-cases/myLearningUseCase';
import {
  GetResetProgressUseCase,
  RecordResetProgressUseCase,
  SaveResetWorksheetUseCase,
} from '../../application/use-cases/resetProgressUseCases';
import {
  GenerateResetPlanUseCase,
  GetResetPlanPdfUseCase,
  GetResetPlanUseCase,
  GetResetReviewSlotsUseCase,
  SaveResetPlanDraftUseCase,
  SaveResetReviewDraftUseCase,
  SubmitResetReviewUseCase,
} from '../../application/use-cases/resetPlanReviewUseCases';
import {
  CreateCheckoutSchema,
  CreateCourseSchema,
  CreateResourceSchema,
  CreateSectionSchema,
  CreateVideoSchema,
  GeneratePlanSchema,
  ManualGrantSchema,
  RequestOtpSchema,
  ResetProgressEventSchema,
  RevokeEnrollmentSchema,
  SavePlanDraftSchema,
  SaveResetWorksheetSchema,
  SaveReviewDraftSchema,
  SubmitReviewSchema,
  UpdateCourseSchema,
  UpdateSectionSchema,
  UpdateVideoProgressSchema,
  UpdateVideoSchema,
  VerifyOtpSchema,
} from '../validation/coursesSchemas';

function paramStr(req: Request, key: string): string {
  const val = req.params[key];
  return Array.isArray(val) ? val[0] : String(val || '');
}

export function handleCourseError(res: Response, err: unknown): void {
  if (err instanceof CourseDomainError) {
    res.status(err.statusCode).json({
      success: false,
      error: err.code,
      message: err.message,
      ...(err instanceof MissingRequiredFieldsError ? { missingKeys: err.missingKeys } : {}),
      ...(err.details ? { details: err.details } : {}),
    });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({
      success: false,
      error: 'VALIDATION_ERROR',
      message: err.issues[0]?.message || 'Invalid request payload.',
      details: { issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
    });
    return;
  }

  // Transient database / connection-pool timeouts return 503 instead of 500
  const errObj = err as any;
  const prismaCode = typeof errObj?.code === 'string' ? errObj.code : '';
  const errName = typeof errObj?.name === 'string' ? errObj.name : '';
  const errMsg = err instanceof Error ? err.message : String(err || '');
  const isTransientDbError =
    ['P1001', 'P1002', 'P1008', 'P1017', 'P2024'].includes(prismaCode) ||
    errName === 'PrismaClientInitializationError' ||
    /timed out|timeout|connection pool|can't reach database/i.test(errMsg);
  if (isTransientDbError) {
    console.warn('[Courses] Transient DB/timeout error (503):', errMsg);
    res.status(503).json({
      success: false,
      error: 'SERVICE_UNAVAILABLE',
      message: 'The service is temporarily busy. Please try again in a moment.',
    });
    return;
  }

  console.error('[Courses] Unhandled error:', errMsg);
  res.status(500).json({
    success: false,
    error: 'INTERNAL_SERVER_ERROR',
    message: 'An unexpected error occurred.',
  });
}

function setSessionCookie(res: Response, config: CoursesModuleConfig, token: string, expiresAt: Date): void {
  res.cookie(config.cookieName, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    expires: expiresAt,
  });
}

function clearSessionCookie(res: Response, config: CoursesModuleConfig): void {
  res.clearCookie(config.cookieName, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
  });
}

export class CourseAuthController {
  constructor(
    private readonly requestOtpUC: RequestOtpUseCase,
    private readonly verifyOtpUC: VerifyOtpUseCase,
    private readonly logoutUC: LogoutUseCase,
    private readonly config: CoursesModuleConfig
  ) {}

  requestOtp = async (req: Request, res: Response) => {
    try {
      const { email } = RequestOtpSchema.parse(req.body || {});
      const result = await this.requestOtpUC.execute({ email, ipAddress: req.ip });
      res.status(200).json({
        success: true,
        message: 'If this email is valid, a 6-digit verification code has been sent.',
        expiresInSeconds: result.expiresInSeconds,
        resendCooldownSeconds: result.resendCooldownSeconds,
      });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  verifyOtp = async (req: Request, res: Response) => {
    try {
      const { email, code } = VerifyOtpSchema.parse(req.body || {});
      const session = await this.verifyOtpUC.execute({
        email,
        code,
        ipAddress: req.ip,
        userAgent: req.get('user-agent'),
      });
      setSessionCookie(res, this.config, session.rawToken, session.expiresAt);
      res.status(200).json({
        success: true,
        authenticated: true,
        email: session.email,
        expiresAt: session.expiresAt.toISOString(),
        sessionToken: session.rawToken,
      });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  getSession = async (req: Request, res: Response) => {
    if (!req.courseSession) {
      res.status(200).json({ success: true, authenticated: false });
      return;
    }
    res.status(200).json({
      success: true,
      authenticated: true,
      email: req.courseSession.email,
      expiresAt: req.courseSession.expiresAt.toISOString(),
    });
  };

  logout = async (req: Request, res: Response) => {
    try {
      await this.logoutUC.execute(req.courseSession?.sessionId);
      clearSessionCookie(res, this.config);
      res.status(200).json({ success: true, authenticated: false });
    } catch (err) {
      handleCourseError(res, err);
    }
  };
}

function pipeMediaStream(
  req: Request,
  res: Response,
  streamResult: MediaStreamResult,
  cacheControl: string,
  vary?: string
): void {
  res.setHeader('Cache-Control', cacheControl);
  if (vary) res.setHeader('Vary', vary);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('Content-Type', streamResult.contentType || 'application/octet-stream');
  res.setHeader('Accept-Ranges', streamResult.acceptRanges || 'bytes');
  if (streamResult.contentLength) res.setHeader('Content-Length', streamResult.contentLength);
  if (streamResult.contentRange) res.setHeader('Content-Range', streamResult.contentRange);
  if (streamResult.etag) res.setHeader('ETag', streamResult.etag);
  if (streamResult.lastModified) res.setHeader('Last-Modified', streamResult.lastModified);

  if (streamResult.status === 416) {
    res.status(416).end();
    return;
  }

  if (req.method === 'HEAD' || !streamResult.body) {
    res.status(streamResult.status).end();
    return;
  }

  const stream = streamResult.body as NodeJS.ReadableStream & { destroy?: () => void };
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (typeof stream.destroy === 'function') {
      stream.destroy();
    }
  };

  stream.on('error', (err: any) => {
    cleanup();
    if (err?.name === 'AbortError' || res.writableEnded) return;
    console.error('[Courses] Media stream error:', err instanceof Error ? err.message : String(err));
    if (!res.headersSent) {
      res.status(502).json({
        success: false,
        error: 'MEDIA_STREAM_ERROR',
        message: 'Unable to stream media asset.',
      });
    } else if (!res.writableEnded) {
      res.end();
    }
  });

  res.on('close', () => {
    if (!res.writableEnded) cleanup();
  });

  res.status(streamResult.status);
  stream.pipe(res);
}

async function handleMediaStreamRequest(
  req: Request,
  res: Response,
  cacheControl: string,
  loader: (opts: {
    range?: string;
    method: 'GET' | 'HEAD';
    signal: AbortSignal;
  }) => Promise<MediaStreamResult>,
  vary?: string
): Promise<void> {
  const ac = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) ac.abort();
  });

  try {
    const method = req.method === 'HEAD' ? 'HEAD' : 'GET';
    const range = typeof req.headers.range === 'string' ? req.headers.range : undefined;
    const streamResult = await loader({ range, method, signal: ac.signal });
    if (ac.signal.aborted || res.headersSent) return;
    pipeMediaStream(req, res, streamResult, cacheControl, vary);
  } catch (err) {
    if (ac.signal.aborted && (err as any)?.name === 'AbortError') return;
    if (!res.headersSent) {
      handleCourseError(res, err);
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

export class CourseCatalogController {
  constructor(
    private readonly listPublicUC: ListPublicCoursesUseCase,
    private readonly getBySlugUC: GetPublicCourseBySlugUseCase,
    private readonly checkoutUC: CreateCourseCheckoutUseCase,
    private readonly confirmCheckoutUC: ConfirmCourseCheckoutUseCase,
    private readonly streamCourseImageUC: StreamCourseImageUseCase,
    private readonly config: CoursesModuleConfig
  ) {}

  list = async (req: Request, res: Response) => {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
      const workspaceId = typeof req.query.workspace === 'string' ? req.query.workspace : undefined;
      const result = await this.listPublicUC.execute({
        workspaceId,
        page,
        limit,
        basePath: req.baseUrl || '/api/v1/courses',
      });
      res.status(200).json({ success: true, data: result.items, meta: result.meta });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  getBySlug = async (req: Request, res: Response) => {
    try {
      const course = await this.getBySlugUC.execute(
        paramStr(req, 'slug'),
        req.baseUrl || '/api/v1/courses'
      );
      res.status(200).json({ success: true, data: course });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  streamCourseThumbnail = async (req: Request, res: Response) => {
    await handleMediaStreamRequest(req, res, 'private, max-age=300', (opts) =>
      this.streamCourseImageUC.execute({
        slugOrId: paramStr(req, 'slug'),
        kind: 'thumbnail',
        ...opts,
      })
    );
  };

  streamCourseCover = async (req: Request, res: Response) => {
    await handleMediaStreamRequest(req, res, 'private, max-age=300', (opts) =>
      this.streamCourseImageUC.execute({
        slugOrId: paramStr(req, 'slug'),
        kind: 'cover',
        ...opts,
      })
    );
  };

  checkout = async (req: Request, res: Response) => {
    try {
      const body = CreateCheckoutSchema.parse(req.body || {});
      const result = await this.checkoutUC.execute({
        courseId: paramStr(req, 'id'),
        email: body.email,
        fullName: body.fullName,
        company: body.company,
        privacyConsent: body.privacyConsent,
        how_did_you_hear: body.how_did_you_hear,
        how_did_you_hear_other: body.how_did_you_hear_other,
        attribution: body.attribution,
        source: body.source,
        returnUrl: body.returnUrl,
        locale: body.locale,
      });
      res.status(200).json({ success: true, ...result });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  confirmCheckout = async (req: Request, res: Response) => {
    try {
      const rawSessionId =
        typeof req.query.session_id === 'string' ? req.query.session_id.trim() : '';
      if (!isCheckoutSessionId(rawSessionId)) {
        res.status(400).json({
          success: false,
          error: 'INVALID_SESSION_ID',
          message: 'A valid Stripe checkout session_id is required.',
        });
        return;
      }

      if (!takeCheckoutSessionLookup(rawSessionId)) {
        res.status(429).json({
          success: false,
          error: 'RATE_LIMITED',
          message: 'Too many confirmation attempts for this session. Please try again shortly.',
        });
        return;
      }

      const result = await this.confirmCheckoutUC.execute({
        courseId: paramStr(req, 'id'),
        sessionId: rawSessionId,
        existingSessionEmail: req.courseSession?.email ?? null,
        ipAddress: req.ip,
        userAgent: req.get('user-agent'),
      });

      if (result.autoSession) {
        setSessionCookie(res, this.config, result.autoSession.rawToken, result.autoSession.expiresAt);
      }

      const { autoSession: _omitted, ...publicPayload } = result;
      res.status(200).json({ success: true, ...publicPayload });
    } catch (err) {
      handleCourseError(res, err);
    }
  };
}

export class CourseLearningController {
  constructor(
    private readonly myCoursesUC: GetMyCoursesUseCase,
    private readonly contentUC: GetCourseContentUseCase,
    private readonly playbackUC: GetVideoPlaybackUseCase,
    private readonly progressUC: GetCourseProgressUseCase,
    private readonly updateProgressUC: UpdateVideoProgressUseCase,
    private readonly completeVideoUC: CompleteVideoUseCase,
    private readonly courseVideosUC: GetCourseVideosUseCase,
    private readonly streamVideoUC: StreamCourseVideoUseCase,
    private readonly streamVideoThumbnailUC: StreamCourseVideoThumbnailUseCase,
    private readonly streamResourceUC: StreamCourseResourceUseCase,
    private readonly getResetProgressUC: GetResetProgressUseCase,
    private readonly recordResetProgressUC: RecordResetProgressUseCase,
    private readonly saveResetWorksheetUC: SaveResetWorksheetUseCase,
    private readonly saveResetPlanDraftUC: SaveResetPlanDraftUseCase,
    private readonly generateResetPlanUC: GenerateResetPlanUseCase,
    private readonly getResetPlanUC: GetResetPlanUseCase,
    private readonly getResetPlanPdfUC: GetResetPlanPdfUseCase,
    private readonly saveResetReviewDraftUC: SaveResetReviewDraftUseCase,
    private readonly getResetReviewSlotsUC: GetResetReviewSlotsUseCase,
    private readonly submitResetReviewUC: SubmitResetReviewUseCase,
    private readonly getMyLearningUC: GetMyLearningUseCase
  ) {}

  myLearning = async (req: Request, res: Response) => {
    try {
      const data = await this.getMyLearningUC.execute(req.courseSession!.email);
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  myCourses = async (req: Request, res: Response) => {
    try {
      const data = await this.myCoursesUC.execute(
        req.courseSession!.email,
        req.baseUrl || '/api/v1/courses'
      );
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  getContent = async (req: Request, res: Response) => {
    try {
      const data = await this.contentUC.execute({
        courseId: paramStr(req, 'id'),
        email: req.courseSession!.email,
        basePath: req.baseUrl || '/api/v1/courses',
      });
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  getVideoPlayback = async (req: Request, res: Response) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store');
      const data = await this.playbackUC.execute({
        courseId: paramStr(req, 'id'),
        videoId: paramStr(req, 'videoId'),
        email: req.courseSession?.email ?? null,
        basePath: req.baseUrl || '/api/v1/courses',
      });
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  getCourseVideos = async (req: Request, res: Response) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store');
      const expiresInSeconds =
        req.query.expiresIn !== undefined ? Number(req.query.expiresIn) : undefined;
      const data = await this.courseVideosUC.execute({
        slugOrId: paramStr(req, 'slug'),
        email: req.courseSession!.email,
        expiresInSeconds,
        basePath: req.baseUrl || '/api/v1/courses',
      });
      res.status(200).json({ success: true, ...data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  streamVideo = async (req: Request, res: Response) => {
    await handleMediaStreamRequest(req, res, 'private, no-store', (opts) =>
      this.streamVideoUC.execute({
        courseIdOrSlug: paramStr(req, 'slug'),
        videoId: paramStr(req, 'videoId'),
        email: req.courseSession?.email ?? null,
        ...opts,
      })
    );
  };

  streamVideoThumbnail = async (req: Request, res: Response) => {
    await handleMediaStreamRequest(
      req,
      res,
      'private, max-age=300',
      (opts) =>
        this.streamVideoThumbnailUC.execute({
          courseIdOrSlug: paramStr(req, 'slug'),
          videoId: paramStr(req, 'videoId'),
          email: req.courseSession?.email ?? null,
          ...opts,
        }),
      'Cookie, Authorization'
    );
  };

  streamResource = async (req: Request, res: Response) => {
    await handleMediaStreamRequest(req, res, 'private, no-store', (opts) =>
      this.streamResourceUC.execute({
        courseIdOrSlug: paramStr(req, 'slug'),
        resourceId: paramStr(req, 'resourceId'),
        email: req.courseSession!.email,
        ...opts,
      })
    );
  };

  getProgress = async (req: Request, res: Response) => {
    try {
      const data = await this.progressUC.execute({
        courseId: paramStr(req, 'id'),
        email: req.courseSession!.email,
      });
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  updateVideoProgress = async (req: Request, res: Response) => {
    try {
      const { positionSeconds } = UpdateVideoProgressSchema.parse(req.body || {});
      const data = await this.updateProgressUC.execute({
        videoId: paramStr(req, 'videoId'),
        email: req.courseSession!.email,
        positionSeconds,
      });
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  completeVideo = async (req: Request, res: Response) => {
    try {
      const data = await this.completeVideoUC.execute({
        videoId: paramStr(req, 'videoId'),
        email: req.courseSession!.email,
      });
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  getResetProgress = async (req: Request, res: Response) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store');
      const data = await this.getResetProgressUC.execute(req.courseSession!.email);
      res.status(200).json({ success: true, ...data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  recordResetProgress = async (req: Request, res: Response) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store');
      const body = ResetProgressEventSchema.parse(req.body || {});
      const data = await this.recordResetProgressUC.execute({
        email: req.courseSession!.email,
        step: body.step,
        event: body.event,
      });
      res.status(200).json({ success: true, ...data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  saveResetWorksheet = async (req: Request, res: Response) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store');
      const body = SaveResetWorksheetSchema.parse(req.body || {});
      const data = await this.saveResetWorksheetUC.execute({
        email: req.courseSession!.email,
        stageRaw: paramStr(req, 'stage'),
        answers: body.answers,
        notes: body.notes,
        final: body.final,
      });
      res.status(200).json({ success: true, ...data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  saveResetPlanDraft = async (req: Request, res: Response) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store');
      const body = SavePlanDraftSchema.parse(req.body || {});
      const data = await this.saveResetPlanDraftUC.execute({
        email: req.courseSession!.email,
        answers: body.answers,
        locale: body.locale,
      });
      res.status(200).json({ success: true, ...data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  generateResetPlan = async (req: Request, res: Response) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store');
      const body = GeneratePlanSchema.parse(req.body || {});
      const data = await this.generateResetPlanUC.execute({
        email: req.courseSession!.email,
        answers: body.answers,
        consent: body.consent,
        consentTextVersion: body.consentTextVersion,
        locale: body.locale,
        ipAddress: req.ip ?? null,
        userAgent: req.get('user-agent') ?? null,
      });
      res.status(200).json({ success: true, ...data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  getResetPlan = async (req: Request, res: Response) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store');
      const data = await this.getResetPlanUC.execute(req.courseSession!.email);
      res.status(200).json({ success: true, ...data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  getResetPlanPdf = async (req: Request, res: Response) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store');
      const pdf = await this.getResetPlanPdfUC.execute(req.courseSession!.email);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${pdf.filename}"`);
      res.setHeader('Content-Length', pdf.buffer.length);
      res.end(pdf.buffer);
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  saveResetReviewDraft = async (req: Request, res: Response) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store');
      const body = SaveReviewDraftSchema.parse(req.body || {});
      const data = await this.saveResetReviewDraftUC.execute({
        email: req.courseSession!.email,
        body,
      });
      res.status(200).json({ success: true, ...data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  getResetReviewSlots = async (req: Request, res: Response) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store');
      const timezone = typeof req.query.timezone === 'string' ? req.query.timezone : undefined;
      const data = await this.getResetReviewSlotsUC.execute({
        email: req.courseSession!.email,
        timezone,
      });
      res.status(200).json({ success: true, ...data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  submitResetReview = async (req: Request, res: Response) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store');
      const body = SubmitReviewSchema.parse(req.body || {});
      const data = await this.submitResetReviewUC.execute({
        email: req.courseSession!.email,
        body,
      });
      res.status(200).json({ success: true, ...data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };
}

export class CourseAdminController {
  constructor(
    private readonly listAdminUC: ListAdminCoursesUseCase,
    private readonly createCourseUC: CreateCourseUseCase,
    private readonly updateCourseUC: UpdateCourseUseCase,
    private readonly publishCourseUC: PublishCourseUseCase,
    private readonly archiveCourseUC: ArchiveCourseUseCase,
    private readonly createSectionUC: CreateSectionUseCase,
    private readonly updateSectionUC: UpdateSectionUseCase,
    private readonly createVideoUC: CreateVideoUseCase,
    private readonly updateVideoUC: UpdateVideoUseCase,
    private readonly deleteVideoUC: DeleteVideoUseCase,
    private readonly createResourceUC: CreateResourceUseCase,
    private readonly manualGrantUC: ManualGrantEnrollmentUseCase,
    private readonly revokeEnrollmentUC: RevokeEnrollmentUseCase
  ) {}

  listCourses = async (req: Request, res: Response) => {
    try {
      const workspace = typeof req.query.workspace === 'string' ? req.query.workspace : undefined;
      const data = await this.listAdminUC.execute(req.courseAdminActor!, workspace);
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  createCourse = async (req: Request, res: Response) => {
    try {
      const body = CreateCourseSchema.parse(req.body || {});
      const data = await this.createCourseUC.execute(req.courseAdminActor!, body);
      res.status(201).json({ success: true, data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  updateCourse = async (req: Request, res: Response) => {
    try {
      const body = UpdateCourseSchema.parse(req.body || {});
      const data = await this.updateCourseUC.execute(req.courseAdminActor!, paramStr(req, 'id'), body);
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  publishCourse = async (req: Request, res: Response) => {
    try {
      const data = await this.publishCourseUC.execute(req.courseAdminActor!, paramStr(req, 'id'));
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  archiveCourse = async (req: Request, res: Response) => {
    try {
      const data = await this.archiveCourseUC.execute(req.courseAdminActor!, paramStr(req, 'id'));
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  createSection = async (req: Request, res: Response) => {
    try {
      const body = CreateSectionSchema.parse(req.body || {});
      const data = await this.createSectionUC.execute(req.courseAdminActor!, paramStr(req, 'id'), body);
      res.status(201).json({ success: true, data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  updateSection = async (req: Request, res: Response) => {
    try {
      const body = UpdateSectionSchema.parse(req.body || {});
      const data = await this.updateSectionUC.execute(req.courseAdminActor!, paramStr(req, 'sectionId'), body);
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  createVideo = async (req: Request, res: Response) => {
    try {
      const body = CreateVideoSchema.parse(req.body || {});
      const data = await this.createVideoUC.execute(req.courseAdminActor!, paramStr(req, 'sectionId'), body);
      res.status(201).json({ success: true, data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  updateVideo = async (req: Request, res: Response) => {
    try {
      const body = UpdateVideoSchema.parse(req.body || {});
      const data = await this.updateVideoUC.execute(req.courseAdminActor!, paramStr(req, 'videoId'), body);
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  deleteVideo = async (req: Request, res: Response) => {
    try {
      await this.deleteVideoUC.execute(req.courseAdminActor!, paramStr(req, 'videoId'));
      res.status(200).json({ success: true, message: 'Video deleted.' });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  createResource = async (req: Request, res: Response) => {
    try {
      const body = CreateResourceSchema.parse(req.body || {});
      const data = await this.createResourceUC.execute(req.courseAdminActor!, paramStr(req, 'id'), body);
      res.status(201).json({ success: true, data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  grantEnrollment = async (req: Request, res: Response) => {
    try {
      const body = ManualGrantSchema.parse(req.body || {});
      const data = await this.manualGrantUC.execute({
        courseId: paramStr(req, 'id'),
        email: body.email,
        fullName: body.fullName,
        company: body.company,
        expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
        grantedByStaffId: req.courseAdminActor!.id,
      });
      res.status(201).json({ success: true, data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  revokeEnrollment = async (req: Request, res: Response) => {
    try {
      const body = RevokeEnrollmentSchema.parse(req.body || {});
      const data = await this.revokeEnrollmentUC.execute({
        courseId: paramStr(req, 'id'),
        email: body.email,
        reason: body.reason,
      });
      res.status(200).json({ success: true, data });
    } catch (err) {
      handleCourseError(res, err);
    }
  };

  reviewResetWorksheet = async (req: Request, res: Response) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store');
      const ref = paramStr(req, 'ref');
      if (req.query.format === 'pdf') {
        const pdf = await getMasterclassWorksheetPdfBuffer(ref);
        if (!pdf || pdf.submission?.courseKey !== 'reset-by-discipline') {
          res.status(404).json({ success: false, error: 'NOT_FOUND', message: 'Reset worksheet submission not found.' });
          return;
        }
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${pdf.filename}"`);
        res.setHeader('Content-Length', pdf.buffer.length);
        res.end(pdf.buffer);
        return;
      }

      const dossier = await getWorksheetReviewDossier(ref);
      if (!dossier.submission || dossier.submission.courseKey !== 'reset-by-discipline') {
        res.status(404).json({ success: false, error: 'NOT_FOUND', message: 'Reset worksheet submission not found.' });
        return;
      }
      const html = renderWorksheetReviewHtml(ref, dossier);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.status(200).send(html);
    } catch (err) {
      handleCourseError(res, err);
    }
  };
}
