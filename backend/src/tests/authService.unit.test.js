import { jest } from '@jest/globals';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

const userFindOne = jest.fn();
const userFindById = jest.fn();
const userCreate = jest.fn();
const userUpdateOne = jest.fn();
const workspaceFindOne = jest.fn();
const generateAccessToken = jest.fn(() => 'access-token');
const generateRefreshToken = jest.fn(() => 'refresh-token');
const emitToWorkspace = jest.fn();

jest.unstable_mockModule('../models/User.js', () => ({
  default: {
    findOne: userFindOne,
    findById: userFindById,
    create: userCreate,
    updateOne: userUpdateOne,
  },
}));
jest.unstable_mockModule('../models/Workspace.js', () => ({
  default: { findOne: workspaceFindOne },
}));
jest.unstable_mockModule('../utils/generateToken.js', () => ({
  generateAccessToken,
  generateRefreshToken,
}));
jest.unstable_mockModule('../config/socket.js', () => ({ emitToWorkspace }));

const { login, register, refreshToken, getme, logout } = await import('../services/authService.js');

const responseStub = () => ({
  statusCode: 200,
  cookies: [],
  body: undefined,
  status(code) {
    this.statusCode = code;
    return this;
  },
  cookie(name, value, options) {
    this.cookies.push({ name, value, options });
    return this;
  },
  clearCookie(name, options) {
    this.cookies.push({ name, value: '', options, cleared: true });
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

const queryWithSelect = (value) => ({
  select: jest.fn().mockResolvedValue(value),
});

beforeEach(() => {
  userFindOne.mockReset();
  userFindById.mockReset();
  userCreate.mockReset();
  userUpdateOne.mockReset();
  workspaceFindOne.mockReset();
  generateAccessToken.mockClear();
  generateRefreshToken.mockClear();
  emitToWorkspace.mockClear();
});

describe('authService unit cases', () => {
  it('rejects missing credentials before querying the user model', async () => {
    const res = responseStub();

    await login({ body: { email: 'user@example.com' } }, res);

    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/provide email and password/i);
    expect(userFindOne).not.toHaveBeenCalled();
  });

  it('rejects incomplete registration before querying or creating a user', async () => {
    const res = responseStub();

    await register({ body: { email: 'user@example.com', password: 'password' } }, res);

    expect(res.statusCode).toBe(400);
    expect(userFindOne).not.toHaveBeenCalled();
    expect(userCreate).not.toHaveBeenCalled();
  });

  it('returns 404 from the current-user service when its user record is gone', async () => {
    userFindById.mockResolvedValue(null);
    const res = responseStub();

    await getme({ user: { _id: 'deleted-user' } }, res);

    expect(userFindById).toHaveBeenCalledWith('deleted-user');
    expect(res.statusCode).toBe(404);
    expect(res.body.message).toBe('User not found');
  });

  it('stores a bcrypt hash during registration and sets the two auth cookies', async () => {
    const user = {
      _id: 'new-user',
      username: 'new-user',
      email: 'new@example.com',
      save: jest.fn().mockResolvedValue(undefined),
    };
    userFindOne.mockResolvedValue(null);
    userCreate.mockImplementation(async (data) => {
      Object.assign(user, data);
      return user;
    });
    const res = responseStub();

    await register({
      body: { username: 'new-user', email: 'new@example.com', password: 'Password123!' },
    }, res);

    expect(user.password).not.toBe('Password123!');
    expect(user.password).toMatch(/^\$2[aby]\$/);
    expect(userCreate).toHaveBeenCalledWith(expect.objectContaining({
      username: 'new-user',
      email: 'new@example.com',
      password: user.password,
    }));
    expect(user.refreshToken).toBe('refresh-token');
    expect(user.save).toHaveBeenCalledTimes(1);
    expect(res.cookies.map((cookie) => cookie.name)).toEqual(['token', 'refreshToken']);
    expect(res.statusCode).toBe(201);
  });

  it('sets secure production cookies after a successful login', async () => {
    const user = {
      _id: 'login-user',
      password: await bcrypt.hash('Password123!', 4),
      refreshToken: null,
      save: jest.fn().mockResolvedValue(undefined),
    };
    userFindOne.mockReturnValue(queryWithSelect(user));
    const previousEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const res = responseStub();

    try {
      await login({
        body: { email: 'login@example.com', password: 'Password123!' },
      }, res);
    } finally {
      process.env.NODE_ENV = previousEnv;
    }

    expect(userFindOne).toHaveBeenCalledWith({ email: 'login@example.com' });
    expect(user.save).toHaveBeenCalledTimes(1);
    expect(res.cookies).toEqual([
      expect.objectContaining({
        name: 'token',
        value: 'access-token',
        options: expect.objectContaining({ secure: true, sameSite: 'None' }),
      }),
      expect.objectContaining({
        name: 'refreshToken',
        value: 'refresh-token',
        options: expect.objectContaining({ secure: true, sameSite: 'None' }),
      }),
    ]);
    expect(res.body.message).toBe('Login successful');
  });

  it('refreshes a valid stored refresh token and issues production cookies', async () => {
    const user = {
      _id: 'refresh-user',
      refreshToken: null,
      save: jest.fn().mockResolvedValue(undefined),
    };
    const token = jwt.sign(
      { id: user._id },
      process.env.REFRESH_TOKEN_SECRET,
      { expiresIn: '1h' }
    );
    user.refreshToken = token;
    userFindById.mockReturnValue(queryWithSelect(user));
    const previousEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const res = responseStub();

    try {
      await refreshToken({ cookies: { refreshToken: token } }, res);
    } finally {
      process.env.NODE_ENV = previousEnv;
    }

    expect(userFindById).toHaveBeenCalledWith('refresh-user');
    expect(user.save).toHaveBeenCalledTimes(1);
    expect(user.refreshToken).toBe('refresh-token');
    expect(res.cookies).toEqual([
      expect.objectContaining({
        name: 'token',
        value: 'access-token',
        options: expect.objectContaining({ secure: true, sameSite: 'None' }),
      }),
      expect.objectContaining({
        name: 'refreshToken',
        value: 'refresh-token',
        options: expect.objectContaining({ secure: true, sameSite: 'None' }),
      }),
    ]);
    expect(res.body.message).toBe('Token refreshed successfully');
  });

  it('keeps expired invite tokens from joining the newly registered user', async () => {
    const user = {
      _id: 'registered-user',
      save: jest.fn().mockResolvedValue(undefined),
    };
    userFindOne.mockResolvedValue(null);
    userCreate.mockResolvedValue(user);
    workspaceFindOne.mockResolvedValue({
      _id: 'workspace-1',
      slug: 'workspace',
      members: [],
      inviteTokens: [{
        token: 'expired-token',
        expiresAt: new Date(Date.now() - 1000),
        role: 'member',
      }],
      save: jest.fn(),
    });
    const res = responseStub();

    await register({
      body: {
        username: 'registered-user',
        email: 'registered@example.com',
        password: 'Password123!',
        inviteToken: 'expired-token',
      },
    }, res);

    expect(res.body.joinedWorkspace).toBeNull();
    expect(workspaceFindOne).toHaveBeenCalledWith({ 'inviteTokens.token': 'expired-token' });
    expect(emitToWorkspace).not.toHaveBeenCalled();
  });

  it('consumes an invite without duplicating membership when the new account is already listed', async () => {
    const user = {
      _id: 'existing-member',
      username: 'existing-member',
      save: jest.fn().mockResolvedValue(undefined),
    };
    const workspaceSave = jest.fn().mockResolvedValue(undefined);
    const workspace = {
      _id: 'workspace-1',
      slug: 'workspace',
      members: [{ user: { toString: () => 'existing-member' }, role: 'member' }],
      inviteTokens: [{
        token: 'member-token',
        expiresAt: new Date(Date.now() + 60_000),
        role: 'admin',
      }],
      save: workspaceSave,
    };
    userFindOne.mockResolvedValue(null);
    userCreate.mockResolvedValue(user);
    workspaceFindOne.mockResolvedValue(workspace);
    const res = responseStub();

    await register({
      body: {
        username: 'existing-member',
        email: 'member@example.com',
        password: 'Password123!',
        inviteToken: 'member-token',
      },
    }, res);

    expect(workspace.members).toHaveLength(1);
    expect(workspace.members[0].role).toBe('member');
    expect(workspace.inviteTokens).toHaveLength(0);
    expect(workspaceSave).toHaveBeenCalledTimes(1);
    expect(emitToWorkspace).not.toHaveBeenCalled();
    expect(res.body.joinedWorkspace).toEqual({ id: 'workspace-1', slug: 'workspace' });
  });

  it('clears authentication cookies and invalidates the stored refresh token on logout', async () => {
    userUpdateOne.mockResolvedValue({ modifiedCount: 1 });
    const previousEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const res = responseStub();

    try {
      await logout({ user: { _id: 'user-1' } }, res);
    } finally {
      process.env.NODE_ENV = previousEnv;
    }

    expect(userUpdateOne).toHaveBeenCalledWith(
      { _id: 'user-1' },
      { $unset: { refreshToken: 1 } }
    );
    expect(res.cookies.map((cookie) => cookie.name)).toEqual(['token', 'refreshToken']);
    expect(res.cookies.every((cookie) => cookie.cleared)).toBe(true);
    expect(res.cookies.every((cookie) =>
      cookie.options.secure && cookie.options.sameSite === 'None'
    )).toBe(true);
    expect(res.body.message).toBe('Logout successful');
  });
});
