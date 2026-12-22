# Socket.IO Presence Benchmark: Before vs. After

**Post-optimization run:** 2026-12-22  
**Environment and method:** same existing harness, ephemeral `MongoMemoryServer`, temporary `NODE_ENV=test` backend, cookie-authenticated Socket.IO clients, connection levels 25/50/100/200/500, and the same per-client final-count receipt measurement. The only run-time override was the output filename.

## Result summary

The original baseline artifacts were not modified. Both runs completed with **100% connection success** and **100% presence delivery** at every tested level. In the 500-client run, every client received a presence update containing the final expected count.

Latency reduction is calculated from the actual rounded values in the two JSON reports:

`(baseline latency - post-optimization latency) / baseline latency * 100`

Positive values indicate lower measured presence latency after optimization. Percentages are rounded to two decimal places.

| Clients | Connected (before → after) | Failed (before → after) | Connection success (before → after) | Presence delivery (before → after) | Avg ms before → after (reduction) | p50 ms before → after (reduction) | p95 ms before → after (reduction) | p99 ms before → after (reduction) |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 25 | 25 → 25 | 0 → 0 | 100% → 100% | 25/25 → 25/25 (100% → 100%) | 31.38 → 29.93 (**4.62%**) | 31.09 → 29.83 (**4.05%**) | 32.39 → 30.28 (**6.51%**) | 33.34 → 30.62 (**8.16%**) |
| 50 | 50 → 50 | 0 → 0 | 100% → 100% | 50/50 → 50/50 (100% → 100%) | 73.43 → 37.10 (**49.48%**) | 73.83 → 36.99 (**49.90%**) | 74.03 → 37.57 (**49.25%**) | 74.08 → 37.59 (**49.26%**) |
| 100 | 100 → 100 | 0 → 0 | 100% → 100% | 100/100 → 100/100 (100% → 100%) | 198.82 → 26.51 (**86.67%**) | 198.81 → 26.40 (**86.72%**) | 200.22 → 27.37 (**86.33%**) | 200.37 → 27.53 (**86.26%**) |
| 200 | 200 → 200 | 0 → 0 | 100% → 100% | 200/200 → 200/200 (100% → 100%) | 619.59 → 38.05 (**93.86%**) | 619.52 → 37.76 (**93.90%**) | 620.65 → 39.07 (**93.70%**) | 620.74 → 39.12 (**93.70%**) |
| 500 | 500 → 500 | 0 → 0 | 100% → 100% | 500/500 → 500/500 (100% → 100%) | 3,224.35 → 73.96 (**97.71%**) | 3,227.53 → 72.64 (**97.75%**) | 3,230.60 → 77.14 (**97.61%**) | 3,230.69 → 77.40 (**97.60%**) |

These are observed results from one baseline run and one post-optimization run on the local test setup. The reductions are descriptive comparisons, not a statistical guarantee or a production capacity claim.

## Assignment notification

The real task-assignment notification path delivered its `notification:new` event at every concurrency level in both runs. Latency is measured from the harness triggering the authenticated task-create request until the recipient receives the notification; this includes HTTP and database work as well as event delivery.

| Clients | Delivered before → after | Trigger-to-receipt latency before → after (ms) |
|---:|---:|---:|
| 25 | Yes → Yes | 123.58 → 134.58 |
| 50 | Yes → Yes | 61.10 → 106.56 |
| 100 | Yes → Yes | 40.02 → 40.64 |
| 200 | Yes → Yes | 42.63 → 63.10 |
| 500 | Yes → Yes | 52.18 → 80.48 |

The notification latency did not improve consistently; the presence-specific batching change is not presented as a notification performance gain.

## CPU and memory observations

CPU and memory are samples from the temporary backend process via `pidusage`; sample counts are sparse and vary with run duration. CPU can exceed 100% when reported across cores. Treat these as local observations, not directly comparable capacity guarantees.

| Clients | CPU avg/max before (%) | CPU avg/max after (%) | Memory max before (bytes) | Memory max after (bytes) |
|---:|---:|---:|---:|---:|
| 25 | 7.80 / 7.80 | 0.00 / 0.00 | 128,000,000 | 128,143,360 |
| 50 | 32.80 / 32.80 | 9.40 / 17.20 | 134,975,488 | 133,500,928 |
| 100 | 21.10 / 42.20 | 28.90 / 53.10 | 162,127,872 | 147,337,216 |
| 200 | 47.25 / 50.00 | 26.55 / 46.90 | 168,529,920 | 118,091,776 |
| 500 | 57.93 / 103.10 | 49.23 / 75.00 | 257,540,096 | 153,014,272 |

## Acknowledgements and verification

The harness attempted Socket.IO acknowledgements on `project:join`. Both baseline and post-optimization runs received **0 acknowledgements**: the server handler does not invoke that callback. The `presence:update` and `notification:new` events also have no acknowledgement protocol, so acknowledgement latency is unsupported and is not inferred from event receipt.

Post-optimization verification: presence event counts equaled successfully connected clients at every tested level, including **500/500** at the final count. The run completed and temporary test data cleanup succeeded.

## Artifacts

- Original baseline JSON: `backend/benchmarks/socket-load-results.json` (unchanged).
- Original baseline CSV/report: `backend/benchmarks/teamforge-performance-raw.csv` and `backend/benchmarks/teamforge-performance-report.md` (unchanged).
- Post-optimization JSON: `backend/benchmarks/socket-load-post-optimization-results.json`.
- Post-optimization CSV: `backend/benchmarks/socket-load-post-optimization-raw.csv`.
