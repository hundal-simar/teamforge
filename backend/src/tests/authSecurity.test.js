import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import request from 'supertest';
import app from './helpers/testApp.js';
import { registerAndLogin } from './helpers/createTestUser.js';
import User from '../models/User.js';
import Workspace from '../models/Workspace.js';

const unique = (prefix) => `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;

const cookieValue = (setCookies, name) => {
  const cookie = setCookies.find((value) => value.startsWith(`${name}=`));
  return cookie?.split(';', 1)[0].slice(name.length + 1);
};

const registerUser = async (overrides = {}) => {
  const userData = {
    username: unique('auth-user'),
    email: `${unique('auth-user')}@example.com`,
    password: 'Password123!',
    ...overrides,
  };
  const response = await request(app).post('/api/auth/register').send(userData);
  expect(response.status).toBe(201);
  return { userData, response };
};

describe('Authentication security', () => {
  it('stores a bcrypt password hash and issues correctly scoped access and refresh tokens', async () => {
    const { userData, response } = await registerUser();
    const user = await User.findOne({ email: userData.email }).select('+password +refreshToken');

    expect(user.password).not.toBe(userData.password);
    expect(await bcrypt.compare(userData.password, user.password)).toBe(true);
    expect(response.body).not.toHaveProperty('password');
    expect(response.body).not.toHaveProperty('refreshToken');

    const accessToken = cookieValue(response.headers['set-cookie'], 'token');
    const refreshToken = cookieValue(response.headers['set-cookie'], 'refreshToken');
    const accessClaims = jwt.verify(accessToken, process.env.ACCESS_TOKEN_SECRET);
    const refreshClaims = jwt.verify(refreshToken, process.env.REFRESH_TOKEN_SECRET);

    expect(accessClaims.id).toBe(user._id.toString());
    expect(accessClaims.exp - accessClaims.iat).toBe(15 * 60);
    expect(refreshClaims.id).toBe(user._id.toString());
    expect(refreshClaims.exp - refreshClaims.iat).toBe(7 * 24 * 60 * 60);
    expect(user.refreshToken).toBe(refreshToken);

    for (const name of ['token', 'refreshToken']) {
      const cookie = response.headers['set-cookie'].find((value) => value.startsWith(`${name}=`));
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('SameSite=Lax');
    }
  });

  it('sets Secure and SameSite=None cookies when running in production mode', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    let response;
    try {
      response = await request(app).post('/api/auth/register').send({
        username: unique('prod-user'),
        email: `${unique('prod-user')}@example.com`,
        password: 'Password123!',
      });
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
    }

    expect(response.status).toBe(201);
    for (const name of ['token', 'refreshToken']) {
      const cookie = response.headers['set-cookie'].find((value) => value.startsWith(`${name}=`));
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('Secure');
      expect(cookie).toContain('SameSite=None');
    }
  });

  it('returns the same unauthorized response for unknown emails and incorrect passwords', async () => {
    const { userData } = await registerAndLogin();

    const wrongEmail = await request(app)
      .post('/api/auth/login')
      .send({ email: unique('missing') + '@example.com', password: 'Password123!' });
    const wrongPassword = await request(app)
      .post('/api/auth/login')
      .send({ email: userData.email, password: 'Incorrect123!' });

    expect(wrongEmail.status).toBe(401);
    expect(wrongPassword.status).toBe(401);
    expect(wrongEmail.body).toEqual(wrongPassword.body);
    expect(wrongEmail.body.message).toBe('Invalid email or password');
  });

  it('rejects malformed registration and login inputs before creating a user', async () => {
    const invalidEmail = await request(app)
      .post('/api/auth/register')
      .send({ username: unique('bad-email'), email: 'not-an-email', password: 'Password123!' });
    const shortPassword = await request(app)
      .post('/api/auth/register')
      .send({ username: unique('short-password'), email: `${unique('short')}@example.com`, password: 'short' });
    const malformedLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'not-an-email', password: 'Password123!' });

    expect(invalidEmail.status).toBe(400);
    expect(shortPassword.status).toBe(400);
    expect(malformedLogin.status).toBe(400);
    expect(await User.countDocuments({ username: /^bad-email/ })).toBe(0);
    expect(await User.countDocuments({ username: /^short-password/ })).toBe(0);
  });

  it('rejects duplicate email registration without creating a second account', async () => {
    const { userData } = await registerUser();

    const duplicate = await request(app)
      .post('/api/auth/register')
      .send({ ...userData, username: unique('duplicate-user') });

    expect(duplicate.status).toBe(400);
    expect(await User.countDocuments({ email: userData.email })).toBe(1);
  });

  it('rotates refresh tokens and rejects the previous token after rotation', async () => {
    const { userData, response: registration } = await registerUser();
    const oldRefreshToken = cookieValue(registration.headers['set-cookie'], 'refreshToken');

    const refresh = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', `refreshToken=${oldRefreshToken}`);

    expect(refresh.status).toBe(200);
    const newRefreshToken = cookieValue(refresh.headers['set-cookie'], 'refreshToken');
    expect(newRefreshToken).toBeTruthy();
    expect(newRefreshToken).not.toBe(oldRefreshToken);
    expect((await User.findOne({ email: userData.email }).select('+refreshToken')).refreshToken)
      .toBe(newRefreshToken);

    const replay = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', `refreshToken=${oldRefreshToken}`);
    expect(replay.status).toBe(401);
  });

  it('rejects missing, malformed, expired and wrong-type refresh tokens', async () => {
    const { userData, response: registration } = await registerUser();
    const accessToken = cookieValue(registration.headers['set-cookie'], 'token');
    const expiredRefreshToken = jwt.sign(
      { id: (await User.findOne({ email: userData.email }))._id },
      process.env.REFRESH_TOKEN_SECRET,
      { expiresIn: -1 }
    );

    const missing = await request(app).post('/api/auth/refresh');
    const malformed = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', 'refreshToken=not-a-jwt');
    const expired = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', `refreshToken=${expiredRefreshToken}`);
    const accessAsRefresh = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', `refreshToken=${accessToken}`);

    expect(missing.status).toBe(401);
    expect(malformed.status).toBe(401);
    expect(expired.status).toBe(401);
    expect(accessAsRefresh.status).toBe(401);
  });

  it('clears cookies and invalidates the stored refresh token on logout', async () => {
    const { userData, response: registration } = await registerUser();
    const accessToken = cookieValue(registration.headers['set-cookie'], 'token');
    const refreshToken = cookieValue(registration.headers['set-cookie'], 'refreshToken');

    const logout = await request(app)
      .post('/api/auth/logout')
      .set('Cookie', [`token=${accessToken}`, `refreshToken=${refreshToken}`]);

    expect(logout.status).toBe(200);
    expect(logout.headers['set-cookie']).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^token=.*Expires=Thu, 01 Jan 1970/i),
        expect.stringMatching(/^refreshToken=.*Expires=Thu, 01 Jan 1970/i),
      ])
    );
    expect((await User.findOne({ email: userData.email }).select('+refreshToken')).refreshToken)
      .toBeFalsy();

    const reuse = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', `refreshToken=${refreshToken}`);
    expect(reuse.status).toBe(401);
  });

  it('rejects missing, header-only, malformed, expired and forged access tokens', async () => {
    const { cookie, userData } = await registerAndLogin();
    const accessToken = cookieValue(cookie, 'token');
    const user = await User.findOne({ email: userData.email });
    const expired = jwt.sign(
      { id: user._id },
      process.env.ACCESS_TOKEN_SECRET,
      { expiresIn: -1 }
    );
    const forged = jwt.sign(
      { id: user._id },
      'not-the-access-secret',
      { expiresIn: '15m' }
    );

    const missing = await request(app).get('/api/auth/me');
    const headerOnly = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${accessToken}`);
    const malformed = await request(app)
      .get('/api/auth/me')
      .set('Cookie', 'token=not-a-jwt');
    const expiredResponse = await request(app)
      .get('/api/auth/me')
      .set('Cookie', `token=${expired}`);
    const forgedResponse = await request(app)
      .get('/api/auth/me')
      .set('Cookie', `token=${forged}`);

    expect(missing.status).toBe(401);
    expect(headerOnly.status).toBe(401);
    expect(malformed.status).toBe(401);
    expect(expiredResponse.status).toBe(401);
    expect(forgedResponse.status).toBe(401);
  });

  it('rejects a validly signed access token for a nonexistent user without exposing errors', async () => {
    const missingUserToken = jwt.sign(
      { id: new mongoose.Types.ObjectId() },
      process.env.ACCESS_TOKEN_SECRET,
      { expiresIn: '15m' }
    );
    const invalidUserIdToken = jwt.sign(
      { id: 'not-an-object-id' },
      process.env.ACCESS_TOKEN_SECRET,
      { expiresIn: '15m' }
    );

    const res = await request(app)
      .get('/api/auth/me')
      .set('Cookie', `token=${missingUserToken}`);
    const invalidIdResponse = await request(app)
      .get('/api/auth/me')
      .set('Cookie', `token=${invalidUserIdToken}`);

    expect(res.status).toBe(401);
    expect(res.body.message).toMatch(/not authorized/i);
    expect(res.body).not.toHaveProperty('error');
    expect(res.body).not.toHaveProperty('stack');
    expect(invalidIdResponse.status).toBe(401);
    expect(invalidIdResponse.body).not.toHaveProperty('error');
  });

  it('uses an invite token during registration to join the invited workspace with its assigned role', async () => {
    const { cookie: ownerCookie } = await registerAndLogin();
    const workspaceResponse = await request(app)
      .post('/api/workspaces')
      .set('Cookie', ownerCookie)
      .send({ name: unique('Auth Invite Workspace'), slug: unique('auth-invite') });
    const workspace = await Workspace.findById(workspaceResponse.body._id);
    const inviteToken = unique('invite-token');
    const invitedEmail = `${unique('joining-user')}@example.com`;
    workspace.inviteTokens.push({
      email: invitedEmail,
      token: inviteToken,
      role: 'admin',
      expiresAt: new Date(Date.now() + 60_000),
    });
    await workspace.save();

    const registration = await request(app)
      .post('/api/auth/register')
      .send({
        username: unique('joining-user'),
        email: invitedEmail,
        password: 'Password123!',
        inviteToken,
      });

    expect(registration.status).toBe(201);
    expect(registration.body.joinedWorkspace.id).toBe(workspace._id.toString());
    const saved = await Workspace.findById(workspace._id);
    const invitedUser = await User.findOne({ email: invitedEmail });
    expect(saved.members.some((member) =>
      member.user.toString() === invitedUser._id.toString() && member.role === 'admin'
    )).toBe(true);
    expect(saved.inviteTokens).toHaveLength(0);
  });
});

describe('Workspace authorization boundaries', () => {
  it('ignores client-supplied owner and members when creating a workspace', async () => {
    const { cookie, userData } = await registerAndLogin();
    const { userData: attackerData } = await registerAndLogin();
    const owner = await User.findOne({ email: userData.email });
    const attacker = await User.findOne({ email: attackerData.email });

    const res = await request(app)
      .post('/api/workspaces')
      .set('Cookie', cookie)
      .send({
        name: unique('Protected Workspace'),
        slug: unique('protected-ws'),
        owner: attacker._id,
        members: [{ user: attacker._id, role: 'owner' }],
        role: 'admin',
      });

    expect(res.status).toBe(201);
    const workspace = await Workspace.findById(res.body._id);
    expect(workspace.owner.toString()).toBe(owner._id.toString());
    expect(workspace.members).toHaveLength(1);
    expect(workspace.members[0].user.toString()).toBe(owner._id.toString());
    expect(workspace.members[0].role).toBe('owner');
  });

  it('enforces owner, admin, member and outsider permissions on workspace operations', async () => {
    const { cookie: ownerCookie } = await registerAndLogin();
    const workspaceResponse = await request(app)
      .post('/api/workspaces')
      .set('Cookie', ownerCookie)
      .send({ name: unique('Role Workspace'), slug: unique('role-ws') });
    const workspace = await Workspace.findById(workspaceResponse.body._id);

    const { cookie: adminCookie, userData: adminData } = await registerAndLogin();
    const admin = await User.findOne({ email: adminData.email });
    const { cookie: memberCookie, userData: memberData } = await registerAndLogin();
    const member = await User.findOne({ email: memberData.email });
    const { cookie: outsiderCookie } = await registerAndLogin();

    workspace.members.push(
      { user: admin._id, role: 'admin' },
      { user: member._id, role: 'member' }
    );
    await workspace.save();

    const adminRename = await request(app)
      .patch(`/api/workspaces/${workspace._id}`)
      .set('Cookie', adminCookie)
      .send({ name: 'Renamed by admin' });
    expect(adminRename.status).toBe(200);
    expect((await Workspace.findById(workspace._id)).name).toBe('Renamed by admin');

    const memberRename = await request(app)
      .patch(`/api/workspaces/${workspace._id}`)
      .set('Cookie', memberCookie)
      .send({ name: 'Unauthorized rename' });
    expect(memberRename.status).toBe(403);

    const outsiderRename = await request(app)
      .patch(`/api/workspaces/${workspace._id}`)
      .set('Cookie', outsiderCookie)
      .send({ name: 'Outsider rename' });
    expect(outsiderRename.status).toBe(403);

    const adminRoleChange = await request(app)
      .put(`/api/workspaces/${workspace._id}/members/${member._id}`)
      .set('Cookie', adminCookie)
      .send({ role: 'admin' });
    expect(adminRoleChange.status).toBe(403);

    const memberEscalation = await request(app)
      .put(`/api/workspaces/${workspace._id}/members/${member._id}`)
      .set('Cookie', memberCookie)
      .send({ role: 'owner' });
    expect(memberEscalation.status).toBe(403);
    expect((await Workspace.findById(workspace._id)).members
      .find((entry) => entry.user.toString() === member._id.toString()).role).toBe('member');

    const adminDelete = await request(app)
      .delete(`/api/workspaces/${workspace._id}`)
      .set('Cookie', adminCookie);
    expect(adminDelete.status).toBe(403);
    expect(await Workspace.findById(workspace._id)).not.toBeNull();

    const ownerDelete = await request(app)
      .delete(`/api/workspaces/${workspace._id}`)
      .set('Cookie', ownerCookie);
    expect(ownerDelete.status).toBe(200);
    expect(await Workspace.findById(workspace._id)).toBeNull();
  });

  it('returns a client error for malformed workspace IDs without exposing cast details', async () => {
    const { cookie } = await registerAndLogin();

    const memberRoute = await request(app)
      .get('/api/workspaces/not-an-object-id')
      .set('Cookie', cookie);
    const ownerRoute = await request(app)
      .delete('/api/workspaces/not-an-object-id')
      .set('Cookie', cookie);
    const adminRoute = await request(app)
      .post('/api/workspaces/not-an-object-id/invite')
      .set('Cookie', cookie)
      .send({ email: 'target@example.com' });

    for (const res of [memberRoute, ownerRoute, adminRoute]) {
      expect(res.status).toBe(400);
      expect(res.body).not.toHaveProperty('error');
      expect(JSON.stringify(res.body)).not.toMatch(/CastError|ObjectId/i);
    }
  });
});
