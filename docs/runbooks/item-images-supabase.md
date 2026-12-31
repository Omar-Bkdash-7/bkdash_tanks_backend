# Item images on Supabase Storage

Item images are stored in a **private** Supabase Storage bucket. The inventory
service uploads, deletes and signs links with the server-only `service_role`
key. The Flutter apps never receive that key: they upload through
`POST /v1/items/images` and read short-lived signed URLs (one hour).

When `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are both set, the inventory
service uses Supabase Storage. If they are blank, it falls back to the existing
MinIO/S3 configuration. If neither is configured, uploads refuse with
`service_unavailable`.

Every new item requires an image. The staff form refuses a save without one,
and the API contract (`imageKey` on `POST /v1/items`) requires an item image
key.

## 1. Create a Supabase project (free tier)

1. Sign in at <https://supabase.com/dashboard> or create a free account.
2. Select **New project**.
3. Enter a project name (for example `bkdash-tanks`), a strong database
   password and a region near the factory.
4. Wait until the project finishes provisioning.
5. Check the current free-plan Storage limits and project inactivity rules in
   the Supabase dashboard. Each image accepted by Bkdash is at most 5 MiB
   (JPEG, PNG or WebP).

## 2. Create the private bucket

Create the bucket in the dashboard (recommended) or let the backend create it
on the first upload.

1. Open **Storage** in the project sidebar.
2. Select **New bucket**.
3. Bucket name: `bkdash-item-images` (or another name; put the same name in
   `SUPABASE_STORAGE_BUCKET`).
4. Keep **Public bucket** switched **OFF**. The bucket must stay private.
5. Optional: set a file size limit of `5 MiB` and restrict allowed MIME types
   to `image/jpeg`, `image/png`, `image/webp`.
6. Save.

If the bucket is missing, the backend creates it through the Storage API with
`public: false` on the first upload.

## 3. Copy the project URL and service key

1. Open **Project Settings** (the gear icon).
2. Open **Data API** (some dashboard versions show this under **API**) and
   copy the **Project URL**. It looks like
   `https://<project-ref>.supabase.co`. Do not copy the database connection
   string.
3. Open **API Keys**.
   - Copy the **`service_role`** secret key. On dashboards with the new key
     layout, open the **Legacy API keys** tab to reveal `service_role`.
   - If only the new key layout is available, create/copy a **secret** key
     (`sb_secret_...`). Never use the `anon` or `publishable` key here: it
     cannot manage a private bucket or sign uploads.
4. Treat this key as a server secret. Never put it in the Flutter app, a
   commit, a log line or a chat message.

## 4. Add the variables to `.env`

Edit the backend root `.env` (`bkdash_backend/.env`) for host-run services and
seed runs:

```dotenv
SUPABASE_URL=https://<project-ref>.supabase.co
SUPABASE_SERVICE_ROLE_KEY=<service_role or sb_secret key>
SUPABASE_STORAGE_BUCKET=bkdash-item-images
```

For the Compose `apps` stack, put the same three variables in
`deploy/compose/.env`; Compose forwards only these variables to the inventory
container and does not load the repository root `.env`. Leave `SUPABASE_URL`
and `SUPABASE_SERVICE_ROLE_KEY` blank to keep the MinIO fallback.

`SUPABASE_STORAGE_BUCKET` is optional and defaults to `bkdash-item-images`, but
it must match the bucket that already holds item image keys or existing links
stop resolving. The same three variables are listed in both `.env.example`
files.

Do not commit `.env`. For deployment, set these values through your secret
manager or Kubernetes/container environment, then restart the inventory
service. The storage adapter is built when the inventory service boots, so a
running process keeps the old configuration until it restarts.

In Kubernetes the inventory Deployment reads optional `SUPABASE_URL` and
`SUPABASE_SERVICE_ROLE_KEY` keys from the `bkdash-infra` Secret and sets
`SUPABASE_STORAGE_BUCKET=bkdash-item-images`. Because the refs are optional, a
cluster whose Secret carries only the MinIO keys keeps running on MinIO;
`deploy/k8s/overlays/dev/secrets.example.yaml` lists both keys blank. To switch
a cluster to Supabase, add non-empty values to `bkdash-infra` through your
secret manager (or `kubectl -n bkdash edit secret bkdash-infra`) and restart
the inventory Deployment. The `allow-inventory-supabase-egress` NetworkPolicy
allows inventory public HTTPS (443) for Supabase; keep it for Supabase-backed
clusters and remove it from MinIO-only clusters if desired.

## 5. Restart and verify

1. Restart the inventory service (and the gateway if it was stopped too).
2. In the staff app, open **Inventory → New item**.
3. Fill the item fields and try to create it without an image. The form shows
   **"Choose an image for the item."** and sends nothing.
4. Choose a JPEG, PNG or WebP image up to 5 MiB and create the item.
5. Check that the item is created and its image is visible in the list/form.
6. In the Supabase dashboard, open **Storage → `bkdash-item-images`** and
   confirm a new object exists under `items/`.
7. Optional API check:

   ```bash
   curl -X POST "$API_URL/v1/items/images" \
     -H "Authorization: Bearer $ACCESS_TOKEN" \
     -H "Idempotency-Key: image-check-001" \
     -H "Content-Type: application/json" \
     -d '{"contentType":"image/png","dataBase64":"<base64 image bytes>"}'
   ```

   A working setup returns `201` with `imageKey` (`items/...png`) and a signed
   `imageUrl` on the Supabase domain. Opening that URL downloads the image
   while the link is valid; the bucket itself stays private.

## Orphan sweep

The nightly `maintenance-inventory` orphan sweep (`--prune-item-images-hours`)
lists and deletes objects through the MinIO S3 API only; it does not call
Supabase. It can stay enabled for the MinIO fallback, but a Supabase-backed
deployment does not get automatic orphan pruning: replace/clear deletes the
old object best-effort, and any leftover upload must be removed in the
Supabase dashboard. Check **Storage → `bkdash-item-images`** against the
`image_key` values in `items` and `item_categories` when reclaiming quota.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Upload answers `503 service_unavailable` | Both `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are set in the inventory process environment (or the `bkdash-infra` Secret in Kubernetes), with no extra quotes or spaces, and the service was restarted. Check the `BkdashItemImageStorageFailures` alert's `not_configured` reason. |
| Upload fails with HTTP `403` | The key is an `anon`/`publishable` key, the key was copied incompletely, or the bucket is not owned by that project. Use the `service_role`/secret key. |
| Startup or upload says `invalid Supabase project URL` | Use the project URL only, for example `https://<ref>.supabase.co` (a trailing slash or `/storage/v1` is accepted). |
| Staff app shows **"Choose an image for the item."** | Pick a valid image before saving. Every item requires an image; removing an existing image also requires choosing a replacement. |
| Image link stops working after a while | Expected: links are signed for one hour. Reopen or refresh the screen to get a new link. |
| Free-plan quota reached | Check **Storage** usage in Supabase. Unreferenced uploads are harmless but still count toward quota and are not pruned by the MinIO-only maintenance sweep; remove unused objects in the dashboard if needed. |
