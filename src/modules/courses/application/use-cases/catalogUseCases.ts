import { CoursesModuleConfig } from '../../config/courses.config';
import { NotFoundError } from '../../domain/errors/CourseDomainError';
import { ICourseRepository } from '../../domain/repositories/interfaces';
import { normalizeCourseBasePath } from '../../domain/rules/courseRules';
import { IStorageAdapter } from '../adapters/interfaces';

export class ListPublicCoursesUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    _storageAdapter: IStorageAdapter,
    _config: CoursesModuleConfig
  ) {}

  async execute(input: { workspaceId?: string; page: number; limit: number; basePath?: string }) {
    const base = normalizeCourseBasePath(input.basePath);
    const { items, total } = await this.courseRepo.listPublic(input);
    const enriched = await Promise.all(
      items.map(async (c) => {
        const videos = await this.courseRepo.listVideos(c.id, true);
        const totalDurationSeconds = videos.reduce((acc, v) => acc + v.durationSeconds, 0);
        return {
          id: c.id,
          slug: c.slug,
          title: c.title,
          subtitle: c.subtitle,
          description: c.description,
          thumbnailUrl: c.thumbnailStorageKey ? `${base}/${c.slug}/thumbnail` : null,
          priceMinor: c.priceMinor,
          currency: c.currency,
          accessType: c.accessType,
          videoCount: videos.length,
          totalDurationSeconds,
          publishedAt: c.publishedAt,
        };
      })
    );

    return {
      items: enriched,
      meta: {
        page: input.page,
        limit: input.limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / input.limit)),
      },
    };
  }
}

export class GetPublicCourseBySlugUseCase {
  constructor(
    private readonly courseRepo: ICourseRepository,
    _storageAdapter: IStorageAdapter,
    _config: CoursesModuleConfig
  ) {}

  async execute(slug: string, basePath?: string) {
    const base = normalizeCourseBasePath(basePath);
    const course = await this.courseRepo.findBySlug(slug.trim().toLowerCase());
    if (!course || course.status !== 'PUBLISHED' || course.visibility === 'PRIVATE') {
      throw new NotFoundError('Course not found.');
    }

    const [sections, videos, resources] = await Promise.all([
      this.courseRepo.listSections(course.id, true),
      this.courseRepo.listVideos(course.id, true),
      this.courseRepo.listResources(course.id),
    ]);

    return {
      id: course.id,
      slug: course.slug,
      title: course.title,
      subtitle: course.subtitle,
      description: course.description,
      thumbnailUrl: course.thumbnailStorageKey ? `${base}/${course.slug}/thumbnail` : null,
      coverUrl: course.coverStorageKey ? `${base}/${course.slug}/cover` : null,
      priceMinor: course.priceMinor,
      currency: course.currency,
      accessType: course.accessType,
      accessDurationDays: course.accessDurationDays,
      sections: sections.map((s) => ({
        id: s.id,
        sectionKey: s.sectionKey,
        title: s.title,
        description: s.description,
        sortOrder: s.sortOrder,
        videos: videos
          .filter((v) => v.sectionId === s.id)
          .map((v) => ({
            id: v.id,
            videoKey: v.videoKey,
            title: v.title,
            description: v.description,
            durationSeconds: v.durationSeconds,
            sortOrder: v.sortOrder,
            isPreview: v.isPreview,
          })),
      })),
      resourceCount: resources.length,
    };
  }
}
