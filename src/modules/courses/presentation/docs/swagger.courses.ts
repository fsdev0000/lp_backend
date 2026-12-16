/**
 * OpenAPI 3.0 Swagger specification for the Founder-Led Courses Module.
 * Merged into the main backend Swagger UI at `/api-docs` and served standalone at `/api/v1/courses/openapi.json`.
 */

const TAG_AUTH = 'Courses - Auth & 7-Day Sessions';
const TAG_CATALOG = 'Courses - Public Catalog & Checkout';
const TAG_LEARNING = 'Courses - Authenticated Learning & Progress';
const TAG_ADMIN = 'Courses - Founder Admin Management';

export const coursesSwaggerTags = [
  {
    name: TAG_AUTH,
    description:
      'Passwordless 6-digit email OTP authentication (5-minute TTL, single-use, max 5 attempts) issuing a fixed 7-day HttpOnly session.',
  },
  {
    name: TAG_CATALOG,
    description:
      'Public published founder-led masterclasses (Mr. Lionel Eersteling), course details, and Stripe Checkout enrollment.',
  },
  {
    name: TAG_LEARNING,
    description:
      'Customer portal endpoints requiring a valid 7-day session and active course entitlement: entitled courses, signed video playback URLs, and playback resume.',
  },
  {
    name: TAG_ADMIN,
    description:
      'Founder & operations authoring endpoints protected by CRM V2 roles (super_admin, admin, manager): create/edit/publish courses, sections, videos, resources, and grant/revoke access.',
  },
];

export const coursesSwaggerSecuritySchemes = {
  courseSessionCookie: {
    type: 'apiKey',
    in: 'cookie',
    name: 'lp_course_session',
    description: 'Fixed 7-day HttpOnly course customer session cookie issued by POST /courses/auth/verify-otp.',
  },
  courseBearerAuth: {
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'Opaque 256-bit Token',
    description: 'Alternative Bearer header for the 7-day course customer session token.',
  },
};

const uuidParam = (name: string, description: string) => ({
  name,
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
  description,
});

const jsonBody = (schema: any) => ({
  required: true,
  content: { 'application/json': { schema } },
});

const errResp = (description: string, codeExample = 'VALIDATION_ERROR') => ({
  description,
  content: {
    'application/json': {
      schema: { $ref: '#/components/schemas/CourseErrorResponse' },
      example: {
        success: false,
        error: codeExample,
        message: description,
      },
    },
  },
});

const customerSecurity = [{ courseSessionCookie: [] }, { courseBearerAuth: [] }];
const staffSecurity = [{ bearerAuth: [] }, { apiKeyAuth: [] }];

export const coursesSwaggerSchemas = {
  CourseErrorResponse: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: false },
      error: { type: 'string', example: 'COURSE_NOT_ENTITLED' },
      message: { type: 'string', example: 'Active course enrollment is required to access this content.' },
      details: { type: 'object', nullable: true },
    },
  },
  CoursePublicSummary: {
    type: 'object',
    properties: {
      id: { type: 'string', format: 'uuid' },
      slug: { type: 'string', example: 'reset-by-discipline' },
      title: { type: 'string', example: 'Reset by Discipline Masterclass' },
      subtitle: { type: 'string', nullable: true, example: 'Founder-led recorded masterclass by Lionel Eersteling' },
      description: { type: 'string' },
      thumbnailUrl: { type: 'string', nullable: true },
      priceMinor: { type: 'integer', example: 25000, description: 'Price in minor currency units (25000 = $250.00)' },
      currency: { type: 'string', example: 'usd' },
      accessType: { type: 'string', enum: ['PAID', 'FREE'], example: 'PAID' },
      videoCount: { type: 'integer', example: 6 },
      totalDurationSeconds: { type: 'integer', example: 1026 },
    },
  },
  CreateCourseInput: {
    type: 'object',
    required: ['slug', 'title', 'description', 'priceMinor'],
    properties: {
      workspaceId: { type: 'string', enum: ['leaders_performance', 'lionel_eersteling'], default: 'leaders_performance' },
      slug: { type: 'string', example: 'reset-by-discipline' },
      title: { type: 'string', example: 'Reset by Discipline Masterclass' },
      subtitle: { type: 'string', nullable: true, example: 'Reclaim Discipline & Execution Rhythm' },
      description: { type: 'string', example: 'Six recorded sessions led by Mr. Lionel Eersteling.' },
      thumbnailStorageKey: { type: 'string', nullable: true, example: 'reset-by-discipline/thumb.webp' },
      coverStorageKey: { type: 'string', nullable: true, example: 'reset-by-discipline/cover.webp' },
      priceMinor: { type: 'integer', example: 25000 },
      currency: { type: 'string', default: 'usd', example: 'usd' },
      accessType: { type: 'string', enum: ['PAID', 'FREE'], default: 'PAID' },
      accessDurationDays: { type: 'integer', nullable: true, example: null },
      stripeProductId: { type: 'string', nullable: true },
      stripePriceIdTest: { type: 'string', nullable: true },
      stripePriceIdLive: { type: 'string', nullable: true },
      visibility: { type: 'string', enum: ['PUBLIC', 'UNLISTED', 'PRIVATE'], default: 'PUBLIC' },
    },
  },
  CreateSectionInput: {
    type: 'object',
    required: ['sectionKey', 'title'],
    properties: {
      sectionKey: { type: 'string', example: 'module-1' },
      title: { type: 'string', example: 'Module 1: Foundation of Personal Discipline' },
      description: { type: 'string', nullable: true },
      sortOrder: { type: 'integer', example: 1 },
      isPublished: { type: 'boolean', default: true },
    },
  },
  CreateVideoInput: {
    type: 'object',
    required: ['videoKey', 'title', 'providerVideoRef'],
    properties: {
      videoKey: { type: 'string', example: 'stage-1' },
      title: { type: 'string', example: 'Stage 1: Identify the Pattern' },
      description: { type: 'string', nullable: true },
      videoProvider: { type: 'string', default: 'supabase', example: 'supabase' },
      providerVideoRef: { type: 'string', example: 'reset-by-discipline/stage-1.mp4' },
      thumbnailStorageKey: { type: 'string', nullable: true, example: 'reset-by-discipline/stage-1.webp' },
      durationSeconds: { type: 'integer', example: 228 },
      sortOrder: { type: 'integer', example: 2 },
      isPreview: { type: 'boolean', default: false },
      isPublished: { type: 'boolean', default: true },
    },
  },
};

export const coursesSwaggerPaths: Record<string, any> = {
  '/courses/auth/request-otp': {
    post: {
      tags: [TAG_AUTH],
      summary: 'Request 6-digit email OTP verification code',
      description:
        'Verifies that the email has at least one active course purchase (Reset by Discipline or The Founder’s Next Move), then generates a cryptographically random 6-digit OTP (5-minute TTL, single-use, hashed at rest) and delivers it via email. Returns 403 COURSE_NOT_ENTITLED without sending an email if no active course purchase exists.',
      security: [],
      requestBody: jsonBody({
        type: 'object',
        required: ['email'],
        properties: { email: { type: 'string', format: 'email', example: 'founder@company.com' } },
      }),
      responses: {
        200: {
          description: '6-digit verification code sent',
          content: {
            'application/json': {
              example: {
                success: true,
                message: 'A 6-digit verification code has been sent to your email.',
                expiresInSeconds: 300,
                resendCooldownSeconds: 60,
              },
            },
          },
        },
        400: errResp('Invalid email address', 'VALIDATION_ERROR'),
        403: errResp('No active course purchase found for this email.', 'COURSE_NOT_ENTITLED'),
        429: errResp('Resend cooldown active or rate limit exceeded', 'OTP_COOLDOWN'),
        503: errResp('The service is temporarily busy. Please try again in a moment.', 'SERVICE_UNAVAILABLE'),
      },
    },
  },

  '/courses/auth/verify-otp': {
    post: {
      tags: [TAG_AUTH],
      summary: 'Verify 6-digit email OTP & create fixed 7-day session',
      description:
        'Validates the 6-digit OTP (max 5 attempts, single-use, timing-safe comparison), verifies active course entitlement, creates a fixed 7-day session in course_sessions, and sets HttpOnly cookie lp_course_session.',
      security: [],
      requestBody: jsonBody({
        type: 'object',
        required: ['email', 'code'],
        properties: {
          email: { type: 'string', format: 'email', example: 'founder@company.com' },
          code: { type: 'string', pattern: '^\\d{6}$', example: '482910' },
        },
      }),
      responses: {
        200: {
          description: 'OTP verified; 7-day session created (cookie + token returned)',
          content: {
            'application/json': {
              example: {
                success: true,
                authenticated: true,
                email: 'founder@company.com',
                expiresAt: '2026-12-09T12:00:00.000Z',
                sessionToken: 'opaque-base64url-token',
              },
            },
          },
        },
        401: errResp('The verification code is invalid or has expired.', 'OTP_INVALID_OR_EXPIRED'),
        403: errResp('No active course purchase found for this email.', 'COURSE_NOT_ENTITLED'),
        429: errResp('Too many verification attempts.', 'TOO_MANY_REQUESTS'),
        503: errResp('The service is temporarily busy. Please try again in a moment.', 'SERVICE_UNAVAILABLE'),
      },
    },
  },

  '/courses/auth/session': {
    get: {
      tags: [TAG_AUTH],
      summary: 'Inspect current 7-day course session status',
      description: 'Validates active cookie/Bearer session without silently extending its fixed 7-day expiry.',
      security: customerSecurity,
      responses: {
        200: {
          description: 'Current session status',
          content: {
            'application/json': {
              example: {
                success: true,
                authenticated: true,
                email: 'founder@company.com',
                expiresAt: '2026-12-09T12:00:00.000Z',
              },
            },
          },
        },
      },
    },
  },

  '/courses/auth/logout': {
    post: {
      tags: [TAG_AUTH],
      summary: 'Logout and revoke active 7-day session',
      security: customerSecurity,
      responses: {
        200: {
          description: 'Session revoked and cookie cleared',
          content: { 'application/json': { example: { success: true, authenticated: false } } },
        },
      },
    },
  },

  '/courses': {
    get: {
      tags: [TAG_CATALOG],
      summary: 'List published public courses',
      security: [],
      parameters: [
        { name: 'page', in: 'query', schema: { type: 'integer', default: 1 } },
        { name: 'limit', in: 'query', schema: { type: 'integer', default: 20 } },
        { name: 'workspace', in: 'query', schema: { type: 'string', enum: ['leaders_performance', 'lionel_eersteling'] } },
      ],
      responses: {
        200: {
          description: 'Paginated published courses list',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  success: { type: 'boolean', example: true },
                  data: { type: 'array', items: { $ref: '#/components/schemas/CoursePublicSummary' } },
                  meta: { type: 'object' },
                },
              },
            },
          },
        },
      },
    },
  },

  '/courses/welcome-video': {
    get: {
      tags: [TAG_CATALOG],
      summary: 'Get signed URL for the public /courses landing page welcome video',
      description:
        'Public endpoint (no course session or login required). Returns a signed Supabase Storage URL for the courses landing page welcome video and optional posterUrl (null if none).',
      security: [],
      responses: {
        200: {
          description: 'Signed welcome video URL',
          content: {
            'application/json': {
              example: {
                videoUrl:
                  'https://tpyudbsbzrhhngulxyxp.supabase.co/storage/v1/object/sign/masterclass/courses-landinding-page/LIONEL%20EERSTELING%20WEBSITE.mp4?token=...',
                posterUrl: null,
              },
            },
          },
        },
        404: errResp('Welcome video file does not exist in storage.', 'VIDEO_NOT_FOUND'),
        502: errResp('Storage service error.', 'STORAGE_ERROR'),
      },
    },
  },

  '/courses/{slug}/thumbnail': {
    get: {
      tags: [TAG_CATALOG],
      summary: 'Stream public course thumbnail image through backend proxy',
      description:
        'Streams the course thumbnail from private Supabase Storage through the backend without exposing any Supabase URL.',
      security: [],
      parameters: [
        { name: 'slug', in: 'path', required: true, schema: { type: 'string', example: 'reset-by-discipline' } },
      ],
      responses: {
        200: { description: 'Course thumbnail binary stream (e.g. image/jpeg)' },
        404: errResp('Course or thumbnail not found.', 'NOT_FOUND'),
      },
    },
  },

  '/courses/{slug}/cover': {
    get: {
      tags: [TAG_CATALOG],
      summary: 'Stream public course cover image through backend proxy',
      description:
        'Streams the course cover image from private Supabase Storage through the backend without exposing any Supabase URL.',
      security: [],
      parameters: [
        { name: 'slug', in: 'path', required: true, schema: { type: 'string', example: 'reset-by-discipline' } },
      ],
      responses: {
        200: { description: 'Course cover image binary stream (e.g. image/jpeg)' },
        404: errResp('Course or cover image not found.', 'NOT_FOUND'),
      },
    },
  },

  '/courses/{slug}': {
    get: {
      tags: [TAG_CATALOG],
      summary: 'Get public course details, sections & video durations by slug',
      security: [],
      parameters: [
        { name: 'slug', in: 'path', required: true, schema: { type: 'string', example: 'reset-by-discipline' } },
      ],
      responses: {
        200: { description: 'Public course details and outline' },
        404: errResp('Course not found.', 'NOT_FOUND'),
      },
    },
  },

  '/courses/{slug}/videos': {
    get: {
      tags: [TAG_LEARNING],
      summary: 'Get course step videos and private backend proxy URLs for open steps only (Entitled only)',
      description:
        'Returns published video steps (e.g. orientation, stage-1..stage-4, closing). For step-gated courses (reset-by-discipline), locked steps return locked: true with videoUrl: null and thumbnailUrl: null; open steps return private backend proxy paths (/api/v1/courses/{slug}/videos/{videoId}/stream and /thumbnail) — never direct Supabase URLs. Sets Cache-Control: private, no-store.',
      security: customerSecurity,
      parameters: [
        { name: 'slug', in: 'path', required: true, schema: { type: 'string', example: 'reset-by-discipline' } },
        {
          name: 'expiresIn',
          in: 'query',
          required: false,
          schema: { type: 'integer', minimum: 60, maximum: 21600, example: 21600 },
          description: 'Optional session metadata window in seconds (clamped between 60 and 21600).',
        },
      ],
      responses: {
        200: {
          description: 'Ordered step videos and thumbnails with private backend proxy paths',
          content: {
            'application/json': {
              example: {
                success: true,
                courseSlug: 'reset-by-discipline',
                expiresInSeconds: 21600,
                expiresAt: '2026-12-02T22:00:00.000Z',
                totalVideos: 6,
                videos: [
                  {
                    step: 'orientation',
                    videoId: '...',
                    title: 'Orientation',
                    durationSeconds: 143,
                    locked: false,
                    videoUrl: '/api/v1/courses/reset-by-discipline/videos/{videoId}/stream',
                    thumbnailUrl: '/api/v1/courses/reset-by-discipline/videos/{videoId}/thumbnail',
                    expiresAt: '2026-12-02T22:00:00.000Z',
                  },
                ],
              },
            },
          },
        },
        401: errResp('Authentication required.', 'SESSION_REQUIRED'),
        403: errResp('Active course enrollment is required.', 'COURSE_NOT_ENTITLED'),
        404: errResp('Course not found.', 'NOT_FOUND'),
      },
    },
  },

  '/courses/{slug}/videos/{videoId}/stream': {
    get: {
      tags: [TAG_LEARNING],
      summary: 'Stream private course video with HTTP Range support through backend proxy',
      description:
        'Streams MP4 video bytes privately from Supabase Storage via the backend with Accept-Ranges: bytes and 206 Partial Content seeking support. Enforces customer session, active enrollment, and step lock without exposing any Supabase URL.',
      security: customerSecurity,
      parameters: [
        { name: 'slug', in: 'path', required: true, schema: { type: 'string', example: 'reset-by-discipline' } },
        uuidParam('videoId', 'Video UUID'),
      ],
      responses: {
        200: { description: 'Full video stream (video/mp4)' },
        206: { description: 'Partial video stream for HTTP Range seeking (video/mp4)' },
        401: errResp('Authentication required.', 'SESSION_REQUIRED'),
        403: errResp('Active course enrollment is required or step is locked.', 'COURSE_NOT_ENTITLED'),
        404: errResp('Video not found.', 'NOT_FOUND'),
        416: { description: 'Range Not Satisfiable' },
      },
    },
  },

  '/courses/{slug}/videos/{videoId}/thumbnail': {
    get: {
      tags: [TAG_LEARNING],
      summary: 'Stream private step thumbnail image through backend proxy',
      description:
        'Streams the step thumbnail image from private Supabase Storage through the backend. Enforces customer session, active enrollment, and step lock without exposing any Supabase URL.',
      security: customerSecurity,
      parameters: [
        { name: 'slug', in: 'path', required: true, schema: { type: 'string', example: 'reset-by-discipline' } },
        uuidParam('videoId', 'Video UUID'),
      ],
      responses: {
        200: { description: 'Thumbnail image stream (e.g. image/jpeg)' },
        401: errResp('Authentication required.', 'SESSION_REQUIRED'),
        403: errResp('Active course enrollment is required or step is locked.', 'COURSE_NOT_ENTITLED'),
        404: errResp('Thumbnail not found.', 'NOT_FOUND'),
      },
    },
  },

  '/courses/{slug}/resources/{resourceId}/download': {
    get: {
      tags: [TAG_LEARNING],
      summary: 'Download or view private course resource through backend proxy',
      security: customerSecurity,
      parameters: [
        { name: 'slug', in: 'path', required: true, schema: { type: 'string', example: 'reset-by-discipline' } },
        uuidParam('resourceId', 'Resource UUID'),
      ],
      responses: {
        200: { description: 'Private resource stream' },
        401: errResp('Authentication required.', 'SESSION_REQUIRED'),
        403: errResp('Active course enrollment is required.', 'COURSE_NOT_ENTITLED'),
        404: errResp('Resource not found.', 'NOT_FOUND'),
      },
    },
  },

  '/courses/{id}/checkout': {
    post: {
      tags: [TAG_CATALOG],
      summary: 'Create guest-first Stripe Checkout session (or enroll directly for free courses)',
      description:
        'Starts Stripe Hosted Checkout directly from the sales page without requiring pre-payment email, company, or job title. Stripe collects the buyer email, name/billing, and payment once. Supports optional locale (en/nl), source, and UTM attribution.',
      security: [],
      parameters: [uuidParam('id', 'Course UUID or slug (e.g. reset-by-discipline)')],
      requestBody: {
        required: false,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                email: { type: 'string', format: 'email', example: 'founder@company.com', description: 'Optional for paid guest-first checkout; required for free courses.' },
                fullName: { type: 'string', example: 'Alex Founder' },
                company: { type: 'string', example: 'Acme BV' },
                locale: { type: 'string', enum: ['en', 'nl'], default: 'en' },
                privacyConsent: { type: 'boolean', default: true },
                how_did_you_hear: { type: 'string', example: 'linkedin' },
                how_did_you_hear_other: { type: 'string', example: 'Podcast interview' },
                attribution: { type: 'object', additionalProperties: true },
                source: { type: 'string', example: 'website' },
                returnUrl: { type: 'string', example: '/courses/reset-by-discipline' },
              },
            },
          },
        },
      },
      responses: {
        200: {
          description: 'Checkout session created or already enrolled',
          content: {
            'application/json': {
              example: {
                success: true,
                alreadyEnrolled: false,
                accessGranted: false,
                checkoutUrl: 'https://checkout.stripe.com/c/pay/...',
              },
            },
          },
        },
        404: errResp('Course not found or not published.', 'NOT_FOUND'),
        503: errResp('The service is temporarily busy. Please try again in a moment.', 'SERVICE_UNAVAILABLE'),
      },
    },
  },

  '/courses/{id}/checkout/confirm': {
    get: {
      tags: [TAG_CATALOG],
      summary: 'Confirm Stripe Checkout session, activate access idempotently & auto-refund duplicate purchases',
      description:
        'Verifies the Stripe Checkout session (session_id=cs_...) against the course and environment, runs idempotent enrollment activation if the webhook has not arrived yet, issues a 7-day HttpOnly lp_course_session cookie once per session within 24h (unless already signed in as that buyer), and automatically refunds duplicate purchases when an earlier PAID payment already exists for that course and email.',
      security: [],
      parameters: [
        uuidParam('id', 'Course UUID or slug (e.g. reset-by-discipline)'),
        {
          name: 'session_id',
          in: 'query',
          required: true,
          schema: { type: 'string', example: 'cs_test_a1b2c3d4' },
          description: 'Stripe Checkout Session ID (cs_...)',
        },
      ],
      responses: {
        200: {
          description: 'Verified transaction confirmation payload (real Stripe data only)',
          content: {
            'application/json': {
              example: {
                confirmed: true,
                alreadyOwned: false,
                refunded: false,
                headline: 'Payment confirmed — your Reset by Discipline course is ready.',
                productName: 'Reset by Discipline Masterclass',
                courseSlug: 'reset-by-discipline',
                customerName: 'Alex Founder',
                customerEmail: 'founder@company.com',
                amountMinor: 25000,
                currency: 'USD',
                paymentStatus: 'paid',
                transactionReference: 'ch_3Q...',
                purchaseDate: '2026-12-16T10:00:00.000Z',
                receiptUrl: 'https://pay.stripe.com/receipts/payment/...',
                courseUrl: '/courses/reset-by-discipline/learn',
                sessionCreated: true,
              },
            },
          },
        },
        400: errResp('Invalid session_id format or session belongs to a different course/environment.', 'VALIDATION_ERROR'),
        404: errResp('Checkout session or course not found.', 'NOT_FOUND'),
        429: errResp('Too many confirmation requests. Please try again shortly.', 'RATE_LIMITED'),
        503: errResp('The service is temporarily busy. Please try again in a moment.', 'SERVICE_UNAVAILABLE'),
      },
    },
  },

  '/courses/my-courses': {
    get: {
      tags: [TAG_LEARNING],
      summary: 'List all courses the authenticated customer is entitled to watch',
      security: customerSecurity,
      responses: {
        200: { description: 'Entitled courses with completion percentages and last accessed video' },
        401: errResp('Authentication required or 7-day session expired.', 'SESSION_REQUIRED'),
      },
    },
  },

  '/courses/my-learning': {
    get: {
      tags: [TAG_LEARNING],
      summary: 'Get authenticated participant My Learning dashboard (profile, Founder’s Next Move progress & transaction history)',
      description:
        'Returns the signed-in buyer’s participant profile (email + fullName from Stripe/enrollment), The Founder’s Next Move course progress (when purchased under the same email), all PAID and REFUNDED course payments with Stripe receipt links, and per-currency totalPaid (excluding refunds).',
      security: customerSecurity,
      responses: {
        200: {
          description: 'Participant My Learning snapshot',
          content: {
            'application/json': {
              example: {
                success: true,
                data: {
                  participant: { email: 'john@example.com', fullName: 'John Doe' },
                  courses: [
                    {
                      slug: 'founders-next-move',
                      lessonsCompleted: 2,
                      lessonsTotal: 4,
                      percent: 50,
                      nextLesson: { key: 'stage-3', title: 'Prepare for Performance' },
                      continueUrl: '/masterclass',
                    },
                  ],
                  payments: [
                    {
                      id: 'pay_123',
                      courseSlug: 'reset-by-discipline',
                      status: 'PAID',
                      amountMinor: 25000,
                      currency: 'usd',
                      paidAt: '2026-12-01T10:15:00.000Z',
                      receiptUrl: 'https://pay.stripe.com/receipts/...',
                      invoiceUrl: null,
                    },
                  ],
                  totalPaid: [{ currency: 'usd', amountMinor: 25000 }],
                },
              },
            },
          },
        },
        401: errResp('Authentication required or 7-day session expired.', 'SESSION_REQUIRED'),
        503: errResp('The service is temporarily busy. Please try again in a moment.', 'SERVICE_UNAVAILABLE'),
      },
    },
  },

  '/courses/{id}/content': {
    get: {
      tags: [TAG_LEARNING],
      summary: 'Get full course structure, progress & downloadable resources (Entitled only)',
      security: customerSecurity,
      parameters: [uuidParam('id', 'Course UUID')],
      responses: {
        200: { description: 'Sections, videos, signed thumbnails, saved positions, and resources' },
        401: errResp('Authentication required.', 'SESSION_REQUIRED'),
        403: errResp('Active course enrollment is required.', 'COURSE_NOT_ENTITLED'),
      },
    },
  },

  '/courses/{id}/videos/{videoId}/playback': {
    get: {
      tags: [TAG_LEARNING],
      summary: 'Get private backend playback proxy URL, thumbnail URL & resume position for a video',
      security: customerSecurity,
      parameters: [uuidParam('id', 'Course UUID or slug'), uuidParam('videoId', 'Video UUID')],
      responses: {
        200: {
          description: 'Private backend playback proxy URL and resume timestamp (never direct Supabase URLs)',
          content: {
            'application/json': {
              example: {
                success: true,
                data: {
                  videoId: '...',
                  title: 'Stage 1: Identify the Pattern',
                  durationSeconds: 228,
                  playbackUrl: '/api/v1/courses/reset-by-discipline/videos/{videoId}/stream',
                  thumbnailUrl: '/api/v1/courses/reset-by-discipline/videos/{videoId}/thumbnail',
                  expiresAt: '2026-12-02T22:00:00.000Z',
                  resumePositionSeconds: 84,
                },
              },
            },
          },
        },
        401: errResp('Authentication required.', 'SESSION_REQUIRED'),
        403: errResp('Active course enrollment is required.', 'COURSE_NOT_ENTITLED'),
        404: errResp('Video not found.', 'NOT_FOUND'),
      },
    },
  },

  '/courses/{id}/progress': {
    get: {
      tags: [TAG_LEARNING],
      summary: 'Get overall course completion percentage and per-video watch positions',
      security: customerSecurity,
      parameters: [uuidParam('id', 'Course UUID')],
      responses: {
        200: { description: 'Course and per-video progress snapshot' },
        401: errResp('Authentication required.', 'SESSION_REQUIRED'),
        403: errResp('Active course enrollment is required.', 'COURSE_NOT_ENTITLED'),
      },
    },
  },

  '/courses/videos/{videoId}/progress': {
    post: {
      tags: [TAG_LEARNING],
      summary: 'Save video playback position (resume heartbeat)',
      security: customerSecurity,
      parameters: [uuidParam('videoId', 'Video UUID')],
      requestBody: jsonBody({
        type: 'object',
        required: ['positionSeconds'],
        properties: { positionSeconds: { type: 'integer', minimum: 0, example: 142 } },
      }),
      responses: {
        200: { description: 'Playback position updated' },
        401: errResp('Authentication required.', 'SESSION_REQUIRED'),
        403: errResp('Active course enrollment is required.', 'COURSE_NOT_ENTITLED'),
      },
    },
  },

  '/courses/videos/{videoId}/complete': {
    post: {
      tags: [TAG_LEARNING],
      summary: 'Mark recorded video completed and recalculate course percentage',
      security: customerSecurity,
      parameters: [uuidParam('videoId', 'Video UUID')],
      responses: {
        200: { description: 'Video marked COMPLETED and course percentage updated' },
        401: errResp('Authentication required.', 'SESSION_REQUIRED'),
        403: errResp('Active course enrollment is required.', 'COURSE_NOT_ENTITLED'),
      },
    },
  },

  '/courses/reset-by-discipline/progress': {
    get: {
      tags: [TAG_LEARNING],
      summary: 'Get Reset by Discipline progress, open steps, saved worksheets, notes, 30-Day Plan & Day 30 review status',
      security: customerSecurity,
      responses: {
        200: {
          description: 'Single resume payload with lastStep, completedSteps, openSteps, percent, worksheets, plan & review',
        },
        401: errResp('Authentication required.', 'SESSION_REQUIRED'),
        403: errResp('Active course enrollment is required.', 'COURSE_NOT_ENTITLED'),
      },
    },
    put: {
      tags: [TAG_LEARNING],
      summary: 'Record Reset by Discipline step opened or completed event',
      description:
        'Steps unlock in strict order (orientation, stage-1, stage-2, stage-3, stage-4, closing). Returns 403 STEP_LOCKED if step is not open yet.',
      security: customerSecurity,
      requestBody: jsonBody({
        type: 'object',
        required: ['step', 'event'],
        properties: {
          step: { type: 'string', enum: ['orientation', 'stage-1', 'stage-2', 'stage-3', 'stage-4', 'closing'] },
          event: { type: 'string', enum: ['opened', 'completed'] },
        },
      }),
      responses: {
        200: { description: 'Updated progress snapshot with openSteps and percent' },
        400: errResp('All required stage fields must be completed before marking stage completed.', 'MISSING_REQUIRED_FIELDS'),
        401: errResp('Authentication required.', 'SESSION_REQUIRED'),
        403: errResp('Step is locked until the previous step is completed.', 'STEP_LOCKED'),
      },
    },
  },

  '/courses/reset-by-discipline/worksheets/{stage}': {
    put: {
      tags: [TAG_LEARNING],
      summary: 'Autosave draft or complete Reset by Discipline Stage 1-4 worksheet and notes',
      description:
        'Stores plain-text answers (<= 2000 chars per field) and notes (<= 5000 chars) into MasterclassWorkbookSubmission (courseKey = reset-by-discipline). When final=true, requires every key for that stage or returns 400 with missingKeys.',
      security: customerSecurity,
      parameters: [
        {
          name: 'stage',
          in: 'path',
          required: true,
          schema: { type: 'string', enum: ['1', '2', '3', '4', 'stage-1', 'stage-2', 'stage-3', 'stage-4'] },
          description: 'Stage number (1-4)',
        },
      ],
      requestBody: jsonBody({
        type: 'object',
        properties: {
          answers: { type: 'object', additionalProperties: { type: 'string', maxLength: 2000 } },
          notes: { type: 'string', maxLength: 5000 },
          final: { type: 'boolean', default: false },
        },
      }),
      responses: {
        200: { description: 'Updated progress snapshot with saved stage answers and notes' },
        400: errResp('Validation error or missing required keys when final=true.', 'MISSING_REQUIRED_FIELDS'),
        401: errResp('Authentication required.', 'SESSION_REQUIRED'),
        403: errResp('Stage is locked until the previous step is completed.', 'STEP_LOCKED'),
      },
    },
  },

  '/courses/reset-by-discipline/plan/draft': {
    put: {
      tags: [TAG_LEARNING],
      summary: 'Autosave Reset by Discipline 30-Day Plan draft answers (q1-q10)',
      security: customerSecurity,
      requestBody: jsonBody({
        type: 'object',
        properties: {
          answers: { type: 'object' },
          locale: { type: 'string', enum: ['en', 'nl'] },
        },
      }),
      responses: {
        200: { description: '30-Day Plan draft saved' },
        401: errResp('Authentication required.', 'SESSION_REQUIRED'),
        403: errResp('Active course enrollment and completed closing step are required.', 'COURSE_NOT_COMPLETED'),
      },
    },
  },

  '/courses/reset-by-discipline/plan': {
    get: {
      tags: [TAG_LEARNING],
      summary: 'Get generated Reset by Discipline 30-Day Plan and saved answers',
      security: customerSecurity,
      responses: {
        200: { description: 'Generated plan and answers' },
        401: errResp('Authentication required.', 'SESSION_REQUIRED'),
        403: errResp('Active course enrollment is required.', 'COURSE_NOT_ENTITLED'),
      },
    },
    post: {
      tags: [TAG_LEARNING],
      summary: 'Generate rule-based 30-Day Plan, audit consent, email PDF in EN/NL & schedule Day 30 reminder',
      description:
        'Requires completed closing step (403 COURSE_NOT_COMPLETED otherwise), consent=true (logged to ConsentAuditLog), and q1-q10 (q6-q8 may be notApplicable). Replaces plan and moves single pending Day 30 reminder in ScheduledEmail.',
      security: customerSecurity,
      requestBody: jsonBody({
        type: 'object',
        required: ['consent', 'answers'],
        properties: {
          consent: { type: 'boolean', example: true },
          consentTextVersion: { type: 'string', example: 'reset-30-day-plan-not-reviewed-by-lionel-v1' },
          locale: { type: 'string', enum: ['en', 'nl'], default: 'en' },
          answers: { type: 'object' },
        },
      }),
      responses: {
        200: { description: 'Rule-based 30-Day Plan generated, emailed, and Day 30 reminder queued' },
        400: errResp('Consent and all q1-q10 answers are required.', 'MISSING_REQUIRED_FIELDS'),
        401: errResp('Authentication required.', 'SESSION_REQUIRED'),
        403: errResp('Active course enrollment and completed closing step are required.', 'COURSE_NOT_COMPLETED'),
      },
    },
  },

  '/courses/reset-by-discipline/plan/pdf': {
    get: {
      tags: [TAG_LEARNING],
      summary: 'Download Reset by Discipline 30-Day Plan as PDF',
      security: customerSecurity,
      responses: {
        200: { description: 'application/pdf binary download' },
        401: errResp('Authentication required.', 'SESSION_REQUIRED'),
        403: errResp('Active course enrollment is required.', 'COURSE_NOT_ENTITLED'),
        404: errResp('No generated 30-Day Plan found.', 'NOT_FOUND'),
      },
    },
  },

  '/courses/reset-by-discipline/review/draft': {
    put: {
      tags: [TAG_LEARNING],
      summary: 'Autosave Day 30 review draft (read-only once submitted)',
      security: customerSecurity,
      requestBody: jsonBody({ type: 'object' }),
      responses: {
        200: { description: 'Day 30 review draft saved' },
        401: errResp('Authentication required.', 'SESSION_REQUIRED'),
        403: errResp('Active course enrollment is required.', 'COURSE_NOT_ENTITLED'),
        409: errResp('Submitted review is read-only.', 'REVIEW_ALREADY_SUBMITTED'),
      },
    },
  },

  '/courses/reset-by-discipline/review/slots': {
    get: {
      tags: [TAG_LEARNING],
      summary: 'Get available 45-minute Lionel business session slots for next 7 days',
      security: customerSecurity,
      parameters: [
        { name: 'timezone', in: 'query', required: false, schema: { type: 'string', example: 'GST (UTC+4)' } },
      ],
      responses: {
        200: { description: 'Available next-7-day ISO slots with timezone offset' },
        401: errResp('Authentication required.', 'SESSION_REQUIRED'),
        403: errResp('Active course enrollment is required.', 'COURSE_NOT_ENTITLED'),
      },
    },
  },

  '/courses/reset-by-discipline/review': {
    post: {
      tags: [TAG_LEARNING],
      summary: 'Submit Day 30 review and optionally book 45-minute business session with Lionel',
      description:
        'Requires q1-q9. Automatically cancels any pending Day 30 reminder email once submitted. When q9=yes, also requires topic, goal, and slotStart. Creates MasterclassBooking (courseKey=reset-by-discipline, sessionType=business_session), books GHL appointment, emails participant confirmation and full review to Lionel, or returns 409 SLOT_TAKEN.',
      security: customerSecurity,
      requestBody: jsonBody({ type: 'object' }),
      responses: {
        200: { description: 'Day 30 review submitted (and session booked when q9=yes)' },
        400: errResp('All required Day 30 review fields must be completed.', 'MISSING_REQUIRED_FIELDS'),
        401: errResp('Authentication required.', 'SESSION_REQUIRED'),
        403: errResp('Active course enrollment is required.', 'COURSE_NOT_ENTITLED'),
        409: errResp('Slot was taken (SLOT_TAKEN) or review already submitted.', 'SLOT_TAKEN'),
      },
    },
  },

  '/admin/courses/reset-by-discipline/review/{ref}': {
    get: {
      tags: [TAG_ADMIN],
      summary: 'View Reset by Discipline participant worksheet dossier HTML or download PDF (Lionel/Admin only)',
      security: staffSecurity,
      parameters: [
        { name: 'ref', in: 'path', required: true, schema: { type: 'string', example: 'RBD-2026-1001' } },
        { name: 'format', in: 'query', required: false, schema: { type: 'string', enum: ['html', 'pdf'] } },
      ],
      responses: {
        200: { description: 'HTML review dossier or application/pdf worksheet dossier' },
        401: errResp('Founder/Admin CRM authentication required.', 'UNAUTHORIZED'),
        404: errResp('Reset worksheet submission not found.', 'NOT_FOUND'),
      },
    },
  },

  '/admin/courses': {
    get: {
      tags: [TAG_ADMIN],
      summary: 'List all courses (draft, published, archived) for founder management',
      security: staffSecurity,
      responses: {
        200: { description: 'Admin course list' },
        401: errResp('Founder/Admin CRM authentication required.', 'UNAUTHORIZED'),
      },
    },
    post: {
      tags: [TAG_ADMIN],
      summary: 'Create a new draft course',
      security: staffSecurity,
      requestBody: jsonBody({ $ref: '#/components/schemas/CreateCourseInput' }),
      responses: {
        201: { description: 'Draft course created' },
        409: errResp('Duplicate slug.', 'CONFLICT'),
      },
    },
  },

  '/admin/courses/{id}': {
    put: {
      tags: [TAG_ADMIN],
      summary: 'Update course details, pricing, thumbnails, or visibility',
      security: staffSecurity,
      parameters: [uuidParam('id', 'Course UUID')],
      requestBody: jsonBody({ $ref: '#/components/schemas/CreateCourseInput' }),
      responses: {
        200: { description: 'Course updated' },
        404: errResp('Course not found.', 'NOT_FOUND'),
      },
    },
  },

  '/admin/courses/{id}/publish': {
    post: {
      tags: [TAG_ADMIN],
      summary: 'Validate invariants & publish a course',
      security: staffSecurity,
      parameters: [uuidParam('id', 'Course UUID')],
      responses: {
        200: { description: 'Course published' },
        422: errResp('Course missing required published section, video, or pricing.', 'COURSE_NOT_PUBLISHABLE'),
      },
    },
  },

  '/admin/courses/{id}/archive': {
    post: {
      tags: [TAG_ADMIN],
      summary: 'Archive a course without deleting existing customer enrollments',
      security: staffSecurity,
      parameters: [uuidParam('id', 'Course UUID')],
      responses: { 200: { description: 'Course archived' } },
    },
  },

  '/admin/courses/{id}/sections': {
    post: {
      tags: [TAG_ADMIN],
      summary: 'Add a section to a course',
      security: staffSecurity,
      parameters: [uuidParam('id', 'Course UUID')],
      requestBody: jsonBody({ $ref: '#/components/schemas/CreateSectionInput' }),
      responses: { 201: { description: 'Section created' } },
    },
  },

  '/admin/courses/sections/{sectionId}': {
    put: {
      tags: [TAG_ADMIN],
      summary: 'Update or reorder a course section',
      security: staffSecurity,
      parameters: [uuidParam('sectionId', 'Section UUID')],
      requestBody: jsonBody({ $ref: '#/components/schemas/CreateSectionInput' }),
      responses: { 200: { description: 'Section updated' } },
    },
  },

  '/admin/courses/sections/{sectionId}/videos': {
    post: {
      tags: [TAG_ADMIN],
      summary: 'Add a recorded video to a course section',
      security: staffSecurity,
      parameters: [uuidParam('sectionId', 'Section UUID')],
      requestBody: jsonBody({ $ref: '#/components/schemas/CreateVideoInput' }),
      responses: { 201: { description: 'Video added' } },
    },
  },

  '/admin/courses/videos/{videoId}': {
    put: {
      tags: [TAG_ADMIN],
      summary: 'Update video metadata, provider ref, order, or preview flag',
      security: staffSecurity,
      parameters: [uuidParam('videoId', 'Video UUID')],
      requestBody: jsonBody({ $ref: '#/components/schemas/CreateVideoInput' }),
      responses: { 200: { description: 'Video updated' } },
    },
    delete: {
      tags: [TAG_ADMIN],
      summary: 'Remove a recorded video from a course section',
      security: staffSecurity,
      parameters: [uuidParam('videoId', 'Video UUID')],
      responses: { 200: { description: 'Video deleted' } },
    },
  },

  '/admin/courses/{id}/resources': {
    post: {
      tags: [TAG_ADMIN],
      summary: 'Attach optional PDF/document/link resource to a course or video',
      security: staffSecurity,
      parameters: [uuidParam('id', 'Course UUID')],
      requestBody: jsonBody({
        type: 'object',
        required: ['title'],
        properties: {
          videoId: { type: 'string', format: 'uuid', nullable: true },
          title: { type: 'string', example: 'Stage 1 Companion Guide (PDF)' },
          resourceType: { type: 'string', enum: ['PDF', 'DOCUMENT', 'LINK'], default: 'PDF' },
          storageKey: { type: 'string', nullable: true },
          externalUrl: { type: 'string', format: 'uri', nullable: true },
          sortOrder: { type: 'integer', default: 0 },
        },
      }),
      responses: { 201: { description: 'Resource created' } },
    },
  },

  '/admin/courses/{id}/enrollments/grant': {
    post: {
      tags: [TAG_ADMIN],
      summary: 'Manually grant customer access to a course',
      security: staffSecurity,
      parameters: [uuidParam('id', 'Course UUID')],
      requestBody: jsonBody({
        type: 'object',
        required: ['email'],
        properties: {
          email: { type: 'string', format: 'email', example: 'vip@company.com' },
          fullName: { type: 'string', example: 'VIP Executive' },
          company: { type: 'string', example: 'Growth Holdings' },
          expiresAt: { type: 'string', format: 'date-time', nullable: true },
        },
      }),
      responses: { 201: { description: 'Access granted & confirmation emailed' } },
    },
  },

  '/admin/courses/{id}/enrollments/revoke': {
    post: {
      tags: [TAG_ADMIN],
      summary: 'Revoke a customer course enrollment',
      security: staffSecurity,
      parameters: [uuidParam('id', 'Course UUID')],
      requestBody: jsonBody({
        type: 'object',
        required: ['email'],
        properties: {
          email: { type: 'string', format: 'email', example: 'vip@company.com' },
          reason: { type: 'string', example: 'requested_cancellation' },
        },
      }),
      responses: { 200: { description: 'Enrollment revoked' } },
    },
  },
};

export function buildCoursesOpenApiSpec() {
  return {
    openapi: '3.0.0',
    info: {
      title: 'Leaders Performance — Founder-Led Courses API',
      version: '1.0.0',
      description:
        'Simple, modular Courses module for Mr. Lionel Eersteling’s recorded masterclasses: 6-digit email OTP authentication, fixed 7-day HttpOnly sessions, course entitlement, signed video playback, and lightweight progress resume.',
    },
    servers: [{ url: '/api/v1', description: 'Standard V1 API Prefix' }],
    tags: coursesSwaggerTags,
    paths: coursesSwaggerPaths,
    components: {
      schemas: coursesSwaggerSchemas,
      securitySchemes: {
        ...coursesSwaggerSecuritySchemes,
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'CRM Staff JWT or lp_sess.* token for /admin/courses/* routes.',
        },
        apiKeyAuth: {
          type: 'apiKey',
          in: 'header',
          name: 'x-api-key',
          description: 'Admin API key for programmatic /admin/courses/* operations.',
        },
      },
    },
  };
}
