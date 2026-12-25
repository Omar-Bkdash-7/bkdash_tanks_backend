# ADR 075 — HTTPS on the Gateway, a redirect, and traffic policies

- Status: accepted
- Date: 2026-11-23
- Milestone: M6.7 (docs/tasks/m6.md)

## Context

The platform's only entry point was a plain HTTP listener on port 80. Nothing
in the cluster issued a certificate, there was no redirect, and the Gateway
carried no traffic policy at all: no request timeout of its own, no body limit,
no retries, no security headers.

## Decision

1. **cert-manager with a self-signed Issuer.** The control plane is cluster
   infrastructure, installed by `scripts/k8s-up.sh` from the pinned official
   manifest (`CERT_MANAGER_VERSION`, v1.21.3), the same way Envoy Gateway is
   installed with Helm. The platform's objects are an `Issuer`
   (`bkdash-selfsigned`) and a `Certificate` for `bkdash.localtest.me` and
   `localhost`, written into the Secret `bkdash-tls` the HTTPS listener reads.

   Self-signed, not ACME: a challenge needs a public name resolving to this
   laptop, and Let's Encrypt would rate-limit a disposable cluster. A stage with
   a real name changes the Issuer, not the listener.

2. **A second listener on 8443, published like the first.** The Gateway gets an
   HTTPS listener on 8443 with `tls.mode: Terminate`; the EnvoyProxy patch pins
   the generated service's second port to `nodePort: 8443`, and
   `kind-config.yaml` maps host 8443 to it. `https://bkdash.localtest.me:8443`
   therefore reaches Envoy from the laptop, which is what the milestone's check
   asks for.

   That mapping only exists at cluster creation, so an existing cluster has to
   be recreated once (`npm run k8s:down && npm run k8s:up`). The dev cluster is
   disposable by design; the README says so for port 80 already, and now for
   8443.

3. **The redirect is scoped by hostname.** Gateway API has no listener-level
   redirect, so `bkdash-https-redirect` is a route on the HTTP listener with
   `hostnames: [bkdash.localtest.me]` that answers 308 to the HTTPS URL. Every
   other host — `localhost` above all — keeps plain HTTP and the existing route,
   because the smoke scripts and the k6 profile have addressed
   `http://localhost:8080` since M1. Redirecting every host would have been
   stricter and would have broken every script in the repository; the split is
   explicit and documented instead of silent.

   308 rather than 301: it preserves the method and body for a client that
   follows it.

4. **Retries exist only on the GET/HEAD rule.** The HTTPRoute is split into a
   `read` rule (GET, HEAD) and a `write` rule (everything else, POST included),
   and `BackendTrafficPolicy/bkdash-read-retry` targets the `read` rule by name
   (`sectionName`). The write rule has no retry policy, so a failed write is
   returned to the client, never replayed by the proxy. Envoy has no "retry
   unless POST" switch; splitting the rule is the honest way to say it, and the
   live Envoy config dump shows `retry_policy` on the two read routes and
   `null` on the write route.

5. **Timeouts and a body limit on the Gateway.** `BackendTrafficPolicy/bkdash`
   sets a 30-second request timeout and `requestBuffer` of 8Mi in
   `BufferAndLimit` mode, which makes the limit an actual maximum body size: a
   larger request is answered 413 instead of being buffered without bound (the
   ceiling covers base64 image uploads; the gateway itself caps every other
   route far lower). The same 30-second timeout is repeated on the read-retry
   policy because a rule-level policy replaces the route action's settings for
   that rule — the dump showed the GET routes falling back to Envoy's
   15-second default until it was added.

6. **Security headers on both rules.** HSTS, `nosniff`, frame denial and
   `no-referrer` are set through the route's `ResponseHeaderModifier` filters.
   Envoy Gateway has no global response-header policy, and two rule filters are
   cheaper to read than a patch to the generated Envoy configuration.

7. **`k8s-apply.sh` learned three phases.** Recreating the cluster exposed that
   the script applied the preparation Jobs before the namespace, the Secrets and
   PostgreSQL existed: the Jobs failed with `namespaces "bkdash" not found`, then
   `CreateContainerConfigError`, then connection errors. The split is now
   config (Secrets, ConfigMaps) → infrastructure (StatefulSets, Services, PVCs,
   waited on) → preparation Jobs → the rest. The old order only worked because
   every apply before it had a cluster that was already warm.

## Consequences

- A browser needs `-k`/an exception for the self-signed certificate. That is the
  cost of an offline laptop certificate and is stated in the README and the
  verification note.
- `localhost:8080` remains plain HTTP by design; the local name is the redirected
  one. A future stage with only a public name can drop the hostname scoping.
- The 8Mi body limit is a platform-wide choice that covers base64 image
  uploads; an endpoint that needs to accept larger payloads would raise it in
  one place or target a narrower policy.
- Retries remain bounded (2) and are visible in the Envoy config; a write that
  fails is never silently repeated, which is the property the milestone asks to
  verify.
- Recreating the cluster for the new port mapping is a one-time cost per
  developer; `k8s:up` documents it in its failure message for port 8080 and the
  README repeats it for 8443.
