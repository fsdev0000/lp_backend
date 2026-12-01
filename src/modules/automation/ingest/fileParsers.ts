import zlib from 'zlib';

const MB = 1024 * 1024;

export interface ZipReadLimits {
  /** Only entries this returns true for are inflated; the rest are skipped. */
  only?: (entryName: string) => boolean;
  maxEntries?: number;
  maxEntryBytes?: number;
  maxTotalBytes?: number;
}

/**
 * Zero-dependency ZIP entry reader using Node's built-in zlib.
 * Used to parse .docx (Word) and .xlsx (Excel) files without native binary dependencies.
 * Inflated output is capped per entry and in total, so a zip bomb throws instead of filling memory.
 */
export function readZipEntries(buf: Buffer, limits: ZipReadLimits = {}): Record<string, Buffer> {
  const maxEntries = limits.maxEntries ?? 2000;
  const maxEntryBytes = limits.maxEntryBytes ?? 64 * MB;
  const maxTotalBytes = limits.maxTotalBytes ?? 256 * MB;

  const entries: Record<string, Buffer> = {};
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid ZIP archive (EOCD signature not found)');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (totalEntries > maxEntries) {
    throw new Error(`ZIP archive has too many entries (${totalEntries}, limit ${maxEntries})`);
  }

  let totalBytes = 0;
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) break;
    const compression = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const fileNameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const fileName = buf.subarray(pos + 46, pos + 46 + fileNameLen).toString('utf8');
    pos += 46 + fileNameLen + extraLen + commentLen;

    if (limits.only && !limits.only(fileName)) continue;
    if (compression !== 0 && compression !== 8) {
      throw new Error(`ZIP entry "${fileName}" uses unsupported compression method ${compression}`);
    }
    const remaining = Math.min(maxEntryBytes, maxTotalBytes - totalBytes);
    if (uncompressedSize > remaining || compressedSize > buf.length || localHeaderOffset + 30 > buf.length) {
      throw new Error(`ZIP entry "${fileName}" is too large or malformed`);
    }

    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const rawData = buf.subarray(dataStart, dataStart + compressedSize);
    // maxOutputLength makes inflate throw once the real output passes the cap, whatever the header claims
    const content =
      compression === 0 ? rawData : zlib.inflateRawSync(rawData, { maxOutputLength: Math.max(remaining, 1) });
    if (content.length > remaining) {
      throw new Error(`ZIP entry "${fileName}" is too large`);
    }
    totalBytes += content.length;
    entries[fileName] = content;
  }

  return entries;
}

export function decodeXmlEntities(str: string): string {
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9A-Fa-f]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&');
}

const MAX_DOCX_FILE_BYTES = 25 * MB;
const MAX_DOCX_XML_BYTES = 16 * MB;

/**
 * Extracts plain text from a .docx buffer (Plan Section 4 Rule 6).
 * Preserves paragraph breaks, inline line breaks (<w:br/>), and tabs.
 */
export function extractDocxText(buf: Buffer): string {
  if (buf.length > MAX_DOCX_FILE_BYTES) {
    throw new Error(
      `.docx file is too large (${(buf.length / MB).toFixed(1)} MB, limit ${MAX_DOCX_FILE_BYTES / MB} MB)`
    );
  }
  if (buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50) {
    throw new Error('Invalid .docx file: not a ZIP archive');
  }
  const entries = readZipEntries(buf, {
    only: (name) => name === 'word/document.xml',
    maxEntries: 1000,
    maxEntryBytes: MAX_DOCX_XML_BYTES,
    maxTotalBytes: MAX_DOCX_XML_BYTES,
  });
  const docXmlBuf = entries['word/document.xml'];
  if (!docXmlBuf) {
    throw new Error('Invalid .docx file: word/document.xml is missing');
  }
  const docXml = docXmlBuf.toString('utf8');
  const pMatches = docXml.match(/<w:p[\s>][\s\S]*?<\/w:p>/g) || [];
  const paragraphs: string[] = [];

  for (const p of pMatches) {
    const tokens =
      p.match(/<w:t(?:\s[^>]*)?>[\s\S]*?<\/w:t>|<w:br\s*\/?>|<w:tab\s*\/?>/g) || [];
    let pText = '';
    for (const tok of tokens) {
      if (tok.startsWith('<w:br')) {
        pText += '\n';
      } else if (tok.startsWith('<w:tab')) {
        pText += '\t';
      } else {
        const inner = tok.replace(/^<w:t(?:\s[^>]*)?>/, '').replace(/<\/w:t>$/, '');
        pText += decodeXmlEntities(inner);
      }
    }
    if (pText.trim().length > 0) {
      paragraphs.push(pText.trim());
    }
  }

  return paragraphs.join('\n\n');
}

export interface ParsedXlsxSheet {
  name: string;
  rows: Array<{
    rowNumber: number;
    cells: Array<string | number | null>;
  }>;
}

function colLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

/**
 * Parses an .xlsx buffer into sheets and unformatted cell rows (Plan Section 6 Flow 1 Step 1-2).
 */
export function parseXlsxBuffer(buf: Buffer): ParsedXlsxSheet[] {
  const entries = readZipEntries(buf, {
    only: (name) =>
      name === 'xl/workbook.xml' ||
      name === 'xl/_rels/workbook.xml.rels' ||
      name === 'xl/sharedStrings.xml' ||
      /^xl\/worksheets\/[^/]+\.xml$/.test(name),
    maxEntries: 5000,
  });
  const sharedStrings: string[] = [];

  if (entries['xl/sharedStrings.xml']) {
    const ssXml = entries['xl/sharedStrings.xml'].toString('utf8');
    const siMatches = ssXml.match(/<si[\s>][\s\S]*?<\/si>/g) || [];
    for (const si of siMatches) {
      const tMatches = si.match(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g) || [];
      const text = tMatches
        .map((t) => decodeXmlEntities(t.replace(/^<t(?:\s[^>]*)?>/, '').replace(/<\/t>$/, '')))
        .join('');
      sharedStrings.push(text);
    }
  }

  const wbXml = entries['xl/workbook.xml']?.toString('utf8') || '';
  const relsXml = entries['xl/_rels/workbook.xml.rels']?.toString('utf8') || '';

  const relMap: Record<string, string> = {};
  for (const m of relsXml.matchAll(/<Relationship[^>]+Id="([^"]+)"[^>]+Target="([^"]+)"/g)) {
    relMap[m[1]] = m[2].replace(/^\//, '');
  }
  // Handle reversed attribute order (Target before Id)
  for (const m of relsXml.matchAll(/<Relationship[^>]+Target="([^"]+)"[^>]+Id="([^"]+)"/g)) {
    relMap[m[2]] = m[1].replace(/^\//, '');
  }

  const sheets: ParsedXlsxSheet[] = [];
  for (const m of wbXml.matchAll(/<sheet\s+([^>]+)\/?>/g)) {
    const attrs = m[1];
    const nameMatch = attrs.match(/\bname="([^"]+)"/);
    const rIdMatch = attrs.match(/\br:id="([^"]+)"/);
    if (!nameMatch || !rIdMatch) continue;
    const sheetName = decodeXmlEntities(nameMatch[1]);
    const target = relMap[rIdMatch[1]];
    if (!target) continue;
    const fullPath = target.startsWith('xl/') ? target : `xl/${target}`;
    const sheetBuf = entries[fullPath];
    if (!sheetBuf) continue;

    const xml = sheetBuf.toString('utf8');
    const parsedRows: ParsedXlsxSheet['rows'] = [];

    // An element is either self-closing (`<c r="A1"/>`, `<row r="5"/>`) or has a body. Matching the two forms
    // separately keeps a nested self-closing tag such as a shared formula `<f t="shared" si="0"/>` from ending
    // the cell before its `<v>` value (B125).
    for (const rowMatch of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const rAttr = rowMatch[1].match(/\br="(\d+)"/);
      const rowNumber = rAttr ? Number(rAttr[1]) : parsedRows.length + 1;
      const cells: Array<string | number | null> = [];
      const rowBody = rowMatch[2] || '';

      for (const cellMatch of rowBody.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const cAttrs = cellMatch[1];
        const cBody = cellMatch[2] || '';
        const refMatch = cAttrs.match(/\br="([A-Z]+)\d+"/);
        const colIdx = refMatch ? colLettersToIndex(refMatch[1]) : cells.length;
        const typeMatch = cAttrs.match(/\bt="([^"]+)"/);
        const cellType = typeMatch ? typeMatch[1] : 'n';
        const vMatch = cBody.match(/<v>([\s\S]*?)<\/v>/);
        const isMatch = cBody.match(/<is>[\s\S]*?<\/is>/);

        let val: string | number | null = null;
        if (cellType === 's' && vMatch) {
          val = sharedStrings[Number(vMatch[1])] ?? '';
        } else if (cellType === 'inlineStr' && isMatch) {
          const tMatches = isMatch[0].match(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g) || [];
          val = tMatches
            .map((t) =>
              decodeXmlEntities(t.replace(/^<t(?:\s[^>]*)?>/, '').replace(/<\/t>$/, ''))
            )
            .join('');
        } else if (cellType === 'str' && vMatch) {
          val = decodeXmlEntities(vMatch[1]);
        } else if (vMatch) {
          const raw = decodeXmlEntities(vMatch[1]).trim();
          const num = Number(raw);
          val = Number.isFinite(num) && raw !== '' ? num : raw;
        }
        cells[colIdx] = val;
      }

      parsedRows.push({ rowNumber, cells });
    }

    sheets.push({ name: sheetName, rows: parsedRows });
  }

  return sheets;
}

export interface MediaProbeResult {
  width?: number;
  height?: number;
  durationSec?: number;
  container?: string;
  valid: boolean;
  invalidReason?: string;
}

/**
 * Lists the ISO BMFF (MP4/MOV) boxes between `start` and `end`, one level deep.
 */
function listIsoBoxes(
  buf: Buffer,
  start: number,
  end: number
): Array<{ type: string; bodyStart: number; end: number }> {
  const boxes: Array<{ type: string; bodyStart: number; end: number }> = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      size = buf.readUInt32BE(pos + 8) * 0x100000000 + buf.readUInt32BE(pos + 12);
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize) break;
    boxes.push({ type, bodyStart: pos + headerSize, end: Math.min(pos + size, end) });
    pos += size;
  }
  return boxes;
}

/**
 * Lightweight binary header prober for PNG, JPEG, and MP4/MOV (`mvhd`/`tkhd` atoms),
 * plus platform constraint validation (Edge Case #14).
 */
export function probeMediaBuffer(
  buf: Buffer,
  mimeType: string,
  fileName: string
): MediaProbeResult {
  const lowerMime = (mimeType || '').toLowerCase();
  const lowerName = (fileName || '').toLowerCase();

  // 1. PNG header check
  if (lowerMime.includes('png') || lowerName.endsWith('.png')) {
    if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      return { width, height, container: 'png', valid: true };
    }
    return { container: 'png', valid: true };
  }

  // 2. JPEG SOF0/SOF2 header check
  if (
    lowerMime.includes('jpeg') ||
    lowerMime.includes('jpg') ||
    lowerName.endsWith('.jpg') ||
    lowerName.endsWith('.jpeg')
  ) {
    if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < buf.length) {
        if (buf[offset] !== 0xff) {
          offset++;
          continue;
        }
        const marker = buf[offset + 1];
        if (
          marker === 0xc0 ||
          marker === 0xc1 ||
          marker === 0xc2 ||
          marker === 0xc3
        ) {
          const height = buf.readUInt16BE(offset + 5);
          const width = buf.readUInt16BE(offset + 7);
          return { width, height, container: 'jpeg', valid: true };
        }
        if (marker === 0xd9 || marker === 0xda) break;
        const segLen = buf.readUInt16BE(offset + 2);
        if (segLen < 2) break;
        offset += 2 + segLen;
      }
    }
    return { container: 'jpeg', valid: true };
  }

  // 3. MP4 / MOV ISO BMFF atom scanner for mvhd (duration) and tkhd (width/height)
  if (
    lowerMime.startsWith('video/') ||
    lowerName.endsWith('.mp4') ||
    lowerName.endsWith('.mov')
  ) {
    const container = lowerName.endsWith('.mov') ? 'mov' : 'mp4';
    let durationSec: number | undefined;
    let width: number | undefined;
    let height: number | undefined;

    // Walk the box tree (moov > mvhd, moov > trak > tkhd) instead of trusting the first "mvhd" bytes anywhere
    // in the file, which can sit inside the media data (B136).
    const moov = listIsoBoxes(buf, 0, buf.length).find((b) => b.type === 'moov');
    for (const box of moov ? listIsoBoxes(buf, moov.bodyStart, moov.end) : []) {
      const p = box.bodyStart;
      if (box.type === 'mvhd' && durationSec === undefined) {
        const version = buf[p];
        if (version === 0 && p + 20 <= box.end) {
          const timescale = buf.readUInt32BE(p + 12);
          const duration = buf.readUInt32BE(p + 16);
          if (timescale > 0) durationSec = Number((duration / timescale).toFixed(2));
        } else if (version === 1 && p + 32 <= box.end) {
          const timescale = buf.readUInt32BE(p + 20);
          const duration = buf.readUInt32BE(p + 24) * 0x100000000 + buf.readUInt32BE(p + 28);
          if (timescale > 0) durationSec = Number((duration / timescale).toFixed(2));
        }
      } else if (box.type === 'trak' && width === undefined) {
        const tkhd = listIsoBoxes(buf, box.bodyStart, box.end).find((b) => b.type === 'tkhd');
        if (!tkhd) continue;
        const dimsOffset = tkhd.bodyStart + (buf[tkhd.bodyStart] === 1 ? 88 : 76);
        if (dimsOffset + 8 <= tkhd.end) {
          const w = buf.readUInt32BE(dimsOffset) >>> 16;
          const h = buf.readUInt32BE(dimsOffset + 4) >>> 16;
          // Audio tracks have 0x0; the first track with a size is the video track
          if (w > 0 && h > 0) {
            width = w;
            height = h;
          }
        }
      }
    }

    return {
      width,
      height,
      durationSec,
      container,
      valid: true,
    };
  }

  return { valid: true };
}

/**
 * Validates media metadata (size, duration, dimensions, mimeType) against platform rules (Edge Case #14).
 */
export function validateMediaForPlatform(params: {
  platform: string;
  mimeType: string;
  fileName: string;
  sizeBytes: number;
  width?: number | null;
  height?: number | null;
  durationSec?: number | null;
}): { valid: boolean; invalidReason?: string } {
  const { platform, mimeType, fileName, sizeBytes, width, height, durationSec } = params;
  const lowerMime = (mimeType || '').toLowerCase();
  const lowerName = (fileName || '').toLowerCase();
  const isVideo =
    lowerMime.startsWith('video/') ||
    lowerName.endsWith('.mp4') ||
    lowerName.endsWith('.mov');
  const isImage =
    lowerMime.startsWith('image/') ||
    lowerName.endsWith('.jpg') ||
    lowerName.endsWith('.jpeg') ||
    lowerName.endsWith('.png') ||
    lowerName.endsWith('.webp');

  if (!isVideo && !isImage) {
    return {
      valid: false,
      invalidReason: `Unsupported media MIME type "${mimeType}" for file "${fileName}"`,
    };
  }

  const GB = 1024 * MB;
  const aspect = width && height && width > 0 && height > 0 ? width / height : null;

  if (platform === 'INSTAGRAM') {
    // Meta's content publishing API takes JPEG images only, with an aspect ratio from 4:5 to 1.91:1
    const isJpeg =
      lowerMime === 'image/jpeg' ||
      lowerMime === 'image/jpg' ||
      lowerName.endsWith('.jpg') ||
      lowerName.endsWith('.jpeg');
    if (isImage && !isJpeg) {
      return {
        valid: false,
        invalidReason: `Instagram only accepts JPEG images, got "${fileName}"`,
      };
    }
    if (isImage && aspect !== null && (aspect < 0.8 - 0.005 || aspect > 1.91 + 0.005)) {
      return {
        valid: false,
        invalidReason: `Instagram image aspect ratio ${width}x${height} is outside 4:5 to 1.91:1`,
      };
    }
    if (isImage && sizeBytes > 8 * MB) {
      return {
        valid: false,
        invalidReason: `Instagram image exceeds 8 MB limit (${(sizeBytes / MB).toFixed(1)} MB)`,
      };
    }
    if (isVideo) {
      if (sizeBytes > 1 * GB) {
        return {
          valid: false,
          invalidReason: `Instagram video exceeds 1 GB limit`,
        };
      }
      if (durationSec != null && (durationSec < 3 || durationSec > 900)) {
        return {
          valid: false,
          invalidReason: `Instagram Reel duration (${durationSec}s) must be between 3s and 900s`,
        };
      }
    }
  } else if (platform === 'TIKTOK') {
    if (!isVideo) {
      return {
        valid: false,
        invalidReason: `TikTok requires a video (.mp4/.mov), got "${mimeType}"`,
      };
    }
    if (sizeBytes > 4 * GB) {
      return {
        valid: false,
        invalidReason: `TikTok video exceeds 4 GB limit`,
      };
    }
    if (durationSec != null && (durationSec < 1 || durationSec > 600)) {
      return {
        valid: false,
        invalidReason: `TikTok video duration (${durationSec}s) must be between 1s and 600s`,
      };
    }
    if (
      width != null &&
      height != null &&
      width > 0 &&
      height > 0 &&
      (Math.min(width, height) < 360 || Math.max(width, height) > 4096)
    ) {
      return {
        valid: false,
        invalidReason: `TikTok video size ${width}x${height} must be between 360 and 4096 pixels per side`,
      };
    }
  } else if (platform === 'LINKEDIN') {
    if (isImage && sizeBytes > 10 * MB) {
      return {
        valid: false,
        invalidReason: `LinkedIn image exceeds 10 MB limit (${(sizeBytes / MB).toFixed(1)} MB)`,
      };
    }
    if (isVideo) {
      if (sizeBytes > 5 * GB) {
        return {
          valid: false,
          invalidReason: `LinkedIn video exceeds 5 GB limit`,
        };
      }
      if (durationSec != null && (durationSec < 3 || durationSec > 900)) {
        return {
          valid: false,
          invalidReason: `LinkedIn video duration (${durationSec}s) must be between 3s and 900s`,
        };
      }
      if (aspect !== null && (aspect < 1 / 2.4 - 0.005 || aspect > 2.4 + 0.005)) {
        return {
          valid: false,
          invalidReason: `LinkedIn video aspect ratio ${width}x${height} is outside 1:2.4 to 2.4:1`,
        };
      }
    }
  } else if (platform === 'YOUTUBE') {
    if (!isVideo) {
      return {
        valid: false,
        invalidReason: `YouTube main asset must be a video, got "${mimeType}"`,
      };
    }
  }

  if (width != null && height != null && (width <= 0 || height <= 0)) {
    return {
      valid: false,
      invalidReason: `Invalid media dimensions (${width}x${height})`,
    };
  }

  return { valid: true };
}

