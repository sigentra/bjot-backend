# Textbooks

Admins manage textbooks at `/textbooks` in the admin portal: choose an active
subject, add a title and optional description, then upload a PDF (up to 50 MB).
Uploads can be published immediately or saved as drafts. Admins can open,
publish, unpublish, and remove textbooks. Multiple textbooks can belong to a subject.

Students open Textbooks from the dashboard or navigation. The backend checks
the current account, subscription expiry, and subject assignments on every list
and reader/page request. Only active Pro and Pro Max students can access published,
completed uploads for their assigned active subjects. Regular, Lite, expired,
inactive, and legacy premium accounts without an explicit Pro tier cannot access them.

## Deployment

1. Use Node.js 22.13 or newer (Node 24 is supported). Install backend dependencies,
   including `pdfjs-dist`, `@napi-rs/canvas`, and its platform binary. Keep PDF.js's
   `standard_fonts`, `cmaps`, `wasm`, and worker files in the server bundle.
   Then run `npx prisma generate` and
   `npx prisma migrate deploy` against the intended deployment database.
2. Create a **separate private R2 bucket**. Keep its public development URL
   (`r2.dev`) disabled and do not attach a public custom domain. Do not reuse the
   existing public CMS media bucket.
3. Set these variables on the **backend**:
   - `R2_ACCOUNT_ID`
   - `R2_ACCESS_KEY_ID`
   - `R2_SECRET_ACCESS_KEY` (credentials need object read/write/delete access to the textbook bucket)
   - `R2_TEXTBOOK_BUCKET_NAME` (must differ from `R2_BUCKET_NAME`, if set)
   - `R2_JURISDICTION` (optional: `default`, `us`, `eu`, or `fedramp`)
   - The existing `DATABASE_URL`, `DIRECT_URL`, and `JWT_SECRET`.
4. Configure bucket CORS with the admin portal's exact origins. For example,
   replace the example origin below with the deployed admin URL (include the local
   admin origin only for development):

   ```json
   [{
     "AllowedOrigins": ["https://admin.example.com"],
     "AllowedMethods": ["PUT"],
     "AllowedHeaders": ["Content-Type", "Content-Length"],
     "ExposeHeaders": ["ETag"],
     "MaxAgeSeconds": 3600
   }]
   ```

5. Deploy the backend and both portals. Their existing server-side `BACKEND_URL`
   must include the backend's `/api` prefix. Neither portal needs R2 credentials.

Files upload directly from the admin browser to R2 using a five-minute signed PUT
URL bound to PDF content type and declared size. Completion verifies stored size,
MIME type, and the `%PDF-` header before publication. Files do not pass through
Next.js request bodies.

Students read at `/textbooks/:id` inside the student portal. The backend renders
individual pages to WebP. The student reader shows a continuous, scrollable book
with page navigation and zoom. It prioritizes the current page and the next five,
then prepares the remaining book in the background. A session keeps up to 64 MB of
compressed page images; only pages near the viewport have decoded canvases.
Prepared pages are reused when navigating back, so page changes do not clear the
whole reader or refetch an image each time. Large books evict distant images as
needed. Closing the reader cancels preloading and releases image URLs; nothing
is saved in local storage or shared between students. Access is rechecked every
minute while visible and when returning to the reader. Students receive neither
the original PDF nor an R2 URL. The old student
download endpoint is blocked, the student proxy cannot reach it or admin routes,
and the reader has no download/print controls. Its textbook content is hidden when
printing. Every page request rechecks subject and plan eligibility, including
cached pages; responses disable browser/CDN caching. The backend bounds PDF
render concurrency and caches at most one source PDF plus 16 MB of page images
for two minutes per server process. Rendering is on demand, so this reader change
does not require a new database migration or re-uploading existing textbooks.

Admin previews retain their signed GET URL valid for 60 seconds. Never publish
permanent object URLs. View-only delivery prevents direct PDF downloads through
the student app; screenshots and saving/reconstructing visible pages cannot be
fully prevented by a website.

See Cloudflare's [presigned URL documentation](https://developers.cloudflare.com/r2/api/s3/presigned-urls/)
and [CORS configuration](https://developers.cloudflare.com/r2/buckets/cors/).

Failed uploads are removed where possible; an incomplete record can be removed
from the admin library. Removing a subject cascades its database textbook records;
remove its textbooks through the portal first to also delete stored PDFs.

## API

Admin routes below require an admin bearer token:

| Method | `/api/textbooks` path | Purpose |
| --- | --- | --- |
| GET | `/admin/subjects` | Active upload subjects |
| GET | `/admin/books` | All textbooks and upload status |
| POST | `/admin/uploads` | Create draft and signed upload URL |
| POST | `/admin/books/:id/complete` | Verify PDF; set `isPublished` |
| PATCH | `/admin/books/:id` | Set `isPublished` |
| GET | `/admin/books/:id/download` | Preview a completed PDF |
| DELETE | `/admin/books/:id` | Delete PDF and record |

`POST /admin/uploads` accepts `subjectId`, `title`, `description` (optional),
`fileName`, `fileSize` (integer bytes), and `contentType: "application/pdf"`.
Complete and patch accept `{ "isPublished": true/false }`.

Student routes require a student bearer token and the access rules above:

| Method | `/api/textbooks` path | Purpose |
| --- | --- | --- |
| GET | `/books` | Eligible textbook metadata (no permanent file URL or object key) |
| GET | `/books/:id/reader` | Authorized title and page count |
| GET | `/books/:id/pages/:page` | Authorized rendered WebP page (not PDF bytes) |
| GET | `/books/:id/download` | Blocked with `DOWNLOAD_DISABLED` |

The portal API proxies allow only their respective routes. Student requests
cannot proxy administrator endpoints.

Run `node --test test/textbooks.test.js test/textbook-storage.test.js test/textbook-reader.test.js`
for HTTP authorization/CRUD tests, storage validation/signature tests, and actual
PDF-to-image rendering tests. These use test fixtures, not a live database or R2 bucket.
