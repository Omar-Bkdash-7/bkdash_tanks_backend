# Verification — review follow-ups beyond the execution plan

Branch: `feat/review-followups`, based on `main` (`c1baf7d`).

This file collects the improvements made after the original M0–M7 and P0
execution plan. Each row names the commit and the document that records the
behavior. The final section lists the gates run for the last follow-ups.

## Enhancements beyond the plan

| Area | Change | Commit | Documented in |
| --- | --- | --- | --- |
| Items contract | `GET /v1/items` page items are typed through the contract schema; the contract diff covers the page type; snapshot regenerated | `0c2c0ac` | `docs/api/openapi.md`, `docs/openapi/openapi.json` |
| Notification retention | Prune `SENT` and `FAILED` notification rows older than 90 days; never prune `QUEUED` or `SUPPRESSED` | `b72d7e0` | `docs/adr/072-m6-maintenance-jobs.md`, `docs/runbooks/data-retention.md` |
| Dead push tokens | Permanent FCM token errors disable the device row after the `FAILED` ledger entry; transient errors leave it enabled; the nightly sweep prunes rows disabled for 30 days | `7558a2f` | `docs/adr/072-m6-maintenance-jobs.md`, `docs/runbooks/data-retention.md`, `docs/design/11-notification.md`, `docs/tasks/verification/p0.7-verification.md` |
| Delivery alerts | `BkdashItemImageStorageFailures` and `BkdashPushSendFailures` warning alerts on the shared failure counters | `b92b854` | `docs/runbooks/alerting.md` |
| Orphan image sweep | `maintenance-inventory` deletes MinIO `items/` objects older than 24 hours that no `items.image_key` references; only that CronJob carries the MinIO credentials and network path | `adb59ad` | `docs/adr/072-m6-maintenance-jobs.md`, `docs/runbooks/data-retention.md` |
| Upload throttle | `POST /v1/items/images` has a stricter per-user `image-upload` throttler, 10 requests per minute by default | `b7ad554` | `docs/adr/016-gateway-rate-limiting-session-revocation.md` |
| MinIO port | MinIO Service and the media HTTPRoute expose the S3 API on port 9000; the console is not exposed in the cluster | `b3ff587` | `deploy/k8s/README.md` |
| Image backup reverted | The daily MinIO snapshot backup, CronJob, PVC, scripts, network policy and restore path were added and then removed. Final state: only PostgreSQL dumps and RabbitMQ definitions are backed up; MinIO item images have no backup | `0926ec3`, reverted by `21ce2f0` | `docs/runbooks/backup-restore.md`, `docs/adr/073-m6-backup-and-restore.md`, `docs/acceptance-checklist.md` |
| MinIO test container | Shared `startMinio` Testcontainers helper; used by the inventory item-image storage integration test and the gateway inventory-procurement e2e | `581f189` | `docs/design/16-libs.md` |
| Gateway controllers | Split `production.controller.ts` into equipment, BOM, production-run and fuel-usage controllers; moved `/me` schemas and state rules into `me.schemas.ts` and `me.rules.ts`; added `checkedAgainstMessage()`; reused `actorOf()`; derived copied query and body schemas. The non-gateway app controllers were inspected and left unchanged (all are the same `AppController` returning `Hello World!`) | `2ae6ad4` | this file |
| Contract generator guard | Kept production request-body schemas in their controller files so the OpenAPI scanner resolves them; restored the five historical inline bodies so the route and schema shapes in `docs/openapi/openapi.json` did not change | `be60ff5` | `docs/api/openapi.md`, `docs/openapi/openapi.json` |

## Final gates run

| gate | command | result |
| --- | --- | --- |
| OpenAPI generation | `OPENAPI_OUT=docs/openapi/openapi.json npx vitest run --config ./vitest.config.e2e.ts apps/gateway/test/openapi.generate.e2e-spec.ts` (Git Bash) | pass; 154/154 operations declare `x-permission` and the failure envelope; 154 response models documented; 67 request models documented; 0 skipped; 99 named models written |
| Contract snapshot | `git diff --exit-code -- docs/openapi/openapi.json` | pass, exit 0; snapshot unchanged |
| Typecheck | `npm run typecheck` | pass, exit 0 |
| Lint | `npm run lint` | pass, 0 warnings and 0 errors on 574 files |
| Gateway unit tests | `npx vitest run apps/gateway/src` | pass; 25 files, 216 tests |
| Commit | `be60ff5` | 8 files changed |

The OpenAPI generator ran through Git Bash because `npm run openapi:check`
passes `OPENAPI_OUT=...` inline, which `cmd.exe` on Windows does not accept.

## Documentation checked and updated

- `docs/api/openapi.md` — refreshed the operation, request-body and component
  counts; documented that request-body schemas must be contract exports or
  module-level constants in their controller file, and that five existing
  inline-body routes keep their frozen shape.
- `docs/acceptance-checklist.md` — refreshed the public-operation count to 6 of
  154 (the five auth routes and `GET /v1/config`); added an open item for the
  missing MinIO item-image backup.
- `docs/adr/README.md` — added the missing ADR-088 row.
- `docs/adr/073-m6-backup-and-restore.md` — recorded that MinIO item images are
  outside the backup scope after the revert.
- `docs/runbooks/backup-restore.md` — listed the databases and RabbitMQ
  definitions as the complete backup scope and described the MinIO item-image
  gap.
- `deploy/k8s/README.md` — added MinIO to the infrastructure list, layout and
  persisted-data statement; noted that item images are not backed up.
- `docs/design/16-libs.md` — listed the `startMinio` and `startMailpit`
  Testcontainers helpers.
- `docs/design/11-notification.md` — recorded permanent-token disabling and the
  notification/device retention sweeps.
- This file — added this summary of the enhancements beyond the original plan.

## Not checked

- The full unit suite, build, integration suite and all e2e suites were not
  rerun after the final contract-schema fix; the gateway unit suite and the
  contract generator were the focused checks for that change.
- The `startMinio` integration and e2e tests were not rerun in this final
  check.
- No Kubernetes apply, kustomize render or cluster smoke was run for the
  documentation changes; the MinIO and backup manifest statements were checked
  against the files in `deploy/k8s/base/minio/`, `deploy/k8s/base/postgres/`
  and `scripts/ops/`.
- The five routes with historical inline request bodies remain without a
  documented OpenAPI request body; changing that needs a contract review.
