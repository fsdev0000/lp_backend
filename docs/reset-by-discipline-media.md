# Reset by Discipline — Video & Thumbnail Media Guide

This note explains where the 6 **Reset by Discipline** videos and thumbnails live in private Supabase Storage, their required encoding specifications, and how to replace an asset without code or database changes.

---

## 1. Storage Bucket & Folder Layout

- **Supabase Storage bucket:** `masterclass` (private bucket; configurable via `COURSES_STORAGE_BUCKET`, defaults to `masterclass`).
- **Folder prefix:** `reset_by_discipline/`
- **Authenticated listing endpoint:** `GET /api/v1/courses/reset-by-discipline/videos` (also mounted at `/api/courses/...`), requiring an active participant session (`lp_course_session` cookie or `Authorization: Bearer <token>`) and an active paid enrollment.
- **Private delivery:** Locked steps return `locked: true, videoUrl: null, thumbnailUrl: null`. Open steps return backend proxy URLs (`/api/v1/courses/reset-by-discipline/videos/:videoId/stream` and `/api/v1/courses/reset-by-discipline/videos/:videoId/thumbnail`), so **direct Supabase URLs are never exposed to the frontend**.

| Order | Step (`videoKey`) | Title | Duration | Private Video Object Key | Private Thumbnail Object Key |
|---|---|---|---|---|---|
| 1 | `orientation` | Orientation | `2:23` (`143`s) | `reset_by_discipline/WELCOME VIDEO.mp4` | `reset_by_discipline/thumbnails/Welcome.jpg` |
| 2 | `stage-1` | Stage 1 | `3:48` (`228`s) | `reset_by_discipline/STAGE-01.mp4` | `reset_by_discipline/thumbnails/Stage- 01.jpg` |
| 3 | `stage-2` | Stage 2 | `3:11` (`191`s) | `reset_by_discipline/STAGE-02.mp4` | `reset_by_discipline/thumbnails/Stage- 02.jpg` |
| 4 | `stage-3` | Stage 3 | `2:53` (`173`s) | `reset_by_discipline/STAGE-03.mp4` | `reset_by_discipline/thumbnails/Stage- 03.jpg` |
| 5 | `stage-4` | Stage 4 | `2:32` (`152`s) | `reset_by_discipline/STAGE-04.mp4` | `reset_by_discipline/thumbnails/Stage- 04.jpg` |
| 6 | `closing` | Closing | `2:19` (`139`s) | `reset_by_discipline/CLOSING VIDEO.mp4` | `reset_by_discipline/thumbnails/Ending.jpg` |

---

## 2. Media Encoding Specifications

1. **Videos (`.mp4`)**
   - Container: **MP4**
   - Video codec: **H.264** (`libx264`, `-pix_fmt yuv420p` for universal browser & iPhone Safari compatibility)
   - Audio codec: **AAC** (`aac`, stereo, 44.1kHz or 48kHz)
   - **`moov` atom at the start of the file (`faststart`):** required so playback starts immediately on desktop Chrome and iPhone Safari.

   Reference `ffmpeg` command:
   ```bash
   ffmpeg -i input.mov \
     -c:v libx264 -profile:v high -level 4.1 -pix_fmt yuv420p -preset slow -crf 20 \
     -c:a aac -b:a 128k -ar 48000 \
     -movflags +faststart \
     orientation.mp4
   ```

2. **Thumbnails (`.webp` or `.jpg`)**
   - Resolution: **1920×1080** (16:9)
   - Format: **WebP** (`.webp`) or **JPG** (`.jpg`)
   - Size: **under 200 KB** each

---

## 3. How to Replace a Video or Thumbnail

No code change, redeploy, or database edit is needed when replacing an existing step's video or thumbnail:

1. Prepare the new file meeting the specs in Section 2 (including `-movflags +faststart` at 3–5 Mbit/s 1080p for MP4s, or `1920x1080` `< 200 KB` for thumbnails).
2. Open **Supabase Dashboard → Storage → `masterclass` bucket**:
   - Videos live under **`reset_by_discipline/`**
   - Thumbnails live under **`reset_by_discipline/thumbnails/`**
3. Upload the new file using the **exact same filename** listed in the table above (e.g., `STAGE-01.mp4` in `reset_by_discipline/` or `Stage- 01.jpg` in `reset_by_discipline/thumbnails/`) and choose **Overwrite / Upsert** (or delete the old object first, then upload with the identical name).
4. **Effect:**
   - Media is streamed privately through the backend (`/api/v1/courses/reset-by-discipline/videos/:videoId/stream` and `/thumbnail`), never exposing Supabase URLs.
   - The backend caches session/authorization and upstream signed URLs in memory for ~60–90 seconds so HTTP Range seeking has minimal overhead, while step thumbnails use `Cache-Control: private, max-age=300`.
   - New uploads take effect once the short in-memory signed URL cache (up to 90s) expires or after server restart.
   - If the video duration changed significantly, update `durationSeconds` in `course_videos` via `PUT /api/v1/admin/courses/videos/:videoId`.
