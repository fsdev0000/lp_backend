import {
  CourseAccessType,
  CourseVisibility,
  ResourceType,
  StaffActor,
} from '../../domain/entities/types';
import { ConflictError, ForbiddenError, NotFoundError } from '../../domain/errors/CourseDomainError';
import { ICourseRepository } from '../../domain/repositories/interfaces';
import { assertPublishableCourse } from '../../domain/rules/courseRules';

function assertWorkspaceAccess(actor: StaffActor, workspaceId: string): void {
  if (actor.role === 'super_admin' || actor.role === 'admin') return;
  if (!actor.workspaces.includes(workspaceId)) {
    throw new ForbiddenError(`Access denied to workspace "${workspaceId}".`);
  }
}

export class ListAdminCoursesUseCase {
  constructor(private readonly courseRepo: ICourseRepository) {}

  async execute(actor: StaffActor, workspaceId?: string) {
    const rows = await this.courseRepo.listAllForAdmin(workspaceId);
    if (actor.role === 'super_admin' || actor.role === 'admin') return rows;
    return rows.filter((c) => actor.workspaces.includes(c.workspaceId));
  }
}

export class CreateCourseUseCase {
  constructor(private readonly courseRepo: ICourseRepository) {}

  async execute(
    actor: StaffActor,
    input: {
      workspaceId: string;
      slug: string;
      title: string;
      subtitle?: string | null;
      description: string;
      thumbnailStorageKey?: string | null;
      coverStorageKey?: string | null;
      priceMinor: number;
      currency: string;
      accessType: CourseAccessType;
      accessDurationDays?: number | null;
      stripeProductId?: string | null;
      stripePriceIdTest?: string | null;
      stripePriceIdLive?: string | null;
      visibility: CourseVisibility;
    }
  ) {
    assertWorkspaceAccess(actor, input.workspaceId);
    const existing = await this.courseRepo.findBySlug(input.slug.trim().toLowerCase());
    if (existing) {
      throw new ConflictError(`A course with slug "${input.slug}" already exists.`);
    }
    return this.courseRepo.createCourse({
      ...input,
      slug: input.slug.trim().toLowerCase(),
      currency: input.currency.trim().toLowerCase(),
    });
  }
}

export class UpdateCourseUseCase {
  constructor(private readonly courseRepo: ICourseRepository) {}

  async execute(
    actor: StaffActor,
    courseId: string,
    patch: Partial<{
      title: string;
      subtitle: string | null;
      description: string;
      thumbnailStorageKey: string | null;
      coverStorageKey: string | null;
      priceMinor: number;
      currency: string;
      accessType: CourseAccessType;
      accessDurationDays: number | null;
      stripeProductId: string | null;
      stripePriceIdTest: string | null;
      stripePriceIdLive: string | null;
      visibility: CourseVisibility;
    }>
  ) {
    const course = await this.courseRepo.findById(courseId);
    if (!course) throw new NotFoundError('Course not found.');
    assertWorkspaceAccess(actor, course.workspaceId);
    return this.courseRepo.updateCourse(course.id, patch);
  }
}

export class PublishCourseUseCase {
  constructor(private readonly courseRepo: ICourseRepository) {}

  async execute(actor: StaffActor, courseId: string) {
    const course = await this.courseRepo.findById(courseId);
    if (!course) throw new NotFoundError('Course not found.');
    assertWorkspaceAccess(actor, course.workspaceId);

    const [sections, videos] = await Promise.all([
      this.courseRepo.listSections(course.id, false),
      this.courseRepo.listVideos(course.id, false),
    ]);
    assertPublishableCourse(course, sections, videos);

    return this.courseRepo.updateCourse(course.id, {
      status: 'PUBLISHED',
      publishedAt: course.publishedAt || new Date(),
    });
  }
}

export class ArchiveCourseUseCase {
  constructor(private readonly courseRepo: ICourseRepository) {}

  async execute(actor: StaffActor, courseId: string) {
    const course = await this.courseRepo.findById(courseId);
    if (!course) throw new NotFoundError('Course not found.');
    assertWorkspaceAccess(actor, course.workspaceId);
    return this.courseRepo.updateCourse(course.id, { status: 'ARCHIVED' });
  }
}

export class CreateSectionUseCase {
  constructor(private readonly courseRepo: ICourseRepository) {}

  async execute(
    actor: StaffActor,
    courseId: string,
    input: { sectionKey: string; title: string; description?: string | null; sortOrder: number; isPublished?: boolean }
  ) {
    const course = await this.courseRepo.findById(courseId);
    if (!course) throw new NotFoundError('Course not found.');
    assertWorkspaceAccess(actor, course.workspaceId);
    return this.courseRepo.createSection({ ...input, courseId: course.id });
  }
}

export class UpdateSectionUseCase {
  constructor(private readonly courseRepo: ICourseRepository) {}

  async execute(
    actor: StaffActor,
    sectionId: string,
    patch: Partial<{ title: string; description: string | null; sortOrder: number; isPublished: boolean }>
  ) {
    const section = await this.courseRepo.findSectionById(sectionId);
    if (!section) throw new NotFoundError('Section not found.');
    const course = await this.courseRepo.findById(section.courseId);
    if (!course) throw new NotFoundError('Course not found.');
    assertWorkspaceAccess(actor, course.workspaceId);
    return this.courseRepo.updateSection(section.id, patch);
  }
}

export class CreateVideoUseCase {
  constructor(private readonly courseRepo: ICourseRepository) {}

  async execute(
    actor: StaffActor,
    sectionId: string,
    input: {
      videoKey: string;
      title: string;
      description?: string | null;
      videoProvider: string;
      providerVideoRef: string;
      thumbnailStorageKey?: string | null;
      durationSeconds: number;
      sortOrder: number;
      isPreview?: boolean;
      isPublished?: boolean;
    }
  ) {
    const section = await this.courseRepo.findSectionById(sectionId);
    if (!section) throw new NotFoundError('Section not found.');
    const course = await this.courseRepo.findById(section.courseId);
    if (!course) throw new NotFoundError('Course not found.');
    assertWorkspaceAccess(actor, course.workspaceId);

    return this.courseRepo.createVideo({
      ...input,
      sectionId: section.id,
      courseId: course.id,
    });
  }
}

export class UpdateVideoUseCase {
  constructor(private readonly courseRepo: ICourseRepository) {}

  async execute(
    actor: StaffActor,
    videoId: string,
    patch: Partial<{
      sectionId: string;
      title: string;
      description: string | null;
      videoProvider: string;
      providerVideoRef: string;
      thumbnailStorageKey: string | null;
      durationSeconds: number;
      sortOrder: number;
      isPreview: boolean;
      isPublished: boolean;
    }>
  ) {
    const video = await this.courseRepo.findVideoById(videoId);
    if (!video) throw new NotFoundError('Video not found.');
    const course = await this.courseRepo.findById(video.courseId);
    if (!course) throw new NotFoundError('Course not found.');
    assertWorkspaceAccess(actor, course.workspaceId);
    return this.courseRepo.updateVideo(video.id, patch);
  }
}

export class DeleteVideoUseCase {
  constructor(private readonly courseRepo: ICourseRepository) {}

  async execute(actor: StaffActor, videoId: string) {
    const video = await this.courseRepo.findVideoById(videoId);
    if (!video) throw new NotFoundError('Video not found.');
    const course = await this.courseRepo.findById(video.courseId);
    if (!course) throw new NotFoundError('Course not found.');
    assertWorkspaceAccess(actor, course.workspaceId);
    await this.courseRepo.deleteVideo(video.id);
  }
}

export class CreateResourceUseCase {
  constructor(private readonly courseRepo: ICourseRepository) {}

  async execute(
    actor: StaffActor,
    courseId: string,
    input: {
      videoId?: string | null;
      title: string;
      resourceType: ResourceType;
      storageKey?: string | null;
      externalUrl?: string | null;
      sortOrder: number;
    }
  ) {
    const course = await this.courseRepo.findById(courseId);
    if (!course) throw new NotFoundError('Course not found.');
    assertWorkspaceAccess(actor, course.workspaceId);
    return this.courseRepo.createResource({ ...input, courseId: course.id });
  }
}
