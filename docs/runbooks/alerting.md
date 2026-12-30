# Alerting — Prometheus rules, Alertmanager and the staging smoke

The dashboards in `deploy/k8s/base/observability` are for diagnosis. This
runbook covers the active alert route that pages someone (task 1.9): Prometheus
evaluates the rules in `alert-rules.yaml` and sends firing alerts to
Alertmanager, which POSTs them to a webhook.

## What runs where

| Piece | File | Purpose |
| --- | --- | --- |
| Alert rules | `deploy/k8s/base/observability/alert-rules.yaml` | Evaluated every 15 s by Prometheus |
| Prometheus wiring | `deploy/k8s/base/observability/prometheus.yaml` | Loads `rule_files` and sends to `alertmanager:9093` |
| Alertmanager | `deploy/k8s/base/observability/alertmanager.yaml` | Groups alerts and POSTs JSON to `ALERT_WEBHOOK_URL` |
| Staging smoke CI | `.github/workflows/staging-smoke.yml` | Nightly HTTPS walk of the deployed staging stage |
| Reset watchdog | `scripts/check-staging-reset.mjs` | Hourly job; POSTs to `STAGING_ALERT_WEBHOOK_URL` on staging reset failure |

## Alert rules

| Alert | Condition | For | Severity |
| --- | --- | --- | --- |
| `BkdashServiceDown` | Prometheus `up == 0` | 2m | critical |
| `BkdashHigh5xxRatio` | service 5xx ratio > 5% | 5m | critical |
| `BkdashOutboxLag` | oldest unpublished outbox row > 300 s | 5m | critical |
| `BkdashDlqNotEmpty` | any `*.dlq` queue has messages | 5m | warning |
| `BkdashItemImageStorageFailures` | any image put/sign/delete failure in the last 10m | 2m | warning |
| `BkdashPushSendFailures` | any push provider failure in the last 10m | 2m | warning |

The DLQ alert links to `docs/runbooks/dlq.md`: do not replay until the cause is
understood.

The delivery alerts come from two counters in the shared registry
(`bkdash_item_image_storage_failures_total` and
`bkdash_push_send_failures_total`). A `not_configured` image failure means the
inventory pod has neither the Supabase pair (`SUPABASE_URL` /
`SUPABASE_SERVICE_ROLE_KEY`) nor the MinIO triple (`MINIO_ENDPOINT` /
`MINIO_ACCESS_KEY` / `MINIO_SECRET_KEY`); an `error` failure points at the
active object store's availability or credentials (Supabase when configured,
otherwise MinIO). A `permanent_token` push failure is expected for uninstalled apps
and disables that device row; a rising `provider_error` rate points at Firebase
credentials or availability. Both alerts are warnings because the user-facing
request or email still succeeds without the image or push.

## Configure the webhook

The webhook URL is a credential, so it is **not** in the repository. Create the
optional Secret in the observability namespace (`bkdash` by default):

```bash
kubectl -n bkdash create secret generic bkdash-alerts \
  --from-literal=ALERT_WEBHOOK_URL='https://hooks.slack.com/services/...'
```

The payload is a generic JSON object with a Slack-compatible `text` field:

```json
{"receiver":"webhook","status":"firing","alerts":[...]}
```

A Slack incoming webhook, Mattermost incoming webhook, or a small relay that
forwards to email/phone accepts that shape. For a provider that needs a
different body, put a relay in front and point `ALERT_WEBHOOK_URL` at it.

If the Secret is missing, Alertmanager still starts with an `unconfigured`
receiver, logs a warning, and keeps firing alerts visible in its UI. That is
not a substitute for the route: configure `bkdash-alerts` on every stage that
Prometheus runs on.

Apply or re-apply the stack (it is opt-in because it uses about 500 MiB):

```bash
kubectl apply -k deploy/k8s/base/observability
kubectl -n bkdash rollout status deploy/prometheus deploy/alertmanager
```

Check the route:

```bash
kubectl -n bkdash port-forward svc/alertmanager 9093:9093
# in another shell
curl -s http://localhost:9093/api/v2/status
curl -s http://localhost:9093/api/v2/alerts
```

The first `curl` shows the active config (the rendered webhook URL is
redacted in the status output) and the second lists incoming alerts. Prometheus
`/alerts` on port 9090 shows the rule state before Alertmanager receives it.

## Staging uptime and smoke

`.github/workflows/staging-smoke.yml` runs `scripts/smoke-staging.sh` nightly at
02:45 UTC, after the staging reset, and on `workflow_dispatch`. Configure these
repository secrets to enable it:

- `STAGING_BASE_URL` (the stage's HTTPS origin)
- `STAGING_MAILBOX_URL` or `STAGING_OTP_SUPPORT_URL`
- the ten account emails: `ADMIN_EMAIL`, `SALES_EMAIL`, `WAREHOUSE_EMAIL`,
  `PRODUCTION_EMAIL`, `HR_EMAIL`, `FINANCE_EMAIL`, `PENDING_CUSTOMER_EMAIL`,
  `ACTIVE_CUSTOMER_EMAIL`, `BLOCKED_CUSTOMER_EMAIL`, `DISPOSABLE_EMAIL`
- optional `STAGING_MAILBOX_TOKEN`, `STAGING_INSECURE_TLS` (variable)
- optional `STAGING_ALERT_WEBHOOK_URL` for the failure notification

Without `STAGING_BASE_URL` the job prints a notice and skips, so a repository
without staging does not turn red. A failing run posts `[bkdash staging] smoke
failed: <run url>` to `STAGING_ALERT_WEBHOOK_URL` when that secret is set.

The reset watchdog (`staging-reset-watchdog` CronJob) remains the hourly check
for the reset itself and uses `STAGING_ALERT_WEBHOOK_URL` from `bkdash-infra`
(see `docs/runbooks/staging.md`).
