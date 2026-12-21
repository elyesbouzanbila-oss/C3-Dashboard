# Backend size and performance baseline

Date: 2026-12-16. Docker Desktop, Linux containers, local Windows host.
Backend ran with `K8S_MODE=mock`, no Redis and no cluster, so API timings
measure local HTTP handling only. Real Kubernetes, Prometheus and LLM waits
are not included.

## Image size

Local `docker images` size (uncompressed):

| Image | Before | After | Change |
|:--|--:|--:|--:|
| Backend | 376 MB | 356 MB | -20 MB (-5.3%) |
| Frontend | 109 MB | 109 MB | unchanged |
| Redis 7.2-alpine | 57.6 MB | 57.6 MB | unchanged |
| **Total** | **542.6 MB** | **522.6 MB** | **-20 MB (-3.7%)** |

The backend change was a two-stage Dockerfile that removes `netcat-openbsd`
and `dnsutils` (only used inside diagnostic pods, not by the backend), drops
pip from the runtime environment, and copies only runtime modules. Tests,
dev requirements, caches and `.env` are not in the image.

## Runtime

| Metric | Before | After |
|:--|--:|--:|
| Container start to /readyz 200 | 5.43 s | 4.39 s |
| Container start to "Application startup complete" | 4.62 s | 3.90 s |
| Idle container memory | 101.3 MiB | 93.8 MiB |

One run per image; startup difference is within noise and is not caused by
the Dockerfile change.

## Local API latency (mock mode)

100 requests per route after 10 warmups, single keep-alive connection.
Values are p95 in milliseconds.

| Route | Before | After |
|:--|--:|--:|
| `/healthz` | 1.05 | 1.01 |
| `/api/network/pods` | 8.86 | 6.07 |
| `/api/network/topology` | 6.93 | 11.26 |
| `/api/cni/ippools` | 14.65 | 5.19 |
| `/api/cni/bgp-peers` | 15.69 | 5.19 |
| `/api/cni/policies` | 29.30 | 9.58 |
| `/api/cni/ipam/utilization` | 7.23 | 5.53 |
| `/api/cni/topology` | 12.71 | 11.39 |
| `/api/cni/nodes` | 6.57 | 6.81 |
| `/api/security/rbac` | 5.92 | 6.98 |
| `/api/security/privileged-pods` | 7.36 | 7.70 |
| `/api/config/nodes` | 1.46 | 0.99 |
| `/api/ai/status` | 1.20 | 0.94 |
| `/mock/topology` | 1.24 | 2.07 |

`/api/threats/history` was excluded because Redis was absent and the request
waited for a 2.5 s connection timeout. The before/after differences are noise:
both images contain the same Python code and dependencies.

## Checks

- `pytest` (local venv): 278 passed.
- New image built, started as UID 1000, and returned 200 on `/readyz`.
- GitHub CI was not triggered from this machine.

## Gate decision

Stop before a Rust rewrite.

- Saving 20 MB (3.7% of the stack) is small, so Python image slimming does not
  solve a strict app-size goal.
- Local API p95 is already 1-30 ms and container CPU is about 0.1%. Rust cannot
  remove the main latency, which is waiting on Kubernetes, Prometheus, Redis
  and the LLM.
- Startup is about 4 s and idle memory is about 94 MiB. This fits the existing
  Kubernetes probe timings and the 128 MiB request / 256 MiB limit.
- A single-binary or desktop package is not a current requirement.

If shrinking the app becomes a hard requirement, the next decision is between
a phased Rust backend rewrite or a more aggressive Python base image. Both are
larger changes than this container slimming.
