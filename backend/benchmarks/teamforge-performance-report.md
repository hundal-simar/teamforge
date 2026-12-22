# TeamForge Performance Report

**Prepared:** 2026-12-21  
**Evidence:** saved Socket.IO load-test output and a fresh backend Jest coverage run.

## Executive summary

The Socket.IO load test completed against a temporary backend using an ephemeral `MongoMemoryServer`. All **500 of 500** attempted clients connected at the largest tested level; presence updates and the assignment notification were delivered at every tested level. The 500-client presence update latency was **3,224.35 ms average** and **3,230.60 ms p95** in this local test setup.

No Autocannon API benchmark result was available. Consequently, Redis-on/off API latency, API throughput/error rates, and runtime cache hit/miss/error counts are **unavailable**, not zero. The test run also confirmed the current Socket.IO server does not implement acknowledgements for the tested events.

## API / Redis benchmark

The configured API benchmark covers `GET /api/projects/:id/board` and `POST /api/chat/ask-docs`, with cache enabled and bypassed. No `cache-performance-results.json` measurement output was present, so comparisons cannot be calculated from actual runs.

| Endpoint | Cache mode | Average latency | p50 | p95 | p99 | Requests/sec | Error rate |
|---|---|---:|---:|---:|---:|---:|---:|
| `GET /api/projects/:id/board` | Redis enabled | Unavailable | Unavailable | Unavailable | Unavailable | Unavailable | Unavailable |
| `GET /api/projects/:id/board` | Cache bypassed | Unavailable | Unavailable | Unavailable | Unavailable | Unavailable | Unavailable |
| `POST /api/chat/ask-docs` | Redis enabled | Unavailable | Unavailable | Unavailable | Unavailable | Unavailable | Unavailable |
| `POST /api/chat/ask-docs` | Cache bypassed | Unavailable | Unavailable | Unavailable | Unavailable | Unavailable | Unavailable |

**Latency improvement:** unavailable for both endpoints because there are no paired measurements.

| Redis metric | Result |
|---|---|
| Runtime cache hit rate | Unavailable — no cache benchmark counters were recorded |
| Runtime cache misses | Unavailable |
| Runtime Redis errors | Unavailable |

The cache metric implementation is covered by tests, but test assertions are not production-like benchmark measurements and are not substituted here.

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

Fresh command: `npm test -- --runInBand --coverage`

| Coverage dimension | Result |
|---|---:|
| Statements | 86.13% |
| Branches | 82.46% |
| Functions | 86.85% |
| Lines | 86.71% |
| Test suites | 26 passed |
| Tests | 180 passed |

Jest coverage collection follows `backend/jest.config.js`: `src/**/*.js`, excluding `src/**/index.js` and `src/config/**`.

## Resume-ready summary

| Resume statement | Evidence |
|---|---|
| Load-tested TeamForge Socket.IO with up to **500 concurrent authenticated clients**, achieving **100% connection success** in the largest tested run. | 500/500 connected in the isolated local load-test output. |
| Verified **100% presence event delivery** and assignment notification delivery across the tested 25–500 client levels. | Presence received by all connected clients; one actual assignment notification was received at each level. |
| Measured **3.23 s p95 presence-update latency at 500 clients** in an ephemeral local test environment. | 3,230.60 ms p95; explicitly not a production benchmark. |
| Backend Jest coverage: **86.13% statements** and **86.71% lines**. | Fresh run: 26 suites and 180 tests passed. |

## Source outputs and limitations

- Socket.IO raw measurements: `backend/benchmarks/socket-load-results.json`.
- CSV of observed Socket.IO measurements: `backend/benchmarks/teamforge-performance-raw.csv`.
- No API benchmark JSON was generated; API latency, throughput, error-rate, Redis hit-rate, miss, and error values remain unavailable.
- This report does not extrapolate or estimate any missing metrics.
