import { Readable } from 'stream';
import { IStorageService } from '../../storage/storage.service';

export interface PublishAdapterResult {
  state: 'PUBLISHED' | 'PROCESSING';
  platformPostId?: string;
  url?: string;
  processingRef?: string;
  httpStatus?: number;
  rawResponse?: Record<string, any>;
}

export interface PollAdapterResult {
  state: 'PUBLISHED' | 'PROCESSING';
  platformPostId?: string;
  url?: string;
  processingRef?: string;
  httpStatus?: number;
  rawResponse?: Record<string, any>;
}

export interface RefreshTokenResult {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: Date;
}

export interface PublishMediaItem {
  assetId: string;
  role: string;
  position: number;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  bucket: string;
  objectKey: string;
  durationSec?: number | null;
  width?: number | null;
  height?: number | null;
}

export interface PublishablePostContext {
  id: string;
  platform: string;
  scheduledAt: Date;
  title?: string | null;
  caption?: string | null;
  hashtags: string[];
  options: Record<string, any>;
  processingRef?: string | null;
  platformPostId?: string | null;
  account: {
    id: string;
    platform: string;
    label: string;
    externalId: string;
    accessToken: string;
    refreshToken?: string | null;
  };
  media: PublishMediaItem[];
  storage: IStorageService;
  /** Saves the platform's post id the moment the platform returns it, before any follow-up call. Never throws. */
  onPlatformPostId?: (platformPostId: string, url?: string) => Promise<void>;
}

export interface IPublishAdapter {
  readonly platform: string;
  publish(post: PublishablePostContext): Promise<PublishAdapterResult>;
  poll(post: PublishablePostContext): Promise<PollAdapterResult>;
  refreshToken(account: {
    id: string;
    platform: string;
    externalId: string;
    refreshToken: string;
  }): Promise<RefreshTokenResult>;
}

/**
 * Thrown on 429 rate limits, 5xx platform errors, network timeouts, or transient container delays (Edge Case #21).
 * Triggers `RETRYABLE_ERROR` transition with 1m / 5m / 15m backoff up to MAX_PUBLISH_ATTEMPTS (3).
 */
export class RetryableError extends Error {
  public readonly httpStatus: number;
  public readonly errorCode: string;
  public readonly rawResponse?: Record<string, any>;
  public readonly customDelayMinutes?: number;

  constructor(
    message: string,
    opts: {
      httpStatus?: number;
      errorCode?: string;
      rawResponse?: Record<string, any>;
      customDelayMinutes?: number;
    } = {}
  ) {
    super(message);
    this.name = 'RetryableError';
    this.httpStatus = opts.httpStatus ?? 503;
    this.errorCode = opts.errorCode || 'RETRYABLE_ERROR';
    this.rawResponse = opts.rawResponse;
    this.customDelayMinutes = opts.customDelayMinutes;
  }
}

/**
 * Thrown on non-retryable 400 validation errors, 403 permission errors, rejected media specs,
 * or `TIKTOK_AUDITED=false` (Edge Case #25).
 * Immediately transitions the post to `FAILED` and queues `PUBLISH_FAILED` email.
 */
export class FatalError extends Error {
  public readonly httpStatus: number;
  public readonly errorCode: string;
  public readonly rawResponse?: Record<string, any>;

  constructor(
    message: string,
    opts: {
      httpStatus?: number;
      errorCode?: string;
      rawResponse?: Record<string, any>;
    } = {}
  ) {
    super(message);
    this.name = 'FatalError';
    this.httpStatus = opts.httpStatus ?? 400;
    this.errorCode = opts.errorCode || 'FATAL_ERROR';
    this.rawResponse = opts.rawResponse;
  }
}

/**
 * Thrown when a platform returns HTTP 401 Unauthorized so the publisher can refresh the token once
 * and retry, or deactivate the account and fail its due posts if refresh fails (Edge Case #22).
 */
export class TokenExpiredError extends Error {
  public readonly httpStatus = 401;
  public readonly errorCode = 'TOKEN_EXPIRED';

  constructor(message = 'Platform access token expired (HTTP 401)') {
    super(message);
    this.name = 'TokenExpiredError';
  }
}

/**
 * The create call timed out, lost its connection or got a 5xx: the platform may have posted it anyway. Never retried
 * automatically (a retry could post twice); someone checks the platform first.
 */
export function publishResultUnknownError(platform: string, step: string, cause: RetryableError): FatalError {
  return new FatalError(
    `${platform} ${step}: result unknown (${cause.message}). The post may be live: check ${platform} manually before retrying`,
    {
      httpStatus: cause.httpStatus,
      errorCode: 'PUBLISH_RESULT_UNKNOWN',
      rawResponse: cause.rawResponse,
    }
  );
}

export type HttpFetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Builds the full caption text combining caption + hashtags when hashtags are not already embedded.
 */
export function buildFullPostCaption(caption?: string | null, hashtags: string[] = []): string {
  const base = (caption || '').trim();
  const missingTags = (hashtags || [])
    .map((t) => t.trim())
    .filter((t) => t && !base.toLowerCase().includes(t.toLowerCase()));
  if (missingTags.length === 0) return base;
  return `${base}\n\n${missingTags.join(' ')}`.trim();
}

/**
 * Reads a stored media file front to back, one piece at a time, for a platform that takes the upload in chunks (B89).
 * When storage can stream and the file's size is on record, only the current piece is in memory, and the reads check
 * that the file has exactly that size. Otherwise the file is read whole and its length is the size, as before.
 */
export class StoredMediaReader {
  private readonly iterator: AsyncIterator<Buffer>;
  private pending: Buffer = Buffer.alloc(0);
  private offset = 0;

  private constructor(
    private readonly stream: Readable,
    public readonly totalBytes: number,
    private readonly fileName: string
  ) {
    this.iterator = stream[Symbol.asyncIterator]();
  }

  public static async open(storage: IStorageService, item: PublishMediaItem): Promise<StoredMediaReader> {
    if (storage.getStream && item.sizeBytes > 0) {
      const stream = await storage.getStream(item.objectKey, item.bucket);
      return new StoredMediaReader(stream, item.sizeBytes, item.fileName);
    }
    const data = await storage.get(item.objectKey, item.bucket);
    return new StoredMediaReader(Readable.from([data], { objectMode: false }), data.length, item.fileName);
  }

  /** The next `length` bytes. The read that reaches `totalBytes` also checks that the file ends there. */
  public async read(length: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    let have = 0;
    while (have < length) {
      if (this.pending.length === 0 && !(await this.pull())) {
        throw this.sizeMismatch();
      }
      const take = Math.min(length - have, this.pending.length);
      parts.push(this.pending.subarray(0, take));
      this.pending = this.pending.subarray(take);
      have += take;
    }
    this.offset += length;
    // At the recorded size the file must end
    if (this.offset >= this.totalBytes) {
      if (this.offset > this.totalBytes || this.pending.length > 0 || (await this.pull())) {
        throw this.sizeMismatch();
      }
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts, have);
  }

  /** Stops reading (always call it, also after an error, so the storage download is closed). */
  public close(): void {
    this.stream.destroy();
  }

  /** Loads the next non-empty piece into `pending`; false at the end of the file. */
  private async pull(): Promise<boolean> {
    while (this.pending.length === 0) {
      const next = await this.iterator.next();
      if (next.done) return false;
      this.pending = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
    }
    return true;
  }

  private sizeMismatch(): FatalError {
    this.close();
    return new FatalError(
      `Stored file "${this.fileName}" is not the ${this.totalBytes} bytes on record; upload it again`,
      { httpStatus: 500, errorCode: 'MEDIA_SIZE_MISMATCH' }
    );
  }
}
