import { createCoursesModule } from './container';

let defaultInstance: ReturnType<typeof createCoursesModule> | null = null;

function getDefaultCoursesModule() {
  if (!defaultInstance) {
    defaultInstance = createCoursesModule();
  }
  return defaultInstance;
}

export const coursesRouter = getDefaultCoursesModule().coursesRouter;
export const coursesAdminRouter = getDefaultCoursesModule().coursesAdminRouter;
export const coursePaymentWebhookUseCase = getDefaultCoursesModule().webhookUseCase;

export { createCoursesModule, CoursesModuleDependencies } from './container';
export {
  buildCoursesOpenApiSpec,
  coursesSwaggerPaths,
  coursesSwaggerSchemas,
  coursesSwaggerSecuritySchemes,
  coursesSwaggerTags,
} from './presentation/docs/swagger.courses';
