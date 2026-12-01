import fs from 'fs';
import { Request, Response } from 'express';
import multer from 'multer';
import { crmPostsService } from '../review/crmPosts.service';
import { publisherService } from '../publisher/publisher.service';
import { InvalidTransitionError } from '../state/transition';
import { FatalError } from '../publisher/adapters/base.adapter';
import { normalizeWorkspace } from '../../../middleware/crmRoleAuth';

/**
 * Multipart upload for POST /posts/:id/media: the file is written to a temp file (in the OS temp folder) while it
 * arrives instead of being held in memory (B89). One file of up to 100 MB, and a few text fields.
 */
export const crmMediaUpload = multer({
  storage: multer.diskStorage({}),
  limits: { fileSize: 100 * 1024 * 1024, files: 1, fields: 10 },
});

function handleControllerError(res: Response, err: any, fallbackMessage: string): void {
  if (err?.statusCode === 401) {
    res.status(401).json({
      success: false,
      code: err?.code || 'UNAUTHORIZED',
      error: err.message,
    });
    return;
  }
  if (err?.statusCode === 403) {
    res.status(403).json({
      success: false,
      code: err?.code || 'FORBIDDEN',
      error: err.message,
    });
    return;
  }
  if (err instanceof InvalidTransitionError || err instanceof FatalError) {
    res.status(400).json({
      success: false,
      code: (err as any).code || (err as any).errorCode || 'INVALID_STATUS_TRANSITION',
      error: err.message,
    });
    return;
  }
  if (err?.message?.includes('not found')) {
    res.status(404).json({
      success: false,
      code: 'NOT_FOUND',
      error: err.message,
    });
    return;
  }
  console.error(`[CrmPostsController] error:`, err?.message);
  res.status(500).json({
    success: false,
    code: 'INTERNAL_ERROR',
    error: err?.message || fallbackMessage,
  });
}

export class CrmPostsController {
  public listPosts = async (req: Request, res: Response): Promise<void> => {
    try {
      const user = req.crmUser;
      let workspace = req.query.workspace ? String(req.query.workspace) : undefined;

      // Issue 9: Brand isolation enforcement for calendar posts
      if (user && user.role !== 'super_admin' && user.role !== 'admin') {
        const allowed = user.workspaces || [];
        if (workspace) {
          const norm = normalizeWorkspace(workspace);
          if (!allowed.includes(norm)) {
            res.status(403).json({
              success: false,
              code: 'FORBIDDEN_WORKSPACE',
              error: `Access denied to workspace "${norm}".`,
            });
            return;
          }
          workspace = norm;
        } else if (allowed.length === 1) {
          workspace = allowed[0];
        } else if (allowed.length === 0) {
          // No brand assigned: nothing to see (never every brand's posts).
          const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 100);
          res.status(200).json({
            success: true,
            data: {
              items: [],
              pagination: { page: Math.max(Number(req.query.page) || 1, 1), limit, total: 0, totalPages: 1 },
            },
          });
          return;
        }
      }

      const result = await crmPostsService.listPosts({
        workspace,
        status: req.query.status ? String(req.query.status) : undefined,
        platform: req.query.platform ? String(req.query.platform) : undefined,
        from: req.query.from ? String(req.query.from) : undefined,
        to: req.query.to ? String(req.query.to) : undefined,
        search: req.query.search ? String(req.query.search) : undefined,
        page: req.query.page ? Number(req.query.page) : 1,
        limit: req.query.limit ? Number(req.query.limit) : 25,
      });

      res.status(200).json({
        success: true,
        data: result,
      });
    } catch (err) {
      handleControllerError(res, err, 'Failed to list posts');
    }
  };

  public getPostDetail = async (req: Request, res: Response): Promise<void> => {
    try {
      const postId = String(req.params.id || '').trim();
      const post = await crmPostsService.getPostDetail(postId, req.crmUser);
      res.status(200).json({
        success: true,
        data: post,
      });
    } catch (err) {
      handleControllerError(res, err, 'Failed to get post detail');
    }
  };

  public getCaptionFileContent = async (req: Request, res: Response): Promise<void> => {
    try {
      const postId = String(req.params.id || '').trim();
      const assetId = req.query.assetId ? String(req.query.assetId) : undefined;
      const content = await crmPostsService.getCaptionFileContent(postId, assetId, req.crmUser);
      res.status(200).json({
        success: true,
        data: content,
      });
    } catch (err) {
      handleControllerError(res, err, 'Failed to get caption file content');
    }
  };

  public updatePost = async (req: Request, res: Response): Promise<void> => {
    try {
      const postId = String(req.params.id || '').trim();
      const updated = await crmPostsService.updatePost(
        postId,
        {
          title: req.body?.title,
          caption: req.body?.caption,
          hashtags: req.body?.hashtags,
          options: req.body?.options,
          scheduledAt: req.body?.scheduledAt,
        },
        req.crmUser!
      );
      res.status(200).json({
        success: true,
        data: updated,
      });
    } catch (err) {
      handleControllerError(res, err, 'Failed to update post');
    }
  };

  public uploadMedia = async (req: Request, res: Response): Promise<void> => {
    const file = (req as any).file;
    try {
      const postId = String(req.params.id || '').trim();

      const fileName = file?.originalname || req.body?.fileName;
      const mimeType = file?.mimetype || req.body?.mimeType || 'application/octet-stream';
      // A multipart file is passed as is (no base64 copy of up to 100 MB in memory); one on disk (crmMediaUpload)
      // is passed by its path, so a MAIN file is streamed from disk instead of read into memory (B89).
      const data: Buffer | undefined = file?.buffer;
      const filePath: string | undefined = data ? undefined : file?.path;
      const base64Data = data || filePath ? undefined : req.body?.base64Data;

      if (!fileName || (!data && !filePath && !base64Data)) {
        res.status(400).json({
          success: false,
          code: 'VALIDATION_ERROR',
          error: 'fileName and base64Data (or multipart file) are required.',
        });
        return;
      }

      const updated = await crmPostsService.replacePostMedia(
        postId,
        {
          fileName,
          mimeType,
          data,
          filePath,
          base64Data,
          role: req.body?.role,
          position: req.body?.position !== undefined ? Number(req.body.position) : 0,
        },
        req.crmUser!
      );

      res.status(200).json({
        success: true,
        data: updated,
      });
    } catch (err) {
      handleControllerError(res, err, 'Failed to replace post media');
    } finally {
      if (file?.path) {
        fs.promises.unlink(file.path).catch(() => undefined);
      }
    }
  };

  public submitPost = async (req: Request, res: Response): Promise<void> => {
    try {
      const postId = String(req.params.id || '').trim();
      const updated = await crmPostsService.submitForReview(
        postId,
        req.crmUser!,
        req.body?.comment
      );
      res.status(200).json({
        success: true,
        data: updated,
      });
    } catch (err) {
      handleControllerError(res, err, 'Failed to submit post for review');
    }
  };

  public approvePost = async (req: Request, res: Response): Promise<void> => {
    try {
      const postId = String(req.params.id || '').trim();
      // The revision the approver saw (optional for older clients): approving fails if the post changed since.
      const rawRevision = req.body?.revision;
      const expectedRevision =
        rawRevision !== undefined && rawRevision !== null && rawRevision !== '' ? Number(rawRevision) : undefined;
      if (expectedRevision !== undefined && !Number.isInteger(expectedRevision)) {
        res.status(400).json({
          success: false,
          code: 'VALIDATION_ERROR',
          error: 'revision must be a whole number.',
        });
        return;
      }
      const updated = await crmPostsService.approvePost(
        postId,
        req.crmUser!,
        req.body?.comment,
        expectedRevision
      );
      res.status(200).json({
        success: true,
        data: updated,
      });
    } catch (err) {
      handleControllerError(res, err, 'Failed to approve post');
    }
  };

  public requestChanges = async (req: Request, res: Response): Promise<void> => {
    try {
      const postId = String(req.params.id || '').trim();
      const comment = String(req.body?.comment || '');
      const updated = await crmPostsService.requestChanges(
        postId,
        req.crmUser!,
        comment
      );
      res.status(200).json({
        success: true,
        data: updated,
      });
    } catch (err) {
      handleControllerError(res, err, 'Failed to request changes');
    }
  };

  public rejectPost = async (req: Request, res: Response): Promise<void> => {
    try {
      const postId = String(req.params.id || '').trim();
      const comment = String(req.body?.comment || '');
      const updated = await crmPostsService.rejectPost(
        postId,
        req.crmUser!,
        comment
      );
      res.status(200).json({
        success: true,
        data: updated,
      });
    } catch (err) {
      handleControllerError(res, err, 'Failed to reject post');
    }
  };

  public addComment = async (req: Request, res: Response): Promise<void> => {
    try {
      const postId = String(req.params.id || '').trim();
      const comment = String(req.body?.comment || '');
      const event = await crmPostsService.addComment(
        postId,
        req.crmUser!,
        comment
      );
      res.status(201).json({
        success: true,
        data: event,
      });
    } catch (err) {
      handleControllerError(res, err, 'Failed to add comment');
    }
  };

  public retryPost = async (req: Request, res: Response): Promise<void> => {
    try {
      const postId = String(req.params.id || '').trim();
      const updated = await crmPostsService.adminRetryPost(
        postId,
        req.crmUser!,
        req.body?.comment
      );
      res.status(200).json({
        success: true,
        data: updated,
      });
    } catch (err) {
      handleControllerError(res, err, 'Failed to retry post');
    }
  };

  public manualDone = async (req: Request, res: Response): Promise<void> => {
    try {
      const postId = String(req.params.id || '').trim();
      const url = String(req.body?.url || req.body?.platformUrl || '').trim();
      const updated = await crmPostsService.markManualDone(
        postId,
        req.crmUser!,
        url,
        req.body?.comment
      );
      res.status(200).json({
        success: true,
        data: updated,
      });
    } catch (err) {
      handleControllerError(res, err, 'Failed to mark manual post done');
    }
  };

  public publishNow = async (req: Request, res: Response): Promise<void> => {
    try {
      const postId = String(req.params.id || '').trim();
      if (!req.crmUser) {
        res.status(401).json({
          success: false,
          code: 'UNAUTHORIZED',
          error: 'Authentication required.',
        });
        return;
      }
      await crmPostsService.assertCanApprovePost(postId, req.crmUser);
      const outcome = await publisherService.publishSinglePost(postId, {
        now: new Date(),
        forceImmediate: true,
        actorId: req.crmUser.email || 'crm-publish-now',
      });
      const detail = await crmPostsService.getPostDetail(postId, req.crmUser);
      res.status(200).json({
        success: true,
        data: detail,
        publishStatus: outcome.status,
      });
    } catch (err) {
      handleControllerError(res, err, 'Failed to publish post immediately');
    }
  };
}

export const crmPostsController = new CrmPostsController();

