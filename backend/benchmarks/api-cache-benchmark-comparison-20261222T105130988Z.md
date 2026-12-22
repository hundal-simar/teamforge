# API Cache Benchmark Comparison

**Run:** 2026-12-22 10:51–10:58 UTC  
**Status:** Complete — 12 measured runs, no HTTP or transport failures  
**Raw results:** [JSON](./api-cache-benchmark-20261222T105130988Z.json) · [CSV](./api-cache-benchmark-20261222T105130988Z.csv)

## Method

- 100 concurrent connections; 30-second measurement windows; 5-second warm-up before each run; three repeats per endpoint and cache mode.
- Both modes used the same isolated MongoMemoryServer database and the same endpoint data within each paired repeat.
- Redis-enabled runs were warmed and verified as cache hits before counters were reset for measurement. The cache-bypassed mode was verified to perform zero cache lookups.
- The dedicated Redis instance at `127.0.0.1:6380` was used. The application cache used the actual ioredis client.
- For `POST /api/chat/ask-docs`, the benchmark used the explicit deterministic response fixture. This retained the endpoint’s Redis cache path but excluded Gemini/embedding calls; these numbers do not represent external LLM or full production RAG latency.
- Latencies and p50/p95/p99 are arithmetic means of the three run-level measurements. RPS is completed requests divided by measured duration. Latency reduction is `(bypassed - enabled) / bypassed × 100`; negative means the enabled mode was slower.
- `Total sent` includes requests still in flight at the 30-second cutoff. `Pending` reports those separately; they are not classified as failures. HTTP error rate uses completed requests.

## Cache-enabled versus bypassed

| Endpoint | Mode | Avg ms | p50 ms | p95 ms | p99 ms | Completed req/s | Total sent | Successful | Failed | Pending | HTTP error rate |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `GET /api/projects/:id/board` | Redis enabled | 332.46 | 312.36 | 475.28 | 561.86 | 300.03 | 27,517 | 27,217 | 0 | 300 | 0% |
| `GET /api/projects/:id/board` | Bypassed | 640.07 | 603.24 | 864.97 | 964.21 | 154.58 | 14,308 | 14,008 | 0 | 300 | 0% |
| `POST /api/chat/ask-docs` | Redis enabled | 198.17 | 182.85 | 285.63 | 369.52 | 507.59 | 46,349 | 46,049 | 0 | 300 | 0% |
| `POST /api/chat/ask-docs` | Bypassed | 127.28 | 107.33 | 212.81 | 274.70 | 798.07 | 72,521 | 72,221 | 0 | 300 | 0% |

| Endpoint | Avg latency reduction | p50 reduction | p95 reduction | p99 reduction | Completed throughput difference |
|---|---:|---:|---:|---:|---:|
| `GET /api/projects/:id/board` | **48.06% lower** | 48.22% lower | 45.05% lower | 41.73% lower | **+145.45 req/s (+94.09%)** |
| `POST /api/chat/ask-docs` | **-55.70%** (55.70% higher latency) | -70.36% | -34.22% | -34.52% | **-290.48 req/s (-36.40%)** |

## Redis metrics

| Endpoint | Mode | Hits | Misses | Lookups | Hit rate | Redis errors |
|---|---|---:|---:|---:|---:|---:|
| Board | Redis enabled | 27,506 | 0 | 27,506 | 100% | 0 |
| Board | Bypassed | 0 | 0 | 0 | N/A — no lookups | 0 |
| Docs Q&A | Redis enabled | 46,504 | 0 | 46,504 | 100% | 0 |
| Docs Q&A | Bypassed | 0 | 0 | 0 | N/A — no lookups | 0 |

## Run completion and cleanup

All 12 configured measurement windows completed and all measured responses matched the expected cache marker and equivalent response payload. Autocannon recorded 0 non-2xx responses, 0 errors, 0 timeouts, and 0 resets in every run. Each timed run had 100 requests pending at cutoff, recorded separately above rather than counted as failed.

The report confirms temporary MongoDB, seeded fixtures, benchmark server, isolated working directory, and exact Redis cache keys were cleaned up. No Socket.IO benchmark data or report was changed.

## Request accounting correction

The first generated report treated `requests.sent - successfulResponses` as failures. Autocannon counts in-flight requests in `requests.sent`, so that formula mislabeled 100 pending requests per run despite zero HTTP and transport errors. The saved JSON and CSV were corrected using the recorded response counts and Autocannon error counters; sent requests, response latencies, Redis counters, and durations were retained from the actual run. The reusable runner now records completed and pending requests separately.
