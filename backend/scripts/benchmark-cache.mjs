import autocannon from 'autocannon';
import dotenv from 'dotenv';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)) });

const CONNECTION_LEVELS = [10, 20, 50];
const DURATION_SECONDS = 30;
const BENCHMARK_HEADER = 'x-teamforge-benchmark';
const CACHE_BYPASS_HEADER = 'x-teamforge-cache-bypass';

const round = (value) => Math.round(value * 100) / 100;

const percentile = (values, percentileRank) => {
  if (values.length === 0) return null;
  const index = Math.max(0, Math.ceil((percentileRank / 100) * values.length) - 1);
  return values[index];
};

const summarizeLatency = (values) => {
  if (values.length === 0) {
    return { averageMs: null, p50Ms: null, p95Ms: null, p99Ms: null, samples: 0 };
  }

  const sorted = [...values].sort((a, b) => a - b);
  const average = values.reduce((total, value) => total + value, 0) / values.length;

  return {
    averageMs: round(average),
    p50Ms: round(percentile(sorted, 50)),
    p95Ms: round(percentile(sorted, 95)),
    p99Ms: round(percentile(sorted, 99)),
    samples: values.length,
  };
};

const requiredEnv = (name) => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
};

const loadConfig = () => {
  const baseUrl = new URL(requiredEnv('BENCHMARK_BASE_URL'));
  if (!['http:', 'https:'].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password) {
    throw new Error('BENCHMARK_BASE_URL must be an HTTP(S) URL without embedded credentials');
  }

  const projectId = requiredEnv('BENCHMARK_PROJECT_ID');
  if (!/^[a-f\d]{24}$/i.test(projectId)) {
    throw new Error('BENCHMARK_PROJECT_ID must be a MongoDB ObjectId');
  }

  const cookie = requiredEnv('BENCHMARK_COOKIE');
  if (!cookie.includes('token=')) {
    throw new Error('BENCHMARK_COOKIE must contain the access-token cookie');
  }

  const question = requiredEnv('BENCHMARK_CHAT_QUESTION');
  const outputPath = process.env.BENCHMARK_OUTPUT
    ? path.resolve(process.env.BENCHMARK_OUTPUT)
    : fileURLToPath(new URL('../benchmarks/cache-performance-results.json', import.meta.url));

  return { baseUrl, projectId, cookie, question, outputPath };
};

const endpointsFor = (config) => [
  {
    id: 'board',
    method: 'GET',
    route: '/api/projects/:id/board',
    path: `/api/projects/${config.projectId}/board`,
    headers: {},
  },
  {
    id: 'ask-docs',
    method: 'POST',
    route: '/api/chat/ask-docs',
    path: '/api/chat/ask-docs',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: config.question }),
  },
];

const requestEndpoint = async (endpoint, config, bypassCache = false) => {
  const headers = {
    accept: 'application/json',
    cookie: config.cookie,
    [BENCHMARK_HEADER]: '1',
    ...endpoint.headers,
  };
  if (bypassCache) headers[CACHE_BYPASS_HEADER] = '1';

  let response;
  try {
    response = await fetch(new URL(endpoint.path, config.baseUrl), {
      method: endpoint.method,
      headers,
      body: endpoint.body,
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new Error(`Could not reach the ${endpoint.id} benchmark endpoint`);
  }

  if (!response.ok) {
    throw new Error(`${endpoint.id} benchmark warm-up returned HTTP ${response.status}`);
  }

  try {
    return await response.json();
  } catch {
    throw new Error(`${endpoint.id} benchmark endpoint did not return JSON`);
  }
};

const warmCache = async (endpoint, config) => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const body = await requestEndpoint(endpoint, config);
    if (body.cached === true) return;
  }

  throw new Error(
    `${endpoint.id} did not report a cache hit after warming; confirm NODE_ENV=development and Redis is available`
  );
};

const verifyCacheBypass = async (endpoint, config) => {
  const body = await requestEndpoint(endpoint, config, true);
  if (body.cached !== false) {
    throw new Error(
      `${endpoint.id} did not confirm cache bypass; ensure the target is development mode with the benchmark changes`
    );
  }
};

const runScenario = async (endpoint, config, connections, cacheMode) => {
  const expectedCached = cacheMode === 'enabled';
  const responseLatencies = [];
  const successfulLatencies = [];
  const requestHeaders = {
    accept: 'application/json',
    [BENCHMARK_HEADER]: '1',
    ...endpoint.headers,
  };
  let responseCount = 0;
  let httpErrorCount = 0;
  let cacheMarkerMismatchCount = 0;

  const options = {
    url: new URL(endpoint.path, config.baseUrl).toString(),
    method: endpoint.method,
    body: endpoint.body,
    headers: requestHeaders,
    connections,
    duration: DURATION_SECONDS,
    pipelining: 1,
    timeout: 30,
    setupClient(client) {
      const headers = {
        ...requestHeaders,
        cookie: config.cookie,
      };
      if (cacheMode === 'bypassed') headers[CACHE_BYPASS_HEADER] = '1';
      client.setHeaders(headers);
    },
    onResponse(statusCode, body) {
      if (statusCode < 200 || statusCode >= 300) {
        httpErrorCount += 1;
        return;
      }

      try {
        const payload = JSON.parse(body);
        if (payload.cached !== expectedCached) cacheMarkerMismatchCount += 1;
      } catch {
        cacheMarkerMismatchCount += 1;
      }
    },
  };

  const startedAt = new Date().toISOString();
  const runPromise = new Promise((resolve, reject) => {
    const instance = autocannon(options, (error, result) => {
      if (error) reject(new Error(`${endpoint.id} Autocannon run failed`));
      else resolve(result);
    });

    instance.on('response', (client, statusCode, bytes, responseTime) => {
      responseCount += 1;
      responseLatencies.push(responseTime);
      if (statusCode >= 200 && statusCode < 300) {
        successfulLatencies.push(responseTime);
      }
    });
  });

  const result = await runPromise;
  const durationSeconds = result.duration || DURATION_SECONDS;
  const transportErrorCount = (result.errors || 0) + (result.resets || 0);
  const totalAttempts = responseCount + transportErrorCount;
  const errorRatePercent = totalAttempts === 0
    ? null
    : round(Math.min(100, ((httpErrorCount + transportErrorCount) / totalAttempts) * 100));

  return {
    cacheMode,
    connections,
    configuredDurationSeconds: DURATION_SECONDS,
    measuredDurationSeconds: round(durationSeconds),
    latency: summarizeLatency(responseLatencies),
    successfulResponseLatency: summarizeLatency(successfulLatencies),
    requestsPerSecond: round(responseCount / durationSeconds),
    responses: responseCount,
    httpErrors: httpErrorCount,
    transportErrors: transportErrorCount,
    errorRatePercent,
    cacheMarkerMismatchCount,
    startedAt,
    finishedAt: new Date().toISOString(),
  };
};

const saveReport = async (report, outputPath) => {
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
};

const main = async () => {
  const config = loadConfig();
  const endpoints = endpointsFor(config);
  const report = {
    schemaVersion: 1,
    status: 'running',
    startedAt: new Date().toISOString(),
    configuration: {
      durationSeconds: DURATION_SECONDS,
      connections: CONNECTION_LEVELS,
      endpoints: endpoints.map(({ id, method, route }) => ({ id, method, route })),
      cacheModes: ['enabled', 'bypassed'],
      latencyPercentiles: 'nearest-rank; response times include all HTTP statuses',
      productionBehaviorChanged: false,
      apiRateLimitsBypassedInDevelopment: true,
    },
    measurements: [],
  };

  await saveReport(report, config.outputPath);

  try {
    for (const endpoint of endpoints) {
      for (const connections of CONNECTION_LEVELS) {
        const pair = {
          endpoint: endpoint.id,
          connections,
          durationSeconds: DURATION_SECONDS,
          cacheEnabled: null,
          cacheBypassed: null,
          latencyImprovementPercent: null,
          comparisonStatus: 'incomplete',
        };
        report.measurements.push(pair);

        for (const cacheMode of ['enabled', 'bypassed']) {
          await warmCache(endpoint, config);
          if (cacheMode === 'bypassed') await verifyCacheBypass(endpoint, config);

          const measurement = await runScenario(endpoint, config, connections, cacheMode);
          if (cacheMode === 'enabled') pair.cacheEnabled = measurement;
          else pair.cacheBypassed = measurement;
          await saveReport(report, config.outputPath);

          console.log(
            `${endpoint.id} ${cacheMode} ${connections} connections: ` +
            `${measurement.requestsPerSecond} req/s, ` +
            `${measurement.errorRatePercent}% errors`
          );
        }

        const enabledAverage = pair.cacheEnabled.latency.averageMs;
        const bypassedAverage = pair.cacheBypassed.latency.averageMs;
        if (enabledAverage !== null && bypassedAverage !== null && bypassedAverage > 0) {
          pair.latencyImprovementPercent = round(
            ((bypassedAverage - enabledAverage) / bypassedAverage) * 100
          );
        }

        const measurements = [pair.cacheEnabled, pair.cacheBypassed];
        pair.comparisonStatus = measurements.some(
          (measurement) => measurement.cacheMarkerMismatchCount > 0
        )
          ? 'cache-mode-unverified'
          : measurements.some(
            (measurement) =>
              measurement.errorRatePercent === null || measurement.errorRatePercent > 0
          )
            ? 'completed-with-errors'
            : 'valid';

        await saveReport(report, config.outputPath);
      }
    }

    report.status = 'complete';
    report.finishedAt = new Date().toISOString();
    await saveReport(report, config.outputPath);
    console.log(`Benchmark report saved to ${config.outputPath}`);
  } catch (error) {
    report.status = 'failed';
    report.finishedAt = new Date().toISOString();
    report.failure = error.message;
    await saveReport(report, config.outputPath);
    throw error;
  }
};

main().catch((error) => {
  console.error(`Cache benchmark stopped: ${error.message}`);
  process.exitCode = 1;
});
