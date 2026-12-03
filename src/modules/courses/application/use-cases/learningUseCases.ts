import { CoursesModuleConfig } from '../../config/courses.config';
import { CourseEntity, CourseVideoEntity, EnrollmentEntity } from '../../domain/entities/types';
import {
  CourseNotEntitledError,
  NotFoundError,
  SessionRequiredError,
  StepLockedError,
} from '../../domain/errors/CourseDomainError';
import {
  ICourseRepository,
  IEnrollmentRepository,
  IProgressRepository,
  IResetWorkbookRepository,
} from '../../domain/repositories/interfaces';
import {
  calculateCompletionPercent,
  hasActiveEntitlement,
  normalizeCourseBasePath,
  normalizeEmail,
} from '../../domain/rules/courseRules';
import {
  computeOpenSteps,
  normalizeCompletedSteps,
  RESET_COURSE_KEY,
  RESET_STEPS,
} from '../../domain/rules/resetWorksheetRules';
import { CourseMediaCache } from '../../infrastructure/cache/courseMediaCache';
import { IStorageAdapter, IVideoProviderAdapter, MediaStreamResult } from '../adapters/interfaces';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolveCourseByIdOrSlug(
  courseRepo: ICourseRepository,
  idOrSlug: string
): Promise<CourseEntity> {
  const trimmed = idOrSlug.trim();
  const isUuid = UUID_REGEX.test(trimmed);
  const course = isUuid
    ? (await courseRepo.findById(trimmed)) ??
      (await courseRepo.findBySlug(trimmed.toLowerCase()))
    : (await courseRepo.findBySlug(trimmed.toLowerCase())) ??
      (await courseRepo.findById(trimmed));
  if (!course || course.status !== 'PUBLISHED') {
    throw new NotFoundError('Course not found.');
  }
  return course;
}

async function authorizeVideoAccess(params: {
  courseRepo: ICourseRepository;
  enrollmentRepo: IEnrollmentRepository;
  resetWorkbookRepo?: IResetWorkbookRepository;
  courseIdOrSlug: string;
  videoId: string;
  email?: string | null;
  requireSessionErrorWhenUnauthenticated: boolean;
}): Promise<{
  course: CourseEntity;
  video: CourseVideoEntity;
  enrollment: EnrollmentEntity | null;
}> {
  const [course, video] = await Promise.all([
    resolveCourseByIdOrSlug(params.courseRepo, params.courseIdOrSlug),
    params.courseRepo.findVideoById(params.videoId),
  ]);
  if (!video || video.courseId !== course.id || !video.isPublished) {
    throw new NotFoundError('Video not found.');
  }

  let enrollment: EnrollmentEntity | null = null;
  if (!video.isPreview) {
    if (!params.email) {
      if (params.requireSessionErrorWhenUnauthenticated) {
        throw new SessionRequiredError();
      }
      throw new CourseNotEntitledError();
    }
    const email = normalizeEmail(params.email);
    const needsStepCheck =
      course.slug === RESET_COURSE_KEY &&
      Boolean(params.resetWorkbookRepo) &&
      (RESET_STEPS as readonly string[]).includes(video.videoKey);

    const [foundEnrollment, state] = await Promise.all([
      params.enrollmentRepo.findByCourseAndEmail(course.id, email),
      needsStepCheck
        ? params.resetWorkbookRepo!.findByEmail(RESET_COURSE_KEY, email)
        : Promise.resolve(null),
    ]);
    enrollment = foundEnrollment;

    if (!hasActiveEntitlement(enrollment) || !enrollment) {
      throw new CourseNotEntitledError();
    }
    if (needsStepCheck) {
      const completed = normalizeCompletedSteps((state?.formData as any)?._progress?.completedSteps);
      const openSteps = computeOpenSteps(completed);
      if (!openSteps.includes(video.videoKey as any)) {
        throw new StepLockedError(video.videoKey);
      }
    }
  }

  return { course, video, enrollment };
}

export class GetMyCoursesUseCase {
  constructor(
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly progressRepo: IProgressRepository,
    _storageAdapter: IStorageAdapter,
    _config: CoursesModuleConfig
  ) {}

  async execute(email: string, basePath?: string) {
    const base = normalizeCourseBasePath(basePath);
    const normalized = normalizeEmail(email);
    const rows = await this.enrollmentRepo.listActiveByEmail(normalized);
    const now = new Date();
    const activeRows = rows.filter((r) => hasActiveEntitlement(r.enrollment, now) && r.course.status !== 'DRAFT');

    return Promise.all(
      activeRows.map(async ({ enrollment, course }) => {
        const progress = await this.progressRepo.getCourseProgress(enrollment.id);
        return {
          courseId: course.id,
          slug: course.slug,
          title: course.title,
          subtitle: course.subtitle,
          thumbnailUrl: course.thumbnailStorageKey ? `${base}/${course.slug}/thumbnail` : null,
          enrolledAt: enrollment.enrolledAt,
          expiresAt: enrollment.expiresAt,
          progress: {
            lastVideoId: progress?.lastVideoId ?? null,
            completedVideosCount: progress?.completedVideosCount ?? 0,
            totalVideosCount: progress?.totalVideosCount ?? 0,
            completionPercent: progress?.completionPercent ?? 0,
            lastAccessedAt: progress?.lastAccessedAt ?? null,
            completedAt: progress?.completedAt ?? null,
          },
        };
      })
    );
  }
}

export class GetCourseContentUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly progressRepo: IProgressRepository,
    _storageAdapter: IStorageAdapter,
    _config: CoursesModuleConfig,
    private readonly resetWorkbookRepo?: IResetWorkbookRepository
  ) {}

  async execute(input: { courseId: string; email: string; basePath?: string }) {
    const base = normalizeCourseBasePath(input.basePath);
    const email = normalizeEmail(input.email);
    const course = await resolveCourseByIdOrSlug(this.courseRepo, input.courseId);

    const enrollment = await this.enrollmentRepo.findByCourseAndEmail(course.id, email);
    if (!hasActiveEntitlement(enrollment) || !enrollment) {
      throw new CourseNotEntitledError();
    }

    const [sections, videos, resources, courseProg, videoProgs, resetState] = await Promise.all([
      this.courseRepo.listSections(course.id, true),
      this.courseRepo.listVideos(course.id, true),
      this.courseRepo.listResources(course.id),
      this.progressRepo.getCourseProgress(enrollment.id),
      this.progressRepo.listVideoProgress(enrollment.id),
      course.slug === RESET_COURSE_KEY && this.resetWorkbookRepo
        ? this.resetWorkbookRepo.findByEmail(RESET_COURSE_KEY, email)
        : Promise.resolve(null),
    ]);

    const openStepSet =
      course.slug === RESET_COURSE_KEY && this.resetWorkbookRepo
        ? new Set<string>(
            computeOpenSteps(normalizeCompletedSteps((resetState?.formData as any)?._progress?.completedSteps))
          )
        : null;

    const progMap = new Map(videoProgs.map((vp) => [vp.videoId, vp]));

    const signedVideos = videos.map((v) => {
      const vp = progMap.get(v.id);
      const isLocked = Boolean(openStepSet && !openStepSet.has(v.videoKey));
      const thumbnailUrl =
        !isLocked && v.thumbnailStorageKey
          ? `${base}/${course.slug}/videos/${v.id}/thumbnail`
          : null;
      return {
        id: v.id,
        sectionId: v.sectionId,
        videoKey: v.videoKey,
        title: v.title,
        description: v.description,
        durationSeconds: v.durationSeconds,
        sortOrder: v.sortOrder,
        thumbnailUrl,
        progress: {
          status: vp?.status ?? 'NOT_STARTED',
          lastPositionSeconds: vp?.lastPositionSeconds ?? 0,
          completedAt: vp?.completedAt ?? null,
        },
      };
    });

    const signedResources = resources.map((r) => ({
      id: r.id,
      videoId: r.videoId,
      title: r.title,
      resourceType: r.resourceType,
      downloadUrl: r.storageKey
        ? `${base}/${course.slug}/resources/${r.id}/download`
        : r.externalUrl,
    }));

    return {
      course: {
        id: course.id,
        slug: course.slug,
        title: course.title,
        subtitle: course.subtitle,
        description: course.description,
      },
      progress: {
        lastVideoId: courseProg?.lastVideoId ?? null,
        completedVideosCount: courseProg?.completedVideosCount ?? 0,
        totalVideosCount: videos.length,
        completionPercent: calculateCompletionPercent(courseProg?.completedVideosCount ?? 0, videos.length),
        lastAccessedAt: courseProg?.lastAccessedAt ?? null,
        completedAt: courseProg?.completedAt ?? null,
      },
      sections: sections.map((s) => ({
        id: s.id,
        sectionKey: s.sectionKey,
        title: s.title,
        description: s.description,
        sortOrder: s.sortOrder,
        videos: signedVideos.filter((v) => v.sectionId === s.id),
      })),
      resources: signedResources,
    };
  }
}

export class GetVideoPlaybackUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly progressRepo: IProgressRepository,
    private readonly videoAdapter: IVideoProviderAdapter,
    private readonly config: CoursesModuleConfig,
    private readonly resetWorkbookRepo?: IResetWorkbookRepository
  ) {}

  async execute(input: { courseId: string; videoId: string; email?: string | null; basePath?: string }) {
    const base = normalizeCourseBasePath(input.basePath);
    const { course, video, enrollment } = await authorizeVideoAccess({
      courseRepo: this.courseRepo,
      enrollmentRepo: this.enrollmentRepo,
      resetWorkbookRepo: this.resetWorkbookRepo,
      courseIdOrSlug: input.courseId,
      videoId: input.videoId,
      email: input.email,
      requireSessionErrorWhenUnauthenticated: false,
    });

    let resumePositionSeconds = 0;
    if (enrollment) {
      const vp = await this.progressRepo.getVideoProgress(enrollment.id, video.id);
      resumePositionSeconds = vp?.lastPositionSeconds ?? 0;
    }

    const playback = await this.videoAdapter.getSignedPlaybackUrl({
      providerVideoRef: video.providerVideoRef,
      ttlSeconds: this.config.videoUrlTtlSeconds,
    });

    return {
      videoId: video.id,
      title: video.title,
      durationSeconds: video.durationSeconds,
      playbackUrl: `${base}/${course.slug}/videos/${video.id}/stream`,
      thumbnailUrl: video.thumbnailStorageKey
        ? `${base}/${course.slug}/videos/${video.id}/thumbnail`
        : null,
      expiresAt: playback.expiresAt,
      resumePositionSeconds,
    };
  }
}

export class GetCourseVideosUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly videoAdapter: IVideoProviderAdapter,
    _storageAdapter: IStorageAdapter,
    private readonly config: CoursesModuleConfig,
    private readonly resetWorkbookRepo?: IResetWorkbookRepository
  ) {}

  async execute(input: {
    slugOrId: string;
    email: string;
    expiresInSeconds?: number;
    basePath?: string;
  }) {
    const base = normalizeCourseBasePath(input.basePath);
    const email = normalizeEmail(input.email);
    const course = await resolveCourseByIdOrSlug(this.courseRepo, input.slugOrId);

    const enrollment = await this.enrollmentRepo.findByCourseAndEmail(course.id, email);
    if (!hasActiveEntitlement(enrollment) || !enrollment) {
      throw new CourseNotEntitledError();
    }

    const maxTtl = Math.min(this.config.videoUrlTtlSeconds, 21600);
    const requested = input.expiresInSeconds;
    const ttl =
      typeof requested === 'number' && Number.isFinite(requested) && requested > 0
        ? Math.min(Math.max(60, Math.floor(requested)), maxTtl)
        : maxTtl;

    const [sections, rawVideos, resetState] = await Promise.all([
      this.courseRepo.listSections(course.id, true),
      this.courseRepo.listVideos(course.id, true),
      course.slug === RESET_COURSE_KEY && this.resetWorkbookRepo
        ? this.resetWorkbookRepo.findByEmail(RESET_COURSE_KEY, email)
        : Promise.resolve(null),
    ]);

    const openSteps =
      course.slug === RESET_COURSE_KEY && this.resetWorkbookRepo
        ? computeOpenSteps(normalizeCompletedSteps((resetState?.formData as any)?._progress?.completedSteps))
        : null;
    const openStepSet = openSteps ? new Set<string>(openSteps) : null;

    const sectionOrderMap = new Map(sections.map((s) => [s.id, s.sortOrder]));
    const videos = [...rawVideos].sort((a, b) => {
      const secDiff =
        (sectionOrderMap.get(a.sectionId) ?? Number.MAX_SAFE_INTEGER) -
        (sectionOrderMap.get(b.sectionId) ?? Number.MAX_SAFE_INTEGER);
      if (secDiff !== 0) return secDiff;
      const orderDiff = a.sortOrder - b.sortOrder;
      if (orderDiff !== 0) return orderDiff;
      return a.createdAt.getTime() - b.createdAt.getTime();
    });

    const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();

    const items = await Promise.all(
      videos.map(async (v) => {
        if (openStepSet && !openStepSet.has(v.videoKey)) {
          return {
            step: v.videoKey,
            videoId: v.id,
            title: v.title,
            durationSeconds: v.durationSeconds,
            locked: true,
            videoUrl: null,
            thumbnailUrl: null,
            expiresAt: null,
          };
        }

        let videoAvailable = false;
        try {
          await this.videoAdapter.getSignedPlaybackUrl({
            providerVideoRef: v.providerVideoRef,
            ttlSeconds: ttl,
          });
          videoAvailable = true;
        } catch (err) {
          if (!(err instanceof NotFoundError)) {
            throw err;
          }
        }

        const videoUrl = videoAvailable ? `${base}/${course.slug}/videos/${v.id}/stream` : null;
        const thumbnailUrl = v.thumbnailStorageKey
          ? `${base}/${course.slug}/videos/${v.id}/thumbnail`
          : null;

        return {
          step: v.videoKey,
          videoId: v.id,
          title: v.title,
          durationSeconds: v.durationSeconds,
          locked: false,
          videoUrl,
          thumbnailUrl,
          expiresAt,
        };
      })
    );

    return {
      courseSlug: course.slug,
      expiresInSeconds: ttl,
      expiresAt,
      ...(openSteps ? { openSteps } : {}),
      totalVideos: items.length,
      videos: items,
    };
  }
}

async function resolveAuthorizedVideoMedia(params: {
  courseRepo: ICourseRepository;
  enrollmentRepo: IEnrollmentRepository;
  resetWorkbookRepo?: IResetWorkbookRepository;
  mediaCache?: CourseMediaCache;
  cacheTtlMs: number;
  courseIdOrSlug: string;
  videoId: string;
  email?: string | null;
}): Promise<{ providerVideoRef: string; thumbnailStorageKey: string | null }> {
  const cacheKey = params.email
    ? `${normalizeEmail(params.email)}:${params.courseIdOrSlug.trim().toLowerCase()}:${params.videoId}`
    : null;

  if (params.mediaCache && cacheKey) {
    const cached = params.mediaCache.getVideoAuth(cacheKey);
    if (cached) {
      return cached;
    }
  }

  const { video } = await authorizeVideoAccess({
    courseRepo: params.courseRepo,
    enrollmentRepo: params.enrollmentRepo,
    resetWorkbookRepo: params.resetWorkbookRepo,
    courseIdOrSlug: params.courseIdOrSlug,
    videoId: params.videoId,
    email: params.email,
    requireSessionErrorWhenUnauthenticated: true,
  });

  const resolved = {
    providerVideoRef: video.providerVideoRef,
    thumbnailStorageKey: video.thumbnailStorageKey,
  };

  if (params.mediaCache && cacheKey) {
    params.mediaCache.setVideoAuth(cacheKey, resolved, params.cacheTtlMs);
  }

  return resolved;
}

export class StreamCourseVideoUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly videoAdapter: IVideoProviderAdapter,
    private readonly resetWorkbookRepo?: IResetWorkbookRepository,
    private readonly mediaCache?: CourseMediaCache,
    private readonly cacheTtlMs = 60_000
  ) {}

  async execute(input: {
    courseIdOrSlug: string;
    videoId: string;
    email?: string | null;
    range?: string;
    method?: 'GET' | 'HEAD';
    signal?: AbortSignal;
  }): Promise<MediaStreamResult> {
    const resolved = await resolveAuthorizedVideoMedia({
      courseRepo: this.courseRepo,
      enrollmentRepo: this.enrollmentRepo,
      resetWorkbookRepo: this.resetWorkbookRepo,
      mediaCache: this.mediaCache,
      cacheTtlMs: this.cacheTtlMs,
      courseIdOrSlug: input.courseIdOrSlug,
      videoId: input.videoId,
      email: input.email,
    });

    return this.videoAdapter.openVideoStream({
      providerVideoRef: resolved.providerVideoRef,
      range: input.range,
      method: input.method,
      signal: input.signal,
    });
  }
}

export class StreamCourseVideoThumbnailUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly storageAdapter: IStorageAdapter,
    private readonly resetWorkbookRepo?: IResetWorkbookRepository,
    private readonly mediaCache?: CourseMediaCache,
    private readonly cacheTtlMs = 60_000
  ) {}

  async execute(input: {
    courseIdOrSlug: string;
    videoId: string;
    email?: string | null;
    range?: string;
    method?: 'GET' | 'HEAD';
    signal?: AbortSignal;
  }): Promise<MediaStreamResult> {
    const resolved = await resolveAuthorizedVideoMedia({
      courseRepo: this.courseRepo,
      enrollmentRepo: this.enrollmentRepo,
      resetWorkbookRepo: this.resetWorkbookRepo,
      mediaCache: this.mediaCache,
      cacheTtlMs: this.cacheTtlMs,
      courseIdOrSlug: input.courseIdOrSlug,
      videoId: input.videoId,
      email: input.email,
    });

    if (!resolved.thumbnailStorageKey) {
      throw new NotFoundError('Video thumbnail not found.');
    }

    return this.storageAdapter.openAssetStream({
      storageKey: resolved.thumbnailStorageKey,
      range: input.range,
      method: input.method,
      signal: input.signal,
    });
  }
}

export class StreamCourseImageUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly storageAdapter: IStorageAdapter
  ) {}

  async execute(input: {
    slugOrId: string;
    kind: 'thumbnail' | 'cover';
    range?: string;
    method?: 'GET' | 'HEAD';
    signal?: AbortSignal;
  }): Promise<MediaStreamResult> {
    const course =
      (await this.courseRepo.findBySlug(input.slugOrId.trim().toLowerCase())) ??
      (await this.courseRepo.findById(input.slugOrId));

    if (!course || course.status !== 'PUBLISHED' || course.visibility === 'PRIVATE') {
      throw new NotFoundError('Course not found.');
    }

    const storageKey =
      input.kind === 'cover'
        ? course.coverStorageKey || course.thumbnailStorageKey
        : course.thumbnailStorageKey || course.coverStorageKey;

    if (!storageKey) {
      throw new NotFoundError('Course image not found.');
    }

    return this.storageAdapter.openAssetStream({
      storageKey,
      range: input.range,
      method: input.method,
      signal: input.signal,
    });
  }
}

export class StreamCourseResourceUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly storageAdapter: IStorageAdapter
  ) {}

  async execute(input: {
    courseIdOrSlug: string;
    resourceId: string;
    email: string;
    range?: string;
    method?: 'GET' | 'HEAD';
    signal?: AbortSignal;
  }): Promise<MediaStreamResult> {
    const email = normalizeEmail(input.email);
    const course = await resolveCourseByIdOrSlug(this.courseRepo, input.courseIdOrSlug);
    const enrollment = await this.enrollmentRepo.findByCourseAndEmail(course.id, email);
    if (!hasActiveEntitlement(enrollment) || !enrollment) {
      throw new CourseNotEntitledError();
    }

    const resources = await this.courseRepo.listResources(course.id);
    const resource = resources.find((r) => r.id === input.resourceId);
    if (!resource || !resource.storageKey) {
      throw new NotFoundError('Course resource not found.');
    }

    return this.storageAdapter.openAssetStream({
      storageKey: resource.storageKey,
      range: input.range,
      method: input.method,
      signal: input.signal,
    });
  }
}

export class GetCourseProgressUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly progressRepo: IProgressRepository
  ) {}

  async execute(input: { courseId: string; email: string }) {
    const email = normalizeEmail(input.email);
    const enrollment = await this.enrollmentRepo.findByCourseAndEmail(input.courseId, email);
    if (!hasActiveEntitlement(enrollment) || !enrollment) {
      throw new CourseNotEntitledError();
    }

    const [videos, summary, items] = await Promise.all([
      this.courseRepo.listVideos(input.courseId, true),
      this.progressRepo.getCourseProgress(enrollment.id),
      this.progressRepo.listVideoProgress(enrollment.id),
    ]);

    return {
      courseId: input.courseId,
      lastVideoId: summary?.lastVideoId ?? null,
      completedVideosCount: summary?.completedVideosCount ?? 0,
      totalVideosCount: videos.length,
      completionPercent: calculateCompletionPercent(summary?.completedVideosCount ?? 0, videos.length),
      lastAccessedAt: summary?.lastAccessedAt ?? null,
      completedAt: summary?.completedAt ?? null,
      videos: items.map((v) => ({
        videoId: v.videoId,
        status: v.status,
        lastPositionSeconds: v.lastPositionSeconds,
        completedAt: v.completedAt,
      })),
    };
  }
}

export class UpdateVideoProgressUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly progressRepo: IProgressRepository
  ) {}

  async execute(input: { videoId: string; email: string; positionSeconds: number }) {
    const video = await this.courseRepo.findVideoById(input.videoId);
    if (!video || !video.isPublished) {
      throw new NotFoundError('Video not found.');
    }

    const email = normalizeEmail(input.email);
    const enrollment = await this.enrollmentRepo.findByCourseAndEmail(video.courseId, email);
    if (!hasActiveEntitlement(enrollment) || !enrollment) {
      throw new CourseNotEntitledError();
    }

    const publishedVideos = await this.courseRepo.listVideos(video.courseId, true);
    const clampedPos =
      video.durationSeconds > 0
        ? Math.min(Math.max(0, input.positionSeconds), video.durationSeconds)
        : Math.max(0, input.positionSeconds);

    return this.progressRepo.recordPlaybackPosition({
      enrollmentId: enrollment.id,
      courseId: video.courseId,
      email,
      videoId: video.id,
      positionSeconds: clampedPos,
      totalVideosCount: publishedVideos.length,
      now: new Date(),
    });
  }
}

export class CompleteVideoUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly progressRepo: IProgressRepository
  ) {}

  async execute(input: { videoId: string; email: string }) {
    const video = await this.courseRepo.findVideoById(input.videoId);
    if (!video || !video.isPublished) {
      throw new NotFoundError('Video not found.');
    }

    const email = normalizeEmail(input.email);
    const enrollment = await this.enrollmentRepo.findByCourseAndEmail(video.courseId, email);
    if (!hasActiveEntitlement(enrollment) || !enrollment) {
      throw new CourseNotEntitledError();
    }

    const publishedVideos = await this.courseRepo.listVideos(video.courseId, true);
    return this.progressRepo.completeVideoAndRecalculate({
      enrollmentId: enrollment.id,
      courseId: video.courseId,
      email,
      videoId: video.id,
      publishedVideoIds: publishedVideos.map((v) => v.id),
      now: new Date(),
    });
  }
}
