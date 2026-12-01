import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { articlesController } from '../controllers/articles.controller';

const router = Router();

// Throttles API key guessing on the management endpoints: only failed requests (4xx/5xx) count, per IP.
const managementLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many failed requests. Please try again later.' },
});

/**
 * @openapi
 * /articles:
 *   get:
 *     summary: List published articles
 *     tags: [Articles]
 *     responses:
 *       200:
 *         description: Array of published articles
 *   post:
 *     summary: Create or update an article using slug
 *     tags: [Articles]
 *     parameters:
 *       - in: header
 *         name: x-api-key
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [slug, title, excerpt, pillar, content, meta_title, meta_description]
 *             properties:
 *               slug: { type: string }
 *               title: { type: string }
 *               excerpt: { type: string }
 *               pillar: { type: string }
 *               pillar_color: { type: string }
 *               keywords: { type: array, items: { type: string } }
 *               meta_title: { type: string }
 *               meta_description: { type: string }
 *               publish_date: { type: string }
 *               reading_time: { type: integer }
 *               author: { type: string }
 *               content: { type: string }
 *               published: { type: boolean }
 *     responses:
 *       200:
 *         description: Upserted successfully
 *       400:
 *         description: Validation error
 *       401:
 *         description: Unauthorized
 *
 * /articles/{slug}:
 *   get:
 *     summary: Get single published article by slug
 *     tags: [Articles]
 *     parameters:
 *       - in: path
 *         name: slug
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Article found
 *       404:
 *         description: Article not found
 *   delete:
 *     summary: Delete article by slug
 *     tags: [Articles]
 *     parameters:
 *       - in: header
 *         name: x-api-key
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: slug
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Deleted successfully
 *       401:
 *         description: Unauthorized
 */

// Public endpoints
router.get('/', articlesController.listArticles);
router.get('/:slug', articlesController.getArticleBySlug);

// Management endpoints (Authenticated via x-api-key)
router.get('/:slug/translation', managementLimiter, articlesController.authenticate, articlesController.getTranslationStatus);
router.post('/:slug/translation/retry', managementLimiter, articlesController.authenticate, articlesController.retryTranslation);
router.post('/:slug/translation/approve', managementLimiter, articlesController.authenticate, articlesController.approveTranslation);
router.post('/', managementLimiter, articlesController.authenticate, articlesController.upsertArticle);
router.delete('/:slug', managementLimiter, articlesController.authenticate, articlesController.deleteArticle);
router.delete('/', managementLimiter, articlesController.authenticate, articlesController.deleteArticle);

export const articlesRoutes = router;
