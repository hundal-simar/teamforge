import autocannon from 'autocannon';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { access, mkdir, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import Redis from 'ioredis';
import { MongoMemoryServer } from 'mongodb-memory-server';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_DIR = path.resolve(SCRIPT_DIR, '..');
const BENCHMARK_HEADER = 'x-teamforge-benchmark';
const BYPASS_HEADER = 'x-teamforge-cache-bypass';
const CONNECTIONS = 100;
const DURATION_SECONDS = 30;
const WARMUP_SECONDS = 5;
const REPEATS = 3;
const round = value => Math.round(value * 100) / 100;

dotenv.config({ path: path.join(BACKEND_DIR, '.env') });

const timestamp = new Date().toISOString().replace(/[-:.]/g, '');
const outputBase = path.join(BACKEND_DIR, 'benchmarks', `api-cache-benchmark-${timestamp}`);
const jsonOutput = path.resolve(process.env.API_BENCHMARK_JSON || `${outputBase}.json`);
const csvOutput = path.resolve(process.env.API_BENCHMARK_CSV || `${outputBase}.csv`);
const benchmarkId = crypto.randomUUID();
const redisKeys = [];
const report = {
  schemaVersion: 1,
  status: 'running',
  startedAt: new Date().toISOString(),
  configuration: {
    endpoints: [
      { id: 'board', method: 'GET', route: 'GET /api/projects/:id/board' },
      { id: 'ask-docs', method: 'POST', route: 'POST /api/chat/ask-docs' },
    ],
    cacheModes: ['enabled', 'bypassed'],
    connections: CONNECTIONS,
    durationSeconds: DURATION_SECONDS,
    warmupSeconds: WARMUP_SECONDS,
    repeatsPerEndpointAndMode: REPEATS,
    latencyPercentiles: 'nearest-rank over completed HTTP response latencies',
    requestAccounting: 'sent requests includes in-flight at stop; pending are not failures; RPS uses completed requests',
    mongodb: 'ephemeral MongoMemoryServer instance',
    redis: 'dedicated BENCHMARK_REDIS_URL; URL and credentials are not recorded',
    deterministicDocsAnswer: 'enabled only for this development benchmark process',
  },
  verification: {},
  measurements: [],
  summaries: [],
  comparisons: [],
};

let mongoServer;
let redisAdmin;
let backendProcess;
let accessCookie;
let apiBaseUrl;
let fixtureProjects = [];
let isolatedWorkingDirectory;
let benchmarkRedisUrl;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  assert(value, `Required environment variable ${name} is missing.`);
  return value;
}

function validateRedisUrl() {
  const redisUrl = requiredEnv('BENCHMARK_REDIS_URL');
  let parsed;
  try {
    parsed = new URL(redisUrl);
  } catch {
    throw new Error('BENCHMARK_REDIS_URL must be a valid Redis URL.');
  }
  assert(
    parsed.protocol === 'redis:' || parsed.protocol === 'rediss:',
    'BENCHMARK_REDIS_URL must use redis:// or rediss://.'
  );
  assert(
    !process.env.REDIS_URL || redisUrl !== process.env.REDIS_URL,
    'BENCHMARK_REDIS_URL must be separate from REDIS_URL; use a dedicated test Redis instance.'
  );
  return redisUrl;
}

function toStableJson(value) {
  if (Array.isArray(value)) return `[${value.map(toStableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key =>
      `${JSON.stringify(key)}:${toStableJson(value[key])}`
    ).join(',')}}`;
  }
  return JSON.stringify(value);
}

function withoutCacheMarker(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const { cached, ...semanticPayload } = payload;
  return semanticPayload;
}

function cacheKeyFor(endpoint, projectId, question) {
  if (endpoint.id === 'board') return `board:${projectId}`;
  const normalized = question.trim().toLowerCase().replace(/\s+/g, ' ');
  const hash = crypto.createHash('sha256').update(normalized).digest('hex');
  return `rag:answer:${hash}`;
}

function makeEndpoint(project, question) {
  if (project) {
    return {
      id: 'board',
      method: 'GET',
      route: `/api/projects/${project._id}/board`,
      url: `${apiBaseUrl}/api/projects/${project._id}/board`,
      projectId: project._id.toString(),
    };
  }

  return {
    id: 'ask-docs',
    method: 'POST',
    route: '/api/chat/ask-docs',
    url: `${apiBaseUrl}/api/chat/ask-docs`,
    payload: { question },
  };
}

async function requestJson(endpoint, { bypass = false } = {}) {
  const headers = {
    accept: 'application/json',
    cookie: accessCookie,
    [BENCHMARK_HEADER]: '1',
  };
  if (endpoint.payload) headers['content-type'] = 'application/json';
  if (bypass) headers[BYPASS_HEADER] = '1';

  let response;
  try {
    response = await fetch(endpoint.url, {
      method: endpoint.method,
      headers,
      body: endpoint.payload ? JSON.stringify(endpoint.payload) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error(`Could not reach the ${endpoint.id} benchmark endpoint.`);
  }

  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error(`${endpoint.id} returned a non-JSON response.`);
  }
  return { status: response.status, body };
}

async function getMetrics() {
  const response = await requestJson({
    id: 'metrics',
    method: 'GET',
    url: `${apiBaseUrl}/api/metrics/cache`,
  });
  assert(response.status === 200, 'Could not read development cache metrics.');
  return response.body;
}

async function resetMetrics() {
  const response = await requestJson({
    id: 'metrics-reset',
    method: 'POST',
    url: `${apiBaseUrl}/api/metrics/cache/reset`,
  });
  assert(response.status === 200, 'Could not reset development cache metrics.');
  return response.body;
}

function validateMetrics(metrics, expected) {
  assert(metrics.hits === expected.hits, 'Cache hit count did not match the preflight expectation.');
  assert(metrics.misses === expected.misses, 'Cache miss count did not match the preflight expectation.');
  assert(metrics.totalLookups === expected.hits + expected.misses, 'Cache lookup total is inconsistent.');
  assert(metrics.redisErrors === 0, 'Redis errors occurred during cache preflight.');
}

async function verifyCacheAndResponseModes(endpoint, repeat) {
  await resetMetrics();
  const cold = await requestJson(endpoint);
  const warm = await requestJson(endpoint);
  assert(cold.status === 200 && cold.body.cached === false, `${endpoint.id} cold cache request was not successful.`);
  assert(warm.status === 200 && warm.body.cached === true, `${endpoint.id} did not return a real Redis cache hit after warming.`);
  const warmMetrics = await getMetrics();
  validateMetrics(warmMetrics, { hits: 1, misses: 1 });

  await resetMetrics();
  const bypassed = await requestJson(endpoint, { bypass: true });
  assert(bypassed.status === 200 && bypassed.body.cached === false, `${endpoint.id} did not confirm cache bypass.`);
  assert(
    toStableJson(withoutCacheMarker(warm.body)) === toStableJson(withoutCacheMarker(bypassed.body)),
    `${endpoint.id} cached and bypassed responses were not semantically equivalent.`
  );
  const bypassMetrics = await getMetrics();
  validateMetrics(bypassMetrics, { hits: 0, misses: 0 });

  report.verification[`${endpoint.id}-repeat-${repeat}`] = {
    coldResponseWasUncached: true,
    warmResponseWasCached: true,
    cacheMetricsAfterColdAndWarm: warmMetrics,
    bypassResponseWasUncached: true,
    bypassLookups: bypassMetrics.totalLookups,
    cachedAndBypassedResponsesEquivalent: true,
  };
  return toStableJson(withoutCacheMarker(warm.body));
}

function percentile(sortedValues, rank) {
  if (sortedValues.length === 0) return null;
  const index = Math.max(0, Math.ceil((rank / 100) * sortedValues.length) - 1);
  return sortedValues[index];
}

function summarizeLatency(values) {
  if (values.length === 0) {
    return { averageMs: null, p50Ms: null, p95Ms: null, p99Ms: null, samples: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  return {
    averageMs: round(values.reduce((sum, value) => sum + value, 0) / values.length),
    p50Ms: round(percentile(sorted, 50)),
    p95Ms: round(percentile(sorted, 95)),
    p99Ms: round(percentile(sorted, 99)),
    samples: values.length,
  };
}

function autocannonRun(endpoint, mode, expectedSemanticResponse, durationSeconds) {
  return new Promise((resolve, reject) => {
    const latencies = [];
    let responseCount = 0;
    let successfulResponses = 0;
    let invalidResponses = 0;
    let cacheMarkerMismatches = 0;
    const expectedCached = mode === 'enabled';
    const headers = {
      accept: 'application/json',
      cookie: accessCookie,
      [BENCHMARK_HEADER]: '1',
    };
    if (endpoint.payload) headers['content-type'] = 'application/json';
    if (mode === 'bypassed') headers[BYPASS_HEADER] = '1';

    const request = {
      method: endpoint.method,
      path: endpoint.route,
      headers,
      onResponse(statusCode, body) {
        responseCount += 1;
        if (statusCode < 200 || statusCode >= 300) return;
        successfulResponses += 1;
        try {
          const payload = JSON.parse(body);
          if (
            payload.cached !== expectedCached ||
            toStableJson(withoutCacheMarker(payload)) !== expectedSemanticResponse
          ) {
            cacheMarkerMismatches += 1;
          }
        } catch {
          invalidResponses += 1;
        }
      },
    };
    if (endpoint.payload) request.body = JSON.stringify(endpoint.payload);

    const startedAt = new Date().toISOString();
    const instance = autocannon({
      url: endpoint.url,
      connections: CONNECTIONS,
      duration: durationSeconds,
      pipelining: 1,
      timeout: 15,
      requests: [request],
      setupClient(client) {
        client.setHeaders(headers);
      },
    }, (error, result) => {
      if (error) {
        reject(new Error(`${endpoint.id} ${mode} Autocannon run failed.`));
        return;
      }

      const sortedLatencies = latencies;
      const totalRequests = result.requests?.sent ?? 0;
      const transportErrors = result.errors || 0;
      const completedRequests = responseCount + transportErrors;
      const failedRequests = Math.max(0, responseCount - successfulResponses) + transportErrors;
      const pendingAtStop = Math.max(0, totalRequests - completedRequests);
      const actualDuration = result.duration || durationSeconds;
      resolve({
        endpoint: endpoint.id,
        method: endpoint.method,
        cacheMode: mode,
        connections: CONNECTIONS,
        configuredDurationSeconds: durationSeconds,
        measuredDurationSeconds: round(actualDuration),
        totalRequests,
        completedRequests,
        successfulRequests: successfulResponses,
        failedRequests,
        pendingAtStop,
        requestsPerSecond: round(completedRequests / actualDuration),
        attemptedRequestsPerSecond: round(totalRequests / actualDuration),
        successfulRequestsPerSecond: round(successfulResponses / actualDuration),
        httpErrorRatePercent: completedRequests === 0
          ? null
          : round((failedRequests / completedRequests) * 100),
        latency: summarizeLatency(sortedLatencies),
        redisMetrics: null,
        validation: {
          responseCount,
          invalidResponses,
          cacheMarkerMismatches,
          responsesMatchedExpectedPayload: invalidResponses === 0 && cacheMarkerMismatches === 0,
        },
        autocannon: {
          errors: result.errors,
          timeouts: result.timeouts,
          resets: result.resets,
          non2xx: result.non2xx,
        },
        startedAt,
        finishedAt: new Date().toISOString(),
      });
    });

    instance.on('response', (client, statusCode, bytes, responseTime) => {
      latencies.push(responseTime);
    });
  });
}

async function runMode(endpoint, mode, semanticBaseline) {
  const warmup = await autocannonRun(endpoint, mode, semanticBaseline, WARMUP_SECONDS);
  assert(
    warmup.validation.responsesMatchedExpectedPayload && warmup.successfulRequests > 0,
    `${endpoint.id} ${mode} warm-up produced unexpected responses.`
  );
  await resetMetrics();

  const measurement = await autocannonRun(endpoint, mode, semanticBaseline, DURATION_SECONDS);
  measurement.redisMetrics = await getMetrics();

  if (mode === 'enabled') {
    assert(measurement.redisMetrics.hits > 0, `${endpoint.id} measured run produced no cache hits.`);
    assert(measurement.redisMetrics.redisErrors === 0, `${endpoint.id} measured run encountered Redis errors.`);
  } else {
    assert(
      measurement.redisMetrics.totalLookups === 0,
      `${endpoint.id} bypassed run performed cache lookups.`
    );
  }
  assert(
    measurement.validation.responsesMatchedExpectedPayload,
    `${endpoint.id} ${mode} measurement returned unexpected response data.`
  );
  return measurement;
}

async function reservePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function startBackend(mongoUri, redisUrl, secret) {
  const port = await reservePort();
  apiBaseUrl = `http://127.0.0.1:${port}`;
  isolatedWorkingDirectory = await mkdtemp(path.join(tmpdir(), `teamforge-benchmark-${benchmarkId}-`));
  await writeFile(path.join(isolatedWorkingDirectory, '.env'), '', { flag: 'wx' });
  const childEnv = {};
  for (const key of [
    'PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'HOME',
    'APPDATA', 'LOCALAPPDATA',
  ]) {
    if (process.env[key]) childEnv[key] = process.env[key];
  }
  backendProcess = spawn(
    process.execPath,
    [path.join(SCRIPT_DIR, 'benchmark-api-server.mjs')],
    {
      cwd: isolatedWorkingDirectory,
      env: {
        ...childEnv,
        NODE_ENV: 'development',
        PORT: String(port),
        MONGO_URI: mongoUri,
        REDIS_URL: redisUrl,
        ACCESS_TOKEN_SECRET: secret,
        REFRESH_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
        TEAMFORGE_BENCHMARK_DETERMINISTIC_QA: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  let output = '';
  backendProcess.stdout.on('data', chunk => {
    output = `${output}${chunk.toString()}`.slice(-8000);
  });
  backendProcess.stderr.on('data', chunk => {
    output = `${output}${chunk.toString()}`.slice(-8000);
  });

  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (backendProcess.exitCode !== null) {
      throw new Error('Isolated backend exited before becoming ready.');
    }
    if (output.includes('MongoDB Connected:')) {
      try {
        const response = await fetch(`${apiBaseUrl}/api/health`, {
          signal: AbortSignal.timeout(1000),
        });
        if (response.ok) return;
      } catch {
        // Continue waiting until the isolated backend responds.
      }
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('Isolated backend did not become ready within 60 seconds.');
}

async function seedMongoFixtures(mongoUri, secret) {
  process.env.ACCESS_TOKEN_SECRET = secret;
  await mongoose.connect(mongoUri);
  const [{ default: User }, { default: Workspace }, { default: Project }, { default: Task }] =
    await Promise.all([
      import('../src/models/User.js'),
      import('../src/models/Workspace.js'),
      import('../src/models/Project.js'),
      import('../src/models/Task.js'),
    ]);

  const user = await User.create({
    username: `api-bench-${benchmarkId}`,
    email: `api-bench-${benchmarkId}@example.invalid`,
    password: crypto.randomBytes(32).toString('hex'),
  });
  const workspace = await Workspace.create({
    name: `API benchmark ${benchmarkId}`,
    slug: `api-benchmark-${benchmarkId}`,
    owner: user._id,
    members: [{ user: user._id, role: 'admin' }],
  });
  for (let repeat = 0; repeat < REPEATS; repeat += 1) {
    const project = await Project.create({
      name: `Benchmark project ${repeat + 1}`,
      description: 'Isolated API cache benchmark fixture.',
      workspace: workspace._id,
      columns: [
        { id: 'todo', name: 'To do', order: 0 },
        { id: 'doing', name: 'In progress', order: 1 },
        { id: 'done', name: 'Done', order: 2 },
      ],
    });
    fixtureProjects.push(project);
    const tasks = Array.from({ length: 10 }, (_, index) => ({
      title: `Benchmark task ${index + 1}`,
      description: 'Isolated board response fixture.',
      project: project._id,
      columnId: ['todo', 'doing', 'done'][index % 3],
      order: index,
      assignedTo: user._id,
      priority: ['low', 'medium', 'high'][index % 3],
    }));
    await Task.insertMany(tasks);
  }

  const { generateAccessToken } = await import('../src/utils/generateToken.js');
  accessCookie = `token=${encodeURIComponent(generateAccessToken(user._id))}`;
}

async function connectBenchmarkRedis(redisUrl) {
  redisAdmin = new Redis(redisUrl, {
    lazyConnect: true,
    connectTimeout: 5000,
    maxRetriesPerRequest: 1,
    retryStrategy: attempt => attempt <= 2 ? 200 : null,
  });
  redisAdmin.on('error', () => {});
  try {
    await redisAdmin.connect();
    const response = await redisAdmin.ping();
    assert(redisAdmin.status === 'ready' && response === 'PONG', 'Dedicated benchmark Redis did not respond to PING.');
    await redisAdmin.quit();
    redisAdmin = null;
  } catch {
    if (redisAdmin) redisAdmin.disconnect();
    redisAdmin = null;
    throw new Error('Could not connect to the dedicated benchmark Redis instance.');
  }
  report.verification.redisPingSucceeded = true;
}

function average(values) {
  const available = values.filter(value => typeof value === 'number' && Number.isFinite(value));
  if (available.length === 0) return null;
  return round(available.reduce((sum, value) => sum + value, 0) / available.length);
}

function buildSummaries() {
  report.summaries = [];
  report.comparisons = [];
  const endpointIds = [...new Set(report.measurements.map(row => row.endpoint))];
  for (const endpoint of endpointIds) {
    for (const mode of ['enabled', 'bypassed']) {
      const runs = report.measurements.filter(row =>
        row.endpoint === endpoint && row.cacheMode === mode
      );
      if (runs.length === 0) continue;
      const hits = runs.reduce((sum, row) => sum + row.redisMetrics.hits, 0);
      const misses = runs.reduce((sum, row) => sum + row.redisMetrics.misses, 0);
      const lookups = hits + misses;
      report.summaries.push({
        endpoint,
        cacheMode: mode,
        completedRuns: runs.length,
        averagesAcrossRuns: {
          totalRequests: average(runs.map(row => row.totalRequests)),
          completedRequests: average(runs.map(row => row.completedRequests)),
          successfulRequests: average(runs.map(row => row.successfulRequests)),
          failedRequests: average(runs.map(row => row.failedRequests)),
          pendingAtStop: average(runs.map(row => row.pendingAtStop)),
          requestsPerSecond: average(runs.map(row => row.requestsPerSecond)),
          attemptedRequestsPerSecond: average(runs.map(row => row.attemptedRequestsPerSecond)),
          successfulRequestsPerSecond: average(runs.map(row => row.successfulRequestsPerSecond)),
          httpErrorRatePercent: average(runs.map(row => row.httpErrorRatePercent)),
          averageLatencyMs: average(runs.map(row => row.latency.averageMs)),
          p50LatencyMs: average(runs.map(row => row.latency.p50Ms)),
          p95LatencyMs: average(runs.map(row => row.latency.p95Ms)),
          p99LatencyMs: average(runs.map(row => row.latency.p99Ms)),
        },
        redisMetrics: {
          hits,
          misses,
          totalLookups: lookups,
          hitRatePercent: lookups === 0 ? null : round((hits / lookups) * 100),
          redisErrors: runs.reduce((sum, row) => sum + row.redisMetrics.redisErrors, 0),
        },
      });
    }

    const pairedRuns = report.measurements
      .filter(row => row.endpoint === endpoint && row.cacheMode === 'enabled')
      .map(enabledRun => ({
        enabled: enabledRun,
        bypassed: report.measurements.find(row =>
          row.endpoint === endpoint &&
          row.cacheMode === 'bypassed' &&
          row.repeat === enabledRun.repeat
        ),
      }))
      .filter(pair => pair.bypassed);
    const latencyFields = {
      average: 'averageMs',
      p50: 'p50Ms',
      p95: 'p95Ms',
      p99: 'p99Ms',
    };
    const enabledLatencies = Object.fromEntries(Object.entries(latencyFields).map(([label, field]) => [
      label,
      average(pairedRuns.map(pair => pair.enabled.latency[field])),
    ]));
    const bypassedLatencies = Object.fromEntries(Object.entries(latencyFields).map(([label, field]) => [
      label,
      average(pairedRuns.map(pair => pair.bypassed.latency[field])),
    ]));
    const latencyReductionPercent = Object.fromEntries(Object.keys(latencyFields).map(label => [
      label,
      typeof enabledLatencies[label] === 'number' &&
        typeof bypassedLatencies[label] === 'number' && bypassedLatencies[label] > 0
        ? round(((bypassedLatencies[label] - enabledLatencies[label]) / bypassedLatencies[label]) * 100)
        : null,
    ]));
    const enabledRps = average(pairedRuns.map(pair => pair.enabled.requestsPerSecond));
    const bypassedRps = average(pairedRuns.map(pair => pair.bypassed.requestsPerSecond));
    const comparisonValid = pairedRuns.length > 0 && pairedRuns.every(pair =>
      pair.enabled.validation.responsesMatchedExpectedPayload &&
      pair.bypassed.validation.responsesMatchedExpectedPayload &&
      pair.enabled.httpErrorRatePercent === 0 &&
      pair.bypassed.httpErrorRatePercent === 0
    );
    report.comparisons.push({
      endpoint,
      completedPairedRuns: pairedRuns.length,
      comparisonStatus: pairedRuns.length === 0
        ? 'incomplete'
        : comparisonValid ? 'valid' : 'completed-with-errors',
      meanAverageLatencyMs: {
        cacheEnabled: enabledLatencies.average,
        cacheBypassed: bypassedLatencies.average,
      },
      meanLatencyMs: {
        cacheEnabled: enabledLatencies,
        cacheBypassed: bypassedLatencies,
      },
      latencyReductionPercent,
      latencyImprovementPercent: comparisonValid &&
        typeof enabledLatencies.average === 'number' &&
        typeof bypassedLatencies.average === 'number' && bypassedLatencies.average > 0
        ? round(((bypassedLatencies.average - enabledLatencies.average) / bypassedLatencies.average) * 100)
        : null,
      throughput: {
        cacheEnabledRequestsPerSecond: enabledRps,
        cacheBypassedRequestsPerSecond: bypassedRps,
        differenceRequestsPerSecond: typeof enabledRps === 'number' && typeof bypassedRps === 'number'
          ? round(enabledRps - bypassedRps)
          : null,
        differencePercent: typeof enabledRps === 'number' &&
          typeof bypassedRps === 'number' && bypassedRps > 0
          ? round(((enabledRps - bypassedRps) / bypassedRps) * 100)
          : null,
      },
    });
  }
}

const CSV_COLUMNS = [
  'endpoint', 'cacheMode', 'repeat', 'connections', 'configuredDurationSeconds',
  'measuredDurationSeconds', 'totalRequests', 'completedRequests', 'successfulRequests',
  'failedRequests', 'pendingAtStop', 'requestsPerSecond', 'attemptedRequestsPerSecond',
  'successfulRequestsPerSecond', 'httpErrorRatePercent',
  'averageLatencyMs', 'p50LatencyMs', 'p95LatencyMs', 'p99LatencyMs',
  'latencySamples', 'cacheHits', 'cacheMisses', 'cacheTotalLookups',
  'cacheHitRatePercent', 'redisErrors', 'autocannonErrors', 'autocannonTimeouts',
  'autocannonResets', 'responseValidationPassed',
];

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function reportCsv() {
  const lines = [CSV_COLUMNS.join(',')];
  report.measurements.forEach(row => {
    const values = {
      endpoint: row.endpoint,
      cacheMode: row.cacheMode,
      repeat: row.repeat,
      connections: row.connections,
      configuredDurationSeconds: row.configuredDurationSeconds,
      measuredDurationSeconds: row.measuredDurationSeconds,
      totalRequests: row.totalRequests,
      completedRequests: row.completedRequests,
      successfulRequests: row.successfulRequests,
      failedRequests: row.failedRequests,
      pendingAtStop: row.pendingAtStop,
      requestsPerSecond: row.requestsPerSecond,
      attemptedRequestsPerSecond: row.attemptedRequestsPerSecond,
      successfulRequestsPerSecond: row.successfulRequestsPerSecond,
      httpErrorRatePercent: row.httpErrorRatePercent,
      averageLatencyMs: row.latency.averageMs,
      p50LatencyMs: row.latency.p50Ms,
      p95LatencyMs: row.latency.p95Ms,
      p99LatencyMs: row.latency.p99Ms,
      latencySamples: row.latency.samples,
      cacheHits: row.redisMetrics.hits,
      cacheMisses: row.redisMetrics.misses,
      cacheTotalLookups: row.redisMetrics.totalLookups,
      cacheHitRatePercent: row.redisMetrics.hitRatePercent,
      redisErrors: row.redisMetrics.redisErrors,
      autocannonErrors: row.autocannon.errors,
      autocannonTimeouts: row.autocannon.timeouts,
      autocannonResets: row.autocannon.resets,
      responseValidationPassed: row.validation.responsesMatchedExpectedPayload,
    };
    lines.push(CSV_COLUMNS.map(column => csvEscape(values[column])).join(','));
  });
  return `${lines.join('\n')}\n`;
}

async function saveReports() {
  buildSummaries();
  await mkdir(path.dirname(jsonOutput), { recursive: true });
  await mkdir(path.dirname(csvOutput), { recursive: true });
  await Promise.all([
    writeFile(jsonOutput, `${JSON.stringify(report, null, 2)}\n`, 'utf8'),
    writeFile(csvOutput, reportCsv(), 'utf8'),
  ]);
}

async function ensureOutputPathsUnused() {
  assert(jsonOutput !== csvOutput, 'JSON and CSV output paths must be different.');
  for (const outputPath of [jsonOutput, csvOutput]) {
    try {
      await access(outputPath);
      throw new Error(`Refusing to overwrite an existing benchmark result: ${outputPath}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

async function stopBackend() {
  if (!backendProcess || backendProcess.exitCode !== null || backendProcess.signalCode !== null) return true;
  return new Promise(resolve => {
    let forceTimer;
    let exitTimer;
    const finish = stopped => {
      clearTimeout(forceTimer);
      clearTimeout(exitTimer);
      resolve(stopped);
    };
    backendProcess.once('exit', () => finish(true));
    forceTimer = setTimeout(() => {
      backendProcess.kill('SIGKILL');
      exitTimer = setTimeout(
        () => finish(backendProcess.exitCode !== null || backendProcess.signalCode !== null),
        2000
      );
    }, 5000);
    backendProcess.kill('SIGTERM');
  });
}

async function cleanup() {
  let backendStopped = true;
  try {
    backendStopped = await stopBackend();
  } catch {
    backendStopped = false;
  }
  let redisKeysDeleted = true;
  if (redisKeys.length && benchmarkRedisUrl) {
    const cleanupClient = new Redis(benchmarkRedisUrl, {
      lazyConnect: true,
      connectTimeout: 5000,
      maxRetriesPerRequest: 1,
      retryStrategy: attempt => attempt <= 2 ? 200 : null,
    });
    cleanupClient.on('error', () => {});
    try {
      await cleanupClient.connect();
      await cleanupClient.del(...redisKeys);
      await cleanupClient.quit();
    } catch {
      redisKeysDeleted = false;
      cleanupClient.disconnect();
    }
  } else if (redisAdmin) {
    if (redisKeys.length) {
      try {
        await redisAdmin.del(...redisKeys);
      } catch {
        redisKeysDeleted = false;
      }
    }
    try {
      await redisAdmin.quit();
    } catch {
      redisAdmin.disconnect();
    }
  }
  let mongooseDisconnected = true;
  if (mongoose.connection.readyState !== 0) {
    try {
      await mongoose.disconnect();
    } catch {
      mongooseDisconnected = false;
    }
  }
  let ephemeralMongoStopped = true;
  if (mongoServer) {
    try {
      await mongoServer.stop();
    } catch {
      ephemeralMongoStopped = false;
    }
  }
  let isolatedDirectoryRemoved = true;
  if (isolatedWorkingDirectory) {
    try {
      await unlink(path.join(isolatedWorkingDirectory, '.env'));
    } catch {
      isolatedDirectoryRemoved = false;
    }
    try {
      await rmdir(isolatedWorkingDirectory);
    } catch {
      isolatedDirectoryRemoved = false;
    }
  }
  report.cleanup = {
    backendStopped,
    redisKeysDeleted,
    mongooseDisconnected,
    ephemeralMongoStopped,
    isolatedDirectoryRemoved,
  };
  if (Object.values(report.cleanup).some(result => !result)) {
    report.status = 'failed';
    report.failure ||= 'Benchmark cleanup did not complete successfully.';
    process.exitCode = 1;
  }
}

async function main() {
  const redisUrl = validateRedisUrl();
  benchmarkRedisUrl = redisUrl;
  await ensureOutputPathsUnused();
  const secret = crypto.randomBytes(48).toString('hex');
  const mongoDbName = `teamforge_api_benchmark_${benchmarkId.replace(/-/g, '')}`;

  try {
    await connectBenchmarkRedis(redisUrl);
    mongoServer = await MongoMemoryServer.create({ instance: { dbName: mongoDbName } });
    const mongoUri = mongoServer.getUri(mongoDbName);
    await seedMongoFixtures(mongoUri, secret);
    report.verification.seededTemporaryUser = true;
    report.verification.seededWorkspaceMembership = true;
    report.verification.seededProjectsAndTasks = fixtureProjects.length === REPEATS;
    await startBackend(mongoUri, redisUrl, secret);
    report.verification.isolatedBackendReady = true;

    for (let repeat = 0; repeat < REPEATS; repeat += 1) {
      const question = `TeamForge deterministic benchmark question ${benchmarkId} ${repeat + 1}`;
      const endpoints = [
        makeEndpoint(fixtureProjects[repeat]),
        makeEndpoint(null, question),
      ];

      for (const endpoint of endpoints) {
        redisKeys.push(cacheKeyFor(endpoint, endpoint.projectId, endpoint.payload?.question));
        const semanticBaseline = await verifyCacheAndResponseModes(endpoint, repeat + 1);

        for (const mode of ['enabled', 'bypassed']) {
          const measurement = await runMode(endpoint, mode, semanticBaseline);
          measurement.repeat = repeat + 1;
          measurement.redisMetrics.hitRatePercent = measurement.redisMetrics.totalLookups === 0
            ? null
            : round((measurement.redisMetrics.hits / measurement.redisMetrics.totalLookups) * 100);
          report.measurements.push(measurement);
          await saveReports();
          console.log(
            `${endpoint.id} ${mode} run ${repeat + 1}/${REPEATS}: ` +
            `${measurement.totalRequests} requests, ${measurement.requestsPerSecond} req/s`
          );
        }
      }
    }
    report.status = 'complete';
    report.finishedAt = new Date().toISOString();
  } catch (error) {
    report.status = 'failed';
    report.finishedAt = new Date().toISOString();
    report.failure = error.message || 'Benchmark failed.';
    throw error;
  } finally {
    await cleanup();
    await saveReports();
    console.log(`JSON results: ${jsonOutput}`);
    console.log(`CSV results: ${csvOutput}`);
  }
}

main().catch(error => {
  console.error(`API cache benchmark failed: ${error.message}`);
  process.exitCode = 1;
});
