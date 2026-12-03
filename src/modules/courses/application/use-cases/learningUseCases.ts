import { CoursesModuleConfig } from '../../config/courses.config';
import {
  CourseNotEntitledError,
  NotFoundError,
  StepLockedError,
} from '../../domain/errors/CourseDomainError';
import {
  ICourseRepository,
  IEnrollmentRepository,
  IProgressRepository,
  IResetWorkbookRepository,
} from '../../domain/repositories/interfaces';
import { calculateCompletionPercent, hasActiveEntitlement, normalizeEmail } from '../../domain/rules/courseRules';
import {
  computeOpenSteps,
  normalizeCompletedSteps,
  RESET_COURSE_KEY,
  RESET_STEPS,
} from '../../domain/rules/resetWorksheetRules';
import { IStorageAdapter, IVideoProviderAdapter } from '../adapters/interfaces';

export class GetMyCoursesUseCase {
  constructor(
    private readonly enrollmentRepo: IEnrollmentRepository,
    private readonly progressRepo: IProgressRepository,
    private readonly storageAdapter: IStorageAdapter,
    private readonly config: CoursesModuleConfig
  ) {}

  async execute(email: string) {
    const normalized = normalizeEmail(email);
    const rows = await this.enrollmentRepo.listActiveByEmail(normalized);
    const now = new Date();
    const activeRows = rows.filter((r) => hasActiveEntitlement(r.enrollment, now) && r.course.status !== 'DRAFT');

    return Promise.all(
      activeRows.map(async ({ enrollment, course }) => {
        const [progress, thumbnailUrl] = await Promise.all([
          this.progressRepo.getCourseProgress(enrollment.id),
          course.thumbnailStorageKey
            ? this.storageAdapter.getSignedAssetUrl(course.thumbnailStorageKey, this.config.videoUrlTtlSeconds)
            : Promise.resolve(null),
        ]);
        return {
          courseId: course.id,
          slug: course.slug,
          title: course.title,
          subtitle: course.subtitle,
          thumbnailUrl,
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
    private readonly storageAdapter: IStorageAdapter,
    private readonly config: CoursesModuleConfig
  ) {}

  async execute(input: { courseId: string; email: string }) {
    const email = normalizeEmail(input.email);
    const course = await this.courseRepo.findById(input.courseId);
    if (!course || course.status !== 'PUBLISHED') {
      throw new NotFoundError('Course not found.');
    }

    const enrollment = await this.enrollmentRepo.findByCourseAndEmail(course.id, email);
    if (!hasActiveEntitlement(enrollment) || !enrollment) {
      throw new CourseNotEntitledError();
    }

    const [sections, videos, resources, courseProg, videoProgs] = await Promise.all([
      this.courseRepo.listSections(course.id, true),
      this.courseRepo.listVideos(course.id, true),
      this.courseRepo.listResources(course.id),
      this.progressRepo.getCourseProgress(enrollment.id),
      this.progressRepo.listVideoProgress(enrollment.id),
    ]);

    const progMap = new Map(videoProgs.map((vp) => [vp.videoId, vp]));

    const signedVideos = await Promise.all(
      videos.map(async (v) => {
        const vp = progMap.get(v.id);
        const thumbnailUrl = v.thumbnailStorageKey
          ? await this.storageAdapter.getSignedAssetUrl(v.thumbnailStorageKey, this.config.videoUrlTtlSeconds)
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
      })
    );

    const signedResources = await Promise.all(
      resources.map(async (r) => ({
        id: r.id,
        videoId: r.videoId,
        title: r.title,
        resourceType: r.resourceType,
        downloadUrl: r.storageKey
          ? await this.storageAdapter.getSignedAssetUrl(r.storageKey, this.config.videoUrlTtlSeconds)
          : r.externalUrl,
      }))
    );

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

  async execute(input: { courseId: string; videoId: string; email?: string | null }) {
    const course = await this.courseRepo.findById(input.courseId);
    if (!course || course.status !== 'PUBLISHED') {
      throw new NotFoundError('Course not found.');
    }

    const video = await this.courseRepo.findVideoById(input.videoId);
    if (!video || video.courseId !== course.id || !video.isPublished) {
      throw new NotFoundError('Video not found.');
    }

    let resumePositionSeconds = 0;

    if (!video.isPreview) {
      if (!input.email) throw new CourseNotEntitledError();
      const email = normalizeEmail(input.email);
      const enrollment = await this.enrollmentRepo.findByCourseAndEmail(course.id, email);
      if (!hasActiveEntitlement(enrollment) || !enrollment) {
        throw new CourseNotEntitledError();
      }
      if (
        course.slug === RESET_COURSE_KEY &&
        this.resetWorkbookRepo &&
        (RESET_STEPS as readonly string[]).includes(video.videoKey)
      ) {
        const state = await this.resetWorkbookRepo.findByEmail(RESET_COURSE_KEY, email);
        const completed = normalizeCompletedSteps((state?.formData as any)?._progress?.completedSteps);
        const openSteps = computeOpenSteps(completed);
        if (!openSteps.includes(video.videoKey as any)) {
          throw new StepLockedError(video.videoKey);
        }
      }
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
      playbackUrl: playback.url,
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
    private readonly storageAdapter: IStorageAdapter,
    private readonly config: CoursesModuleConfig,
    private readonly resetWorkbookRepo?: IResetWorkbookRepository
  ) {}

  async execute(input: { slugOrId: string; email: string; expiresInSeconds?: number }) {
    const email = normalizeEmail(input.email);
    const course =
      (await this.courseRepo.findBySlug(input.slugOrId)) ??
      (await this.courseRepo.findById(input.slugOrId));

    if (!course || course.status !== 'PUBLISHED') {
      throw new NotFoundError('Course not found.');
    }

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

        let videoUrl: string | null = null;
        try {
          const playback = await this.videoAdapter.getSignedPlaybackUrl({
            providerVideoRef: v.providerVideoRef,
            ttlSeconds: ttl,
          });
          videoUrl = playback.url;
        } catch (err) {
          if (!(err instanceof NotFoundError)) {
            throw err;
          }
        }

        const thumbnailUrl = v.thumbnailStorageKey
          ? await this.storageAdapter.getSignedAssetUrl(v.thumbnailStorageKey, ttl)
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
