import { Transform, TransformCallback } from 'stream';

const MB = 1024 * 1024;

/** First bytes kept for the probe: image headers, and an MP4/MOV whose `moov` box comes first. */
const DEFAULT_HEAD_BYTES = 8 * MB;
/** A `moov` box above this is not kept (it is a few MB even for an hour of video). */
const DEFAULT_MAX_MOOV_BYTES = 64 * MB;

/** The stream went past its byte limit. */
export class StreamTooLargeError extends Error {
  constructor(public readonly limitBytes: number) {
    super(`File is larger than the ${Math.round(limitBytes / MB)} MB limit`);
    this.name = 'StreamTooLargeError';
  }
}

/**
 * Passes a file through unchanged while counting its bytes and keeping only what `probeMediaBuffer` needs, so a
 * large file is never held in memory whole (B89, B128). It keeps:
 * - the first bytes (image headers);
 * - the top-level `moov` box of an MP4/MOV (duration and size), wherever it sits in the file;
 * - or the whole file with `keepAll` (a .docx has to be unzipped).
 * Fails with StreamTooLargeError once more than `maxBytes` came through.
 */
export class MediaProbeStream extends Transform {
  public bytes = 0;
  public tooLarge = false;

  private readonly head: Buffer[] = [];
  private headLength = 0;
  private readonly headLimit: number;
  private readonly maxMoovBytes: number;

  // Walk over the top-level ISO BMFF boxes as they stream past
  private walking = true;
  private nextBoxAt = 0;
  private boxHeader: Buffer = Buffer.alloc(0);
  private moov: Buffer[] | null = null;
  private moovRemaining = 0;

  constructor(
    private readonly opts: { maxBytes?: number; keepAll?: boolean; headBytes?: number; maxMoovBytes?: number } = {}
  ) {
    super();
    this.headLimit = opts.keepAll ? Number.POSITIVE_INFINITY : opts.headBytes ?? DEFAULT_HEAD_BYTES;
    this.maxMoovBytes = opts.maxMoovBytes ?? DEFAULT_MAX_MOOV_BYTES;
  }

  public _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const start = this.bytes;
    this.bytes += buf.length;
    if (this.opts.maxBytes !== undefined && this.bytes > this.opts.maxBytes) {
      this.tooLarge = true;
      callback(new StreamTooLargeError(this.opts.maxBytes));
      return;
    }

    if (this.headLength < this.headLimit) {
      const part = buf.subarray(0, Math.min(buf.length, this.headLimit - this.headLength));
      this.head.push(part);
      this.headLength += part.length;
    }
    if (!this.opts.keepAll && this.walking) {
      this.walkBoxes(buf, start);
    }
    callback(null, buf);
  }

  /** The bytes to probe: the whole file (`keepAll`), else the `moov` box when it was found whole, else the head. */
  public sample(): Buffer {
    if (!this.opts.keepAll && this.moov && this.moovRemaining === 0) {
      return Buffer.concat(this.moov);
    }
    return Buffer.concat(this.head);
  }

  // Same box rules as listIsoBoxes in fileParsers.ts: 32-bit size, 64-bit size when it is 1, 0 = to the end.
  private walkBoxes(buf: Buffer, start: number): void {
    let i = 0;
    while (i < buf.length && this.walking) {
      if (this.moov) {
        const take = Math.min(this.moovRemaining, buf.length - i);
        this.moov.push(buf.subarray(i, i + take));
        this.moovRemaining -= take;
        i += take;
        if (this.moovRemaining === 0) this.walking = false;
        continue;
      }

      const pos = start + i;
      if (pos < this.nextBoxAt) {
        i += Math.min(this.nextBoxAt - pos, buf.length - i);
        continue;
      }

      const need = this.boxHeader.length < 8 ? 8 : 16;
      const take = Math.min(need - this.boxHeader.length, buf.length - i);
      this.boxHeader = Buffer.concat([this.boxHeader, buf.subarray(i, i + take)]);
      i += take;
      if (this.boxHeader.length < need) continue;

      let size = this.boxHeader.readUInt32BE(0);
      if (size === 1) {
        if (this.boxHeader.length < 16) continue;
        size = this.boxHeader.readUInt32BE(8) * 0x100000000 + this.boxHeader.readUInt32BE(12);
      }
      const header = this.boxHeader;
      const type = header.toString('latin1', 4, 8);
      const boxStart = start + i - header.length;
      this.boxHeader = Buffer.alloc(0);

      if (size === 0 || size < header.length) {
        // Runs to the end of the file, or is not a box: nothing after it can be walked
        this.walking = false;
      } else if (type === 'moov') {
        if (size > this.maxMoovBytes) {
          this.walking = false;
        } else {
          this.moov = [header];
          this.moovRemaining = size - header.length;
          if (this.moovRemaining === 0) this.walking = false;
        }
      } else {
        this.nextBoxAt = boxStart + size;
      }
    }
  }
}
