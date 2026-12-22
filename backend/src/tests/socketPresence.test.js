import { createServer } from 'node:http';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { io as createSocketClient } from 'socket.io-client';
import User from '../models/User.js';
import { initSocket } from '../config/socket.js';

const ACCESS_TOKEN_SECRET = 'socket-presence-test-secret';
const PRESENCE_TIMEOUT_MS = 1500;

let server;
let socketServer;
let baseUrl;
let userCounter = 0;
const clients = [];

const createAuthenticatedClient = async (existingToken) => {
  userCounter += 1;
  let token = existingToken;
  if (!token) {
    const user = await User.create({
      username: `socket-test-${Date.now()}-${userCounter}`,
      email: `socket-test-${Date.now()}-${userCounter}@example.com`,
      password: 'not-used-by-this-test',
    });
    token = jwt.sign(
      { id: user._id.toString() },
      ACCESS_TOKEN_SECRET,
      { expiresIn: '15m' }
    );
  }
  const socket = createSocketClient(baseUrl, {
    autoConnect: false,
    forceNew: true,
    reconnection: false,
    transports: ['websocket'],
    extraHeaders: { Cookie: `token=${token}` },
  });
  socket.testToken = token;
  clients.push(socket);

  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Socket connection timed out')), 3000);
    socket.once('connect', () => {
      clearTimeout(timeout);
      resolve();
    });
    socket.once('connect_error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    socket.connect();
  });

  return socket;
};

const waitForPresenceCount = (socket, count) => new Promise((resolve, reject) => {
  const timeout = setTimeout(() => {
    socket.off('presence:update', listener);
    reject(new Error(`Timed out waiting for presence count ${count}`));
  }, PRESENCE_TIMEOUT_MS);
  const listener = (payload) => {
    if (payload.count !== count) return;
    clearTimeout(timeout);
    socket.off('presence:update', listener);
    resolve(payload);
  };
  socket.on('presence:update', listener);
});

const expectNoPresenceUpdates = async (socket, durationMs = 100) => {
  const events = [];
  const listener = (payload) => events.push(payload);
  socket.on('presence:update', listener);
  await new Promise((resolve) => setTimeout(resolve, durationMs));
  socket.off('presence:update', listener);
  expect(events).toHaveLength(0);
};

const joinProject = (socket, projectId, count = 1) => {
  const event = waitForPresenceCount(socket, count);
  socket.emit('project:join', projectId);
  return event;
};

const originalAccessTokenSecret = process.env.ACCESS_TOKEN_SECRET;

beforeAll(() => {
  process.env.ACCESS_TOKEN_SECRET = ACCESS_TOKEN_SECRET;
});

beforeEach(async () => {
  server = createServer();
  socketServer = initSocket(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  for (const socket of clients.splice(0)) socket.disconnect();
  if (socketServer) await socketServer.close();
  socketServer = null;
  server = null;
});

afterAll(() => {
  if (originalAccessTokenSecret === undefined) delete process.env.ACCESS_TOKEN_SECRET;
  else process.env.ACCESS_TOKEN_SECRET = originalAccessTokenSecret;
});

describe('Socket.IO project presence', () => {
  it('does not rebroadcast repeated joins or additional tabs for an existing user', async () => {
    const projectId = new mongoose.Types.ObjectId().toString();
    const firstTab = await createAuthenticatedClient();
    const secondTab = await createAuthenticatedClient(firstTab.testToken);

    await joinProject(firstTab, projectId);

    const firstTabEvents = [];
    const secondTabEvents = [];
    firstTab.on('presence:update', (payload) => firstTabEvents.push(payload));
    secondTab.on('presence:update', (payload) => secondTabEvents.push(payload));

    firstTab.emit('project:join', projectId);
    await new Promise((resolve) => setTimeout(resolve, 75));
    secondTab.emit('project:join', projectId);
    await new Promise((resolve) => setTimeout(resolve, 75));

    expect(firstTabEvents).toHaveLength(0);
    expect(secondTabEvents).toHaveLength(0);
  });

  it('tracks multiple sockets for a user and broadcasts only when the last tab leaves', async () => {
    const projectId = new mongoose.Types.ObjectId().toString();
    const firstTab = await createAuthenticatedClient();
    const secondTab = await createAuthenticatedClient(firstTab.testToken);
    const observer = await createAuthenticatedClient();

    await joinProject(firstTab, projectId);
    firstTab.emit('project:join', projectId);
    await new Promise((resolve) => setTimeout(resolve, 60));
    secondTab.emit('project:join', projectId);
    await new Promise((resolve) => setTimeout(resolve, 60));

    const observerJoin = waitForPresenceCount(observer, 2);
    observer.emit('project:join', projectId);
    await observerJoin;

    const observerEvents = [];
    observer.on('presence:update', (payload) => observerEvents.push(payload));

    firstTab.emit('project:leave', projectId);
    await expectNoPresenceUpdates(observer);
    firstTab.disconnect();
    await expectNoPresenceUpdates(observer);

    const lastTabDisconnect = waitForPresenceCount(observer, 1);
    secondTab.disconnect();
    const payload = await lastTabDisconnect;
    expect(payload).toEqual({ projectId, count: 1 });
    expect(observerEvents).toHaveLength(1);
  });

  it('batches simultaneous joins into one compatible final-count update', async () => {
    const projectId = new mongoose.Types.ObjectId().toString();
    const first = await createAuthenticatedClient();
    const second = await createAuthenticatedClient();
    const events = [[], []];
    first.on('presence:update', (payload) => events[0].push(payload));
    second.on('presence:update', (payload) => events[1].push(payload));
    const firstFinal = waitForPresenceCount(first, 2);
    const secondFinal = waitForPresenceCount(second, 2);

    first.emit('project:join', projectId);
    second.emit('project:join', projectId);

    const [firstPayload, secondPayload] = await Promise.all([firstFinal, secondFinal]);
    expect(firstPayload).toEqual({ projectId, count: 2 });
    expect(secondPayload).toEqual({ projectId, count: 2 });
    expect(events[0]).toHaveLength(1);
    expect(events[1]).toHaveLength(1);
  });

  it('removes a socket from the prior project when it switches projects', async () => {
    const oldProjectId = new mongoose.Types.ObjectId().toString();
    const newProjectId = new mongoose.Types.ObjectId().toString();
    const movingSocket = await createAuthenticatedClient();
    const oldProjectObserver = await createAuthenticatedClient();

    await joinProject(movingSocket, oldProjectId);
    const observerJoined = waitForPresenceCount(oldProjectObserver, 2);
    oldProjectObserver.emit('project:join', oldProjectId);
    await observerJoined;

    const oldProjectCount = waitForPresenceCount(oldProjectObserver, 1);
    movingSocket.emit('project:join', newProjectId);
    await oldProjectCount;
  });

  it('clears pending presence timers when the HTTP server closes', async () => {
    const projectId = new mongoose.Types.ObjectId().toString();
    const socket = await createAuthenticatedClient();
    socket.emit('project:join', projectId);

    await socketServer.close();
    socketServer = null;
    await new Promise((resolve) => setTimeout(resolve, 75));
  });
});
