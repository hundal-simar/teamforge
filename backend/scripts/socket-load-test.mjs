import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { io as createSocketClient } from 'socket.io-client';

const require = createRequire(import.meta.url);
const pidusage = require('pidusage');
const backendRoot = fileURLToPath(new URL('../', import.meta.url));
const CONNECTION_LEVELS = [25, 50, 100, 200, 500];
const STARTUP_TIMEOUT_MS = 60_000;
const EVENT_TIMEOUT_MS = 30_000;
const JOIN_ACK_TIMEOUT_MS = 500;
const CLIENT_CONNECT_TIMEOUT_MS = 30_000;

dotenv.config({ path: path.join(backendRoot, '.env') });

const percentile = (values, rank) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(rank / 100 * sorted.length) - 1)];
};

const summarize = (values) => {
  if (!values.length) return { averageMs: null, p50Ms: null, p95Ms: null, p99Ms: null, samples: 0 };
  return {
    averageMs: Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(2)),
    p50Ms: Number(percentile(values, 50).toFixed(2)),
    p95Ms: Number(percentile(values, 95).toFixed(2)),
    p99Ms: Number(percentile(values, 99).toFixed(2)),
    samples: values.length,
  };
};

const outputPath = process.env.SOCKET_LOAD_OUTPUT
  ? path.resolve(process.env.SOCKET_LOAD_OUTPUT)
  : path.join(backendRoot, 'benchmarks', 'socket-load-results.json');

const saveReport = async (report) => {
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
};

const getAvailablePort = async () => {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
};

const waitForBackend = async (child, startupState, port) => {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  const healthUrl = `http://127.0.0.1:${port}/api/health`;

  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('Temporary backend exited during startup');
    if (startupState.databaseConnected) {
      try {
        const response = await fetch(healthUrl, { signal: AbortSignal.timeout(1000) });
        if (response.ok) return;
      } catch {
        // The child can connect to MongoDB before its HTTP listener is ready.
      }
    }
    await delay(200);
  }

  throw new Error('Temporary backend did not become ready in time');
};

const startBackend = async (mongoUri, report) => {
  const port = await getAvailablePort();
  const startupState = { databaseConnected: false };
  const child = spawn(process.execPath, ['server.js'], {
    cwd: backendRoot,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      MONGO_URI: mongoUri,
      PORT: String(port),
      ACCESS_TOKEN_SECRET: process.env.ACCESS_TOKEN_SECRET,
      REFRESH_TOKEN_SECRET: randomBytes(32).toString('hex'),
      CLIENT_URL: `http://127.0.0.1:${port}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (text) => {
    if (text.includes('MongoDB Connected:')) startupState.databaseConnected = true;
  });
  child.stderr.on('data', () => {});

  await waitForBackend(child, startupState, port);
  report.backend = { started: true, isolatedTestMode: true };
  return { child, baseUrl: `http://127.0.0.1:${port}` };
};

const stopBackend = async (child) => {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await Promise.race([once(child, 'exit'), delay(5000)]);
  if (child.exitCode === null) child.kill('SIGKILL');
};

const sampleProcess = async (pid) => {
  try {
    const stats = await pidusage(pid);
    return { cpuPercent: stats.cpu, memoryBytes: stats.memory };
  } catch {
    return null;
  }
};

const startResourceSampler = (pid) => {
  const samples = [];
  let pending = Promise.resolve();
  const takeSample = () => {
    pending = pending.then(async () => {
      const sample = await sampleProcess(pid);
      if (sample) samples.push(sample);
    });
  };

  takeSample();
  const timer = setInterval(takeSample, 1000);
  return {
    async stop() {
      clearInterval(timer);
      await pending;
      return samples;
    },
  };
};

const summarizeResources = (samples) => {
  if (!samples.length) return { available: false, samples: 0 };
  const cpu = samples.map(({ cpuPercent }) => cpuPercent);
  const memory = samples.map(({ memoryBytes }) => memoryBytes);
  return {
    available: true,
    samples: samples.length,
    cpuPercent: {
      average: Number((cpu.reduce((sum, value) => sum + value, 0) / cpu.length).toFixed(2)),
      max: Number(Math.max(...cpu).toFixed(2)),
    },
    memoryBytes: {
      average: Math.round(memory.reduce((sum, value) => sum + value, 0) / memory.length),
      max: Math.max(...memory),
    },
  };
};

const connectClient = (baseUrl, token) => new Promise((resolve) => {
  const socket = createSocketClient(baseUrl, {
    autoConnect: false,
    forceNew: true,
    reconnection: false,
    timeout: CLIENT_CONNECT_TIMEOUT_MS - 1000,
    transports: ['websocket'],
    extraHeaders: { Cookie: `token=${token}` },
  });
  let complete = false;
  const finish = (connected, failureReason = null) => {
    if (complete) return;
    complete = true;
    clearTimeout(timer);
    if (!connected) socket.disconnect();
    resolve({ socket, connected, failureReason });
  };
  const timer = setTimeout(
    () => finish(false, 'connection_timeout'),
    CLIENT_CONNECT_TIMEOUT_MS
  );
  socket.once('connect', () => finish(true));
  socket.once('connect_error', () => finish(false, 'connect_error'));
  socket.connect();
});

const connectClients = async (baseUrl, fixtures, count) => {
  const results = await Promise.all(
    fixtures.clients.slice(0, count).map(async ({ token, userId }) => ({
      ...(await connectClient(baseUrl, token)),
      userId,
    }))
  );
  const clients = results
    .filter(({ connected }) => connected)
    .map(({ socket, userId }) => ({ socket, userId }));
  const failed = results.length - clients.length;
  const failedReasons = results
    .filter(({ connected }) => !connected)
    .reduce((counts, { failureReason }) => {
      counts[failureReason] = (counts[failureReason] || 0) + 1;
      return counts;
    }, {});
  return { clients, failed, failedReasons };
};

const joinProjectAndMeasure = async (clients, projectId) => {
  const joinedAt = new Map();
  const firstPresence = new Map();
  const finalPresence = new Map();
  const ackWaiters = [];

  for (const socket of clients) {
    socket.on('presence:update', (payload) => {
      const receivedAt = performance.now();
      const state = joinedAt.get(socket.id);
      if (!state || payload.projectId !== projectId) return;
      if (!firstPresence.has(socket.id)) firstPresence.set(socket.id, receivedAt - state.sentAt);
      if (payload.count >= clients.length && !finalPresence.has(socket.id)) {
        finalPresence.set(socket.id, {
          latencyMs: receivedAt - state.sentAt,
          count: payload.count,
        });
      }
    });
  }

  for (const socket of clients) {
    const ack = new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), JOIN_ACK_TIMEOUT_MS);
      joinedAt.set(socket.id, { sentAt: performance.now() });
      socket.emit('project:join', projectId, () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    ackWaiters.push(ack);
  }

  const deadline = Date.now() + EVENT_TIMEOUT_MS;
  while (finalPresence.size < clients.length && Date.now() < deadline) await delay(20);
  const acknowledgements = await Promise.all(ackWaiters);
  const latencies = [...finalPresence.values()].map(({ latencyMs }) => latencyMs);

  return {
    presenceEventsExpected: clients.length,
    presenceEventsReceived: finalPresence.size,
    presenceDeliveryPercent: clients.length
      ? Number((finalPresence.size / clients.length * 100).toFixed(2))
      : 0,
    presenceLatency: summarize(latencies),
    clientsWithAnyPresenceUpdate: firstPresence.size,
    joinAcknowledgements: {
      requested: clients.length,
      received: acknowledgements.filter(Boolean).length,
      supportedByCurrentServerHandler: acknowledgements.some(Boolean),
    },
  };
};

const triggerNotification = async ({
  baseUrl,
  projectId,
  ownerToken,
  recipient,
  recipientUserId,
  columnId,
}) => {
  let resolveEvent;
  const eventPromise = new Promise((resolve) => { resolveEvent = resolve; });
  const startedAt = performance.now();
  const listener = (notification) => {
    if (notification?.type === 'assignment') resolveEvent({
      notification,
      latencyMs: performance.now() - startedAt,
    });
  };
  recipient.on('notification:new', listener);

  try {
    const response = await fetch(`${baseUrl}/api/projects/${projectId}/tasks`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Cookie: `token=${ownerToken}`,
      },
      body: JSON.stringify({
        title: `Socket load assignment ${randomUUID()}`,
        description: 'Temporary Socket.IO load-test task',
        columnId,
        assignedTo: recipientUserId,
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (response.status !== 201) {
      return { delivered: false, latencyMs: null, taskCreated: false };
    }

    const event = await Promise.race([
      eventPromise,
      delay(EVENT_TIMEOUT_MS).then(() => null),
    ]);

    return {
      delivered: Boolean(event),
      latencyMs: event ? Number(event.latencyMs.toFixed(2)) : null,
      taskCreated: true,
      notificationAcknowledgementSupported: false,
    };
  } finally {
    recipient.off('notification:new', listener);
  }
};

const createFixtures = async (models, generateAccessToken, prefix) => {
  const owner = await models.User.create({
    username: `${prefix}-owner`,
    email: `${prefix}-owner@example.invalid`,
    password: randomBytes(32).toString('hex'),
  });

  const clientDocs = Array.from({ length: Math.max(...CONNECTION_LEVELS) }, (_, index) => ({
    username: `${prefix}-client-${index}`,
    email: `${prefix}-client-${index}@example.invalid`,
    password: randomBytes(32).toString('hex'),
  }));
  const clients = await models.User.insertMany(clientDocs);

  const workspace = await models.Workspace.create({
    name: `${prefix} load-test workspace`,
    slug: `${prefix}-workspace`,
    owner: owner._id,
    members: clients.map((user, index) => ({
      user: user._id,
      role: index === 0 ? 'admin' : 'member',
    })),
  });

  const project = await models.Project.create({
    name: `${prefix} load-test project`,
    description: 'Temporary Socket.IO load-test project',
    workspace: workspace._id,
    columns: [
      { id: 'todo', name: 'To Do', order: 0 },
      { id: 'in-progress', name: 'In Progress', order: 1 },
      { id: 'done', name: 'Done', order: 2 },
    ],
  });

  return {
    owner,
    workspace,
    project,
    clients: clients.map((user) => ({
      userId: user._id.toString(),
      token: generateAccessToken(user._id),
    })),
    ownerToken: generateAccessToken(owner._id),
  };
};

const cleanupFixtures = async (models, fixtures) => {
  if (!fixtures) return;
  const userIds = fixtures.clients.map(({ userId }) => userId);
  const taskIds = await models.Task.find({ project: fixtures.project._id }).distinct('_id');
  await models.Notification.deleteMany({ user: { $in: userIds } });
  await models.ActivityLog.deleteMany({ entityId: { $in: taskIds } });
  await models.Task.deleteMany({ project: fixtures.project._id });
  await models.Project.deleteOne({ _id: fixtures.project._id });
  await models.Workspace.deleteOne({ _id: fixtures.workspace._id });
  await models.User.deleteMany({ _id: { $in: [...userIds, fixtures.owner._id] } });
};

const main = async () => {
  const prefix = `socket-load-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const report = {
    schemaVersion: 1,
    status: 'running',
    startedAt: new Date().toISOString(),
    environment: {
      database: 'ephemeral MongoMemoryServer',
      backendMode: 'NODE_ENV=test',
      levels: CONNECTION_LEVELS,
      productionAuthenticationOrEventLogicChanged: false,
    },
    acknowledgementSupport: {
      projectJoin: 'tested; current handler does not invoke the Socket.IO callback',
      presenceUpdate: 'broadcast event has no acknowledgement protocol',
      notificationNew: 'targeted event has no acknowledgement protocol',
    },
    runs: [],
  };

  let mongo;
  let fixtures;
  let serverProcess;
  let connectedSockets = [];

  try {
    mongo = await MongoMemoryServer.create({ instance: { dbName: `${prefix}-db` } });
    process.env.MONGO_URI = mongo.getUri();
    process.env.ACCESS_TOKEN_SECRET = randomBytes(32).toString('hex');
    process.env.REFRESH_TOKEN_SECRET = randomBytes(32).toString('hex');
    await mongoose.connect(process.env.MONGO_URI);

    const [User, Workspace, Project, Task, Notification, ActivityLog, tokenModule] = await Promise.all([
      import('../src/models/User.js'),
      import('../src/models/Workspace.js'),
      import('../src/models/Project.js'),
      import('../src/models/Task.js'),
      import('../src/models/Notification.js'),
      import('../src/models/ActivityLog.js'),
      import('../src/utils/generateToken.js'),
    ]);
    const models = {
      User: User.default,
      Workspace: Workspace.default,
      Project: Project.default,
      Task: Task.default,
      Notification: Notification.default,
      ActivityLog: ActivityLog.default,
    };
    fixtures = await createFixtures(models, tokenModule.generateAccessToken, prefix);

    const started = await startBackend(process.env.MONGO_URI, report);
    serverProcess = started.child;
    report.runs = [];

    for (const requestedConnections of CONNECTION_LEVELS) {
      const sampler = startResourceSampler(serverProcess.pid);
      const connectionResult = await connectClients(started.baseUrl, fixtures, requestedConnections);
      connectedSockets = connectionResult.clients;

      const sockets = connectedSockets.map(({ socket }) => socket);
      const joined = await joinProjectAndMeasure(sockets, fixtures.project._id.toString());

      let notification;
      if (connectedSockets.length) {
        notification = await triggerNotification({
          baseUrl: started.baseUrl,
          projectId: fixtures.project._id.toString(),
          ownerToken: fixtures.ownerToken,
          recipient: connectedSockets[0].socket,
          recipientUserId: connectedSockets[0].userId,
          columnId: 'todo',
        });
      } else {
        notification = {
          delivered: false,
          latencyMs: null,
          taskCreated: false,
          notificationAcknowledgementSupported: false,
        };
      }

      const resources = summarizeResources(await sampler.stop());
      const run = {
        requestedConnections,
        successfulConnections: connectedSockets.length,
        failedConnections: connectionResult.failed,
        failedConnectionReasons: connectionResult.failedReasons,
        connectionSuccessPercent: Number(
          (connectedSockets.length / requestedConnections * 100).toFixed(2)
        ),
        ...joined,
        notificationEvent: notification,
        serverResources: resources,
      };
      report.runs.push(run);
      await saveReport(report);
      console.log(
        `${requestedConnections} clients: ${run.successfulConnections} connected ` +
        `(${run.connectionSuccessPercent}%), presence ${run.presenceEventsReceived}/${run.presenceEventsExpected}, ` +
        `notification ${notification.delivered ? 'delivered' : 'not delivered'}`
      );

      for (const { socket } of connectedSockets) socket.disconnect();
      connectedSockets = [];
      await delay(500);
    }

  } catch (error) {
    report.status = 'failed';
    report.failure = error.message;
    report.finishedAt = new Date().toISOString();
    throw error;
  } finally {
    for (const { socket } of connectedSockets) socket.disconnect();
    await stopBackend(serverProcess);
    let cleanupError;
    try {
      const [User, Workspace, Project, Task, Notification, ActivityLog] = await Promise.all([
        import('../src/models/User.js'),
        import('../src/models/Workspace.js'),
        import('../src/models/Project.js'),
        import('../src/models/Task.js'),
        import('../src/models/Notification.js'),
        import('../src/models/ActivityLog.js'),
      ]);
      if (fixtures) {
        await cleanupFixtures({
          User: User.default,
          Workspace: Workspace.default,
          Project: Project.default,
          Task: Task.default,
          Notification: Notification.default,
          ActivityLog: ActivityLog.default,
        }, fixtures);
        report.cleanup = { completed: true };
      }
    } catch (error) {
      cleanupError = error;
      report.cleanup = { completed: false };
      report.cleanupError = error.message;
    } finally {
      await mongoose.disconnect();
      if (mongo) await mongo.stop();
    }

    if (cleanupError) report.status = 'failed';
    else if (report.status === 'running') report.status = 'complete';
    report.finishedAt = new Date().toISOString();
    await saveReport(report);
    if (cleanupError) throw cleanupError;
    console.log(`Socket load report saved to ${outputPath}`);
  }
};

if (process.argv.includes('--help')) {
  console.log('Runs Socket.IO load tests against an ephemeral MongoDB and a temporary backend process.');
  console.log('Usage: npm run test:socket-load [-- --help]');
  console.log('Optional output path: SOCKET_LOAD_OUTPUT');
} else {
  main().catch((error) => {
    console.error(`Socket.IO load test stopped: ${error.message}`);
    process.exitCode = 1;
  });
}
