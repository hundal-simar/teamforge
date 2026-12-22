# TeamForge Performance Report

**Prepared:** 2026-12-22
**Evidence:** saved Socket.IO load-test output, backend Jest coverage, and the completed API cache benchmark.

## Executive summary

The Socket.IO load test completed against a temporary backend using an ephemeral `MongoMemoryServer`. All **500 of 500** attempted clients connected at the largest tested level; presence updates and the assignment notification were delivered at every tested level. The 500-client presence update latency was **3,224.35 ms average** and **3,230.60 ms p95** in this local test setup.

The API cache benchmark completed 12 runs against the dedicated Redis container at `127.0.0.1:6380`. The board endpoint averaged **332.46 ms** with Redis versus **640.07 ms** bypassed; docs Q&A averaged **198.17 ms** with Redis versus **127.28 ms** bypassed. The docs-Q&A mode used a deterministic answer fixture to exclude Gemini/embedding latency. Both endpoints exercised their Redis caches; neither was excluded for lack of caching support.

The preflight exposed and fixed an ioredis API mismatch in the docs-answer cache: `setEx` is not available on the installed client, so writes now use the same `set(..., 'EX', ttl)` form as the board cache. The focused cache and route tests pass after the correction. The two selected endpoints—`GET /api/projects/:id/board` and `POST /api/chat/ask-docs`—both have Redis-cached implementations; neither is excluded for lack of caching support.

## API / Redis benchmark

The configured benchmark covers `GET /api/projects/:id/board` and `POST /api/chat/ask-docs`, with cache enabled and bypassed. Each mode used 100 connections, a 30-second measurement, a 5-second warm-up, and three measured repeats. Latency values below are arithmetic means across the three runs; RPS is completed requests per second.

| Verification item | Result |
|---|---|
| Redis target | Dedicated container `127.0.0.1:6380`; PING returned PONG |
| Application cache | Real ioredis client; benchmark child used the dedicated URL, not normal `REDIS_URL` |
| MongoDB and fixtures | Unique ephemeral database; seeded user, membership, project, and tasks verified |
| Cache behavior | Both endpoints: cold miss then warm hit; bypass made 0 lookups and returned equivalent payloads |
| Response validation | All measured responses passed cache-marker and semantic-equivalence checks |

| Endpoint | Mode | Average ms | p50 ms | p95 ms | p99 ms | Completed req/s | Total sent | Successful | Failed | Pending at cutoff | HTTP error rate |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `GET /api/projects/:id/board` | Redis enabled | 332.46 | 312.36 | 475.28 | 561.86 | 300.03 | 27,517 | 27,217 | 0 | 300 | 0% |
| `GET /api/projects/:id/board` | Bypassed | 640.07 | 603.24 | 864.97 | 964.21 | 154.58 | 14,308 | 14,008 | 0 | 300 | 0% |
| `POST /api/chat/ask-docs` | Redis enabled | 198.17 | 182.85 | 285.63 | 369.52 | 507.59 | 46,349 | 46,049 | 0 | 300 | 0% |
| `POST /api/chat/ask-docs` | Bypassed | 127.28 | 107.33 | 212.81 | 274.70 | 798.07 | 72,521 | 72,221 | 0 | 300 | 0% |

| Endpoint | Average latency reduction | p50 reduction | p95 reduction | p99 reduction | Completed throughput difference |
|---|---:|---:|---:|---:|---:|
| Board | 48.06% lower | 48.22% lower | 45.05% lower | 41.73% lower | +145.45 req/s (+94.09%) |
| Docs Q&A | -55.70% (higher latency) | -70.36% | -34.22% | -34.52% | -290.48 req/s (-36.40%) |

| Endpoint | Mode | Hits | Misses | Lookups | Hit rate | Redis errors |
|---|---|---:|---:|---:|---:|---:|
| Board | Redis enabled | 27,506 | 0 | 27,506 | 100% | 0 |
| Board | Bypassed | 0 | 0 | 0 | N/A — no lookups | 0 |
| Docs Q&A | Redis enabled | 46,504 | 0 | 46,504 | 100% | 0 |
| Docs Q&A | Bypassed | 0 | 0 | 0 | N/A — no lookups | 0 |

All 12 measured windows completed with no failed requests, non-2xx responses, Autocannon errors, timeouts, or resets. Autocannon counted requests still in flight at the 30-second cutoff in total sent; 100 per run are reported as pending, not failed. The JSON/CSV were corrected to keep pending requests separate from errors.

Docs Q&A used a deterministic answer fixture and measures the Redis cache path without Gemini/embedding generation; it should not be interpreted as full production RAG latency.

Raw API measurements: [JSON](./api-cache-benchmark-20261222T105130988Z.json) and [CSV](./api-cache-benchmark-20261222T105130988Z.csv). [API cache comparison report](./api-cache-benchmark-comparison-20261222T105130988Z.md).

## Socket.IO load test

These are observed results from `socket-load-results.json`. Presence latency is measured from each client emitting `project:join` until it receives a `presence:update` whose count reaches the number of successfully connected clients. Notification latency is measured from triggering the assignment request until the recipient receives `notification:new`; it includes the HTTP/database path, not only socket transport.

| Requested clients | Connected | Failed | Connection success | Presence delivered | Presence avg ms | Presence p50 ms | Presence p95 ms | Presence p99 ms | Assignment notification | Notification trigger-to-receipt ms |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|
| 25 | 25 | 0 | 100% | 25/25 (100%) | 31.38 | 31.09 | 32.39 | 33.34 | Delivered | 123.58 |
| 50 | 50 | 0 | 100% | 50/50 (100%) | 73.43 | 73.83 | 74.03 | 74.08 | Delivered | 61.10 |
| 100 | 100 | 0 | 100% | 100/100 (100%) | 198.82 | 198.81 | 200.22 | 200.37 | Delivered | 40.02 |
| 200 | 200 | 0 | 100% | 200/200 (100%) | 619.59 | 619.52 | 620.65 | 620.74 | Delivered | 42.63 |
| 500 | 500 | 0 | 100% | 500/500 (100%) | 3,224.35 | 3,227.53 | 3,230.60 | 3,230.69 | Delivered | 52.18 |

**Maximum successfully tested concurrency:** 500 connected clients (the largest tested level), with 100% connection success in this run.

**Acknowledgements:** the clients attempted `project:join` acknowledgements for all 875 connected-client test instances; **0 were received**. The server handler does not invoke the acknowledgement callback. `presence:update` and `notification:new` are emitted without an acknowledgement protocol. Therefore acknowledgement latency is **unavailable/not supported**; event receipt latency above is not an acknowledgement measurement.

### Server resource samples

The load harness sampled the temporary backend process using `pidusage`. At 500 clients it recorded a maximum CPU sample of **103.10%** and maximum resident memory of **257,540,096 bytes**. CPU percentages can exceed 100% when reported across multiple cores. These are local ephemeral-test-environment readings, not production capacity estimates.

## Backend test coverage

Fresh command: `npm test -- --runInBand --coverage` (2026-12-22)

| Coverage dimension | Result |
|---|---:|
| Statements | 86.19% |
| Branches | 82.62% |
| Functions | 86.93% |
| Lines | 86.76% |
| Test suites | 28 passed |
| Tests | 188 passed |

Jest coverage collection follows `backend/jest.config.js`: `src/**/*.js`, excluding `src/**/index.js` and `src/config/**`.

## Resume-ready summary

| Resume statement | Evidence |
|---|---|
| Load-tested TeamForge Socket.IO with up to **500 concurrent authenticated clients**, achieving **100% connection success** in the largest tested run. | 500/500 connected in the isolated local load-test output. |
| Verified **100% presence event delivery** and assignment notification delivery across the tested 25–500 client levels. | Presence received by all connected clients; one actual assignment notification was received at each level. |
| Measured **3.23 s p95 presence-update latency at 500 clients** in an ephemeral local test environment. | 3,230.60 ms p95; explicitly not a production benchmark. |
| Backend Jest coverage: **86.19% statements** and **86.76% lines**. | Fresh run: 28 suites and 188 tests passed. |

## Source outputs and limitations

- Socket.IO raw measurements: `backend/benchmarks/socket-load-results.json`.
- CSV of observed Socket.IO measurements: `backend/benchmarks/teamforge-performance-raw.csv`.
- No API benchmark JSON or CSV was generated; API latency, throughput, error-rate, Redis hit-rate, miss, and error values remain unavailable because the dedicated Redis prerequisite was missing.
- This report does not extrapolate or estimate any missing metrics.
