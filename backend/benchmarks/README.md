# HTTP API cache benchmark

Run the API cache benchmark from `backend/`:

```powershell
$env:BENCHMARK_REDIS_URL = 'redis://127.0.0.1:6381/0'
npm run benchmark:api-cache
```

`BENCHMARK_REDIS_URL` must point to a dedicated, disposable test Redis instance.
The runner deliberately does not fall back to `REDIS_URL`; it refuses an exact
match with that setting, pings the dedicated instance, and verifies a real
cache miss followed by a cache hit before measuring. Do not point it at
production Redis. The MongoDB fixtures are created in a temporary
`MongoMemoryServer` instance and shut down after the run.

The script seeds a benchmark-only user, workspace membership, projects, and
tasks. It generates an access token with a random per-run secret. The
`ask-docs` endpoint is put into a deterministic response mode only in the
runner's development server and only for requests marked with the benchmark
header. This keeps Gemini/embedding latency out of the comparison while
retaining the endpoint's real Redis cache path.

Each endpoint is warmed and verified in both modes, then measured with 100
connections for 30 seconds, three runs per mode. The report includes each
measurement and averages, response-equivalence checks, Redis counters, request
counts, error rates, and average/p50/p95/p99 latency. Default outputs are
timestamped JSON and CSV files in this directory; existing output paths are
never overwritten. To select explicit paths, set `API_BENCHMARK_JSON` and
`API_BENCHMARK_CSV` to two unused paths.

The benchmark manages its own local backend process and ephemeral database.
It launches the Express API without Socket.IO or background workers, keeping
the benchmark focused on HTTP requests; the same process serves both cache
modes. The script cleans up its seeded Redis cache keys and temporary MongoDB
instance when it finishes. Keep the Redis test instance otherwise empty
because the application uses its normal cache-key scheme.

The JSON report also calculates latency improvement from the paired measured
runs. That percentage is only populated when all paired runs returned
equivalent successful responses with no HTTP errors; otherwise it is marked
unavailable.
