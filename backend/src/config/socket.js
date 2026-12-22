import { Server } from 'socket.io';
import jwt from 'jsonwebtoken';
import * as cookie from 'cookie';
import User from '../models/User.js';

let io;

const PRESENCE_BROADCAST_INTERVAL_MS = 25;

// projectId -> { users: Map<userId, Set<socketId>>, timer, lastBroadcastCount }
const presenceMap = new Map();


export const initSocket = (server) => {
  const socketServer = new Server(server, {
    cors: {
      origin: process.env.CLIENT_URL,
      credentials: true,
    },
  });
  io = socketServer;

  socketServer.use(async (socket, next) => {
    try {
      //console.log(cookie);
      //console.log('handshake hit');
      //console.log('Cookie header:',
      

      const rawCookie = socket.handshake.headers.cookie;
      if (!rawCookie) return next(new Error('No cookies provided'));

      const parsedCookies = cookie.parseCookie(rawCookie);
      //console.log('Parsed cookies:', parsedCookies);
      const token = parsedCookies.token;
      if (!token) return next(new Error('No token provided'));

      const decoded = jwt.verify(token, process.env.ACCESS_TOKEN_SECRET);
      const user = await User.findById(decoded.id).select('-password');
      if (!user) return next(new Error('User not found'));

      socket.user = user;
      next();
    } catch (err) {
       console.error(err);
       next(err);
     // next(new Error('Authentication failed'));
    }
  });

  socketServer.on('connection', (socket) => {
    console.log(`Socket connected: ${socket.user._id}`);

    socket.join(`user:${socket.user._id}`);

    socket.on('project:join', (projectId) => {
      if (socket.currentProjectId && socket.currentProjectId !== projectId) {
        const previousProjectId = socket.currentProjectId;
        socket.leave(`project:${previousProjectId}`);
        socket.currentProjectId = null;
        removeFromPresence(previousProjectId, socket.user._id.toString(), socket.id);
      }

      socket.join(`project:${projectId}`);
      socket.currentProjectId = projectId;
      addToPresence(projectId, socket.user._id.toString(), socket.id);
    });

    socket.on('project:leave', (projectId) => {
      socket.leave(`project:${projectId}`);
      if (socket.currentProjectId === projectId) {
        socket.currentProjectId = null;
        removeFromPresence(projectId, socket.user._id.toString(), socket.id);
      }
    });

    socket.on('disconnect', () => {
      if (socket.currentProjectId) {
        const projectId = socket.currentProjectId;
        socket.currentProjectId = null;
        removeFromPresence(projectId, socket.user._id.toString(), socket.id);
      }
    });

    socket.on('workspace:join', (workspaceId) => {
      socket.join(`workspace:${workspaceId}`);
    });

    socket.on('workspace:leave', (workspaceId) => {
      socket.leave(`workspace:${workspaceId}`);
   });
  });

  server.once('close', () => {
    if (io === socketServer) clearPresenceState();
  });

  return socketServer;
};

const getPresenceState = (projectId) => {
  let state = presenceMap.get(projectId);
  if (!state) {
    state = {
      users: new Map(),
      timer: null,
      lastBroadcastCount: 0,
    };
    presenceMap.set(projectId, state);
  }
  return state;
};

const addToPresence = (projectId, userId, socketId) => {
  const state = getPresenceState(projectId);
  let sockets = state.users.get(userId);
  const isNewUser = !sockets;
  if (!sockets) {
    sockets = new Set();
    state.users.set(userId, sockets);
  }

  sockets.add(socketId);
  if (isNewUser) schedulePresenceBroadcast(projectId, state);
};

const removeFromPresence = (projectId, userId, socketId) => {
  const state = presenceMap.get(projectId);
  if (!state) return;

  const sockets = state.users.get(userId);
  if (!sockets || !sockets.delete(socketId)) return;

  if (sockets.size === 0) {
    state.users.delete(userId);
    schedulePresenceBroadcast(projectId, state);
  }
};

const schedulePresenceBroadcast = (projectId, state) => {
  if (state.users.size === state.lastBroadcastCount) {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if (state.users.size === 0) presenceMap.delete(projectId);
    return;
  }

  if (state.timer) return;

  state.timer = setTimeout(() => {
    state.timer = null;
    if (io && presenceMap.get(projectId) === state) {
      const count = state.users.size;
      if (count !== state.lastBroadcastCount) {
        state.lastBroadcastCount = count;
        io.to(`project:${projectId}`).emit('presence:update', { projectId, count });
      }
      if (count === 0) presenceMap.delete(projectId);
    }
  }, PRESENCE_BROADCAST_INTERVAL_MS);
};

const clearPresenceState = () => {
  for (const { timer } of presenceMap.values()) {
    if (timer) clearTimeout(timer);
  }
  presenceMap.clear();
};

export const emitToUser = (userId, event, payload) => {
  if (!io) return;
  io.to(`user:${userId}`).emit(event, payload);
};

export const emitToProject = (projectId, event, payload) => {
  if (!io)  return;
  io.to(`project:${projectId}`).emit(event, payload);
};

export const emitToWorkspace = (workspaceId, event, payload) => {
  if (!io) return;
  io.to(`workspace:${workspaceId}`).emit(event, payload);
};