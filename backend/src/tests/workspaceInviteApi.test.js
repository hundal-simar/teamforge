import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import request from 'supertest';

const emailQueueAdd = jest.fn();
const sendInviteEmail = jest.fn();

jest.unstable_mockModule('../queues/emailQueue.js', () => ({
  emailQueue: { add: emailQueueAdd },
}));
jest.unstable_mockModule('../utils/mailer.js', () => ({
  sendInviteEmail,
  sendDueDateReminderEmail: jest.fn(),
}));

const { default: app } = await import('./helpers/testApp.js');
const { registerAndLogin } = await import('./helpers/createTestUser.js');
const { default: ActivityLog } = await import('../models/ActivityLog.js');
const { default: User } = await import('../models/User.js');
const { default: Workspace } = await import('../models/Workspace.js');

const unique = (prefix) => `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;

const createWorkspace = async (cookie) => {
  const res = await request(app)
    .post('/api/workspaces')
    .set('Cookie', cookie)
    .send({ name: unique('Invite Workspace'), slug: unique('invite-ws') });
  expect(res.status).toBe(201);
  return Workspace.findById(res.body._id);
};

const sendInvite = (cookie, workspaceId, email, role) => {
  const body = { email };
  if (role !== undefined) body.role = role;
  return request(app)
    .post(`/api/workspaces/${workspaceId}/invite`)
    .set('Cookie', cookie)
    .send(body);
};

beforeEach(() => {
  emailQueueAdd.mockReset();
  emailQueueAdd.mockResolvedValue({ id: 'mock-invite-job' });
  sendInviteEmail.mockReset();
});

describe('Workspace invitation APIs', () => {
  it('lets an owner create an invite, persists its token and queues email', async () => {
    const { cookie } = await registerAndLogin();
    const workspace = await createWorkspace(cookie);
    const email = unique('invitee') + '@example.com';

    const res = await sendInvite(cookie, workspace._id, email);

    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Invite sent successfully');
    const saved = await Workspace.findById(workspace._id);
    expect(saved.inviteTokens).toHaveLength(1);
    expect(saved.inviteTokens[0].email).toBe(email);
    expect(saved.inviteTokens[0].role).toBe('member');
    expect(saved.inviteTokens[0].token).toMatch(/^[a-f0-9]{64}$/);
    expect(saved.inviteTokens[0].expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(emailQueueAdd).toHaveBeenCalledWith(
      'invite',
      expect.objectContaining({
        toEmail: email,
        workspaceName: workspace.name,
        inviteLink: expect.stringContaining(saved.inviteTokens[0].token),
      })
    );
    expect(sendInviteEmail).not.toHaveBeenCalled();
    expect(await ActivityLog.countDocuments({ action: 'invite_sent' })).toBe(1);
  });

  it('allows admins to invite but forbids members, outsiders and unauthenticated callers', async () => {
    const { cookie: ownerCookie } = await registerAndLogin();
    const workspace = await createWorkspace(ownerCookie);
    const { cookie: adminCookie, userData: adminData } = await registerAndLogin();
    const adminUser = await User.findOne({ email: adminData.email });
    const { cookie: memberCookie, userData: memberData } = await registerAndLogin();
    const memberUser = await User.findOne({ email: memberData.email });

    workspace.members.push({ user: adminUser._id, role: 'admin' });
    workspace.members.push({ user: memberUser._id, role: 'member' });
    await workspace.save();

    const adminInvite = await sendInvite(adminCookie, workspace._id, 'admin-invite@example.com');
    expect(adminInvite.status).toBe(200);
    expect((await Workspace.findById(workspace._id)).inviteTokens).toHaveLength(1);

    const memberInvite = await sendInvite(memberCookie, workspace._id, 'member-invite@example.com');
    expect(memberInvite.status).toBe(403);

    const { cookie: outsiderCookie } = await registerAndLogin();
    const outsiderInvite = await sendInvite(outsiderCookie, workspace._id, 'outsider@example.com');
    expect(outsiderInvite.status).toBe(403);

    const unauthenticated = await request(app)
      .post(`/api/workspaces/${workspace._id}/invite`)
      .send({ email: 'anonymous@example.com' });
    expect(unauthenticated.status).toBe(401);

    expect((await Workspace.findById(workspace._id)).inviteTokens).toHaveLength(1);
  });

  it('replaces an existing active invite for the same email instead of duplicating it', async () => {
    const { cookie } = await registerAndLogin();
    const workspace = await createWorkspace(cookie);
    const email = 'duplicate-invite@example.com';

    expect((await sendInvite(cookie, workspace._id, email)).status).toBe(200);
    const firstToken = (await Workspace.findById(workspace._id)).inviteTokens[0].token;
    expect((await sendInvite(cookie, workspace._id, email)).status).toBe(200);

    const saved = await Workspace.findById(workspace._id);
    const matchingInvites = saved.inviteTokens.filter((invite) => invite.email === email);
    expect(matchingInvites).toHaveLength(1);
    expect(matchingInvites[0].token).not.toBe(firstToken);
    expect(emailQueueAdd).toHaveBeenCalledTimes(2);
  });

  it('rejects missing email and unsupported invitation roles', async () => {
    const { cookie } = await registerAndLogin();
    const workspace = await createWorkspace(cookie);

    const missingEmail = await sendInvite(cookie, workspace._id, undefined);
    expect(missingEmail.status).toBe(400);

    const invalidRole = await sendInvite(cookie, workspace._id, 'valid@example.com', 'owner');
    expect(invalidRole.status).toBe(400);
    expect((await Workspace.findById(workspace._id)).inviteTokens).toHaveLength(0);
    expect(emailQueueAdd).not.toHaveBeenCalled();
  });

  it('rejects malformed email addresses without creating an invitation', async () => {
    const { cookie } = await registerAndLogin();
    const workspace = await createWorkspace(cookie);

    const res = await sendInvite(cookie, workspace._id, 'not-an-email');

    expect(res.status).toBe(400);
    expect((await Workspace.findById(workspace._id)).inviteTokens).toHaveLength(0);
    expect(emailQueueAdd).not.toHaveBeenCalled();
  });

  it('returns 404 for an invitation request targeting a nonexistent workspace', async () => {
    const { cookie } = await registerAndLogin();
    const missingWorkspaceId = new mongoose.Types.ObjectId();

    const res = await sendInvite(cookie, missingWorkspaceId, 'invite@example.com');

    expect(res.status).toBe(404);
    expect(emailQueueAdd).not.toHaveBeenCalled();
  });

  it('accepts a valid token for the invited account, assigns its stored role and consumes the token', async () => {
    const { cookie: ownerCookie } = await registerAndLogin();
    const workspace = await createWorkspace(ownerCookie);
    const targetEmail = unique('accepted') + '@example.com';
    const { userData: targetData } = await registerAndLogin({ email: targetEmail });
    const targetUser = await User.findOne({ email: targetData.email });

    const inviteResponse = await sendInvite(ownerCookie, workspace._id, targetEmail, 'admin');
    expect(inviteResponse.status).toBe(200);
    const token = (await Workspace.findById(workspace._id)).inviteTokens[0].token;

    const accept = await request(app).post(`/api/workspaces/join/${token}`);

    expect(accept.status).toBe(200);
    expect(accept.body.workspaceId).toBe(workspace._id.toString());
    const saved = await Workspace.findById(workspace._id);
    expect(saved.members.some((member) =>
      member.user.toString() === targetUser._id.toString() && member.role === 'admin'
    )).toBe(true);
    expect(saved.inviteTokens).toHaveLength(0);
    expect(await ActivityLog.countDocuments({
      action: 'member_joined',
      user: targetUser._id,
      'metadata.role': 'admin',
    })).toBe(1);
  });

  it('does not add an unrelated signed-in user when the bearer invite token is accepted', async () => {
    const { cookie: ownerCookie } = await registerAndLogin();
    const workspace = await createWorkspace(ownerCookie);
    const targetEmail = unique('target') + '@example.com';
    const { userData: targetData } = await registerAndLogin({ email: targetEmail });
    const targetUser = await User.findOne({ email: targetData.email });
    const { cookie: unrelatedCookie, userData: unrelatedData } = await registerAndLogin();
    const unrelatedUser = await User.findOne({ email: unrelatedData.email });

    expect((await sendInvite(ownerCookie, workspace._id, targetEmail)).status).toBe(200);
    const token = (await Workspace.findById(workspace._id)).inviteTokens[0].token;

    const res = await request(app)
      .post(`/api/workspaces/join/${token}`)
      .set('Cookie', unrelatedCookie);

    expect(res.status).toBe(200);
    const saved = await Workspace.findById(workspace._id);
    expect(saved.members.some((member) => member.user.toString() === targetUser._id.toString())).toBe(true);
    expect(saved.members.some((member) => member.user.toString() === unrelatedUser._id.toString())).toBe(false);
  });

  it('returns registration details and preserves the invite when the email has no account', async () => {
    const { cookie } = await registerAndLogin();
    const workspace = await createWorkspace(cookie);
    const email = unique('new-user') + '@example.com';

    expect((await sendInvite(cookie, workspace._id, email)).status).toBe(200);
    const token = (await Workspace.findById(workspace._id)).inviteTokens[0].token;

    const res = await request(app).post(`/api/workspaces/join/${token}`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ needsRegistration: true, email, token });
    expect((await Workspace.findById(workspace._id)).inviteTokens).toHaveLength(1);
  });

  it('rejects invalid and expired tokens and leaves expired invitations unconsumed', async () => {
    const { cookie } = await registerAndLogin();
    const workspace = await createWorkspace(cookie);

    const invalid = await request(app).post('/api/workspaces/join/not-a-valid-token');
    expect(invalid.status).toBe(400);

    workspace.inviteTokens.push({
      email: 'expired@example.com',
      token: 'expired-token',
      role: 'member',
      expiresAt: new Date(Date.now() - 1000),
    });
    await workspace.save();

    const expired = await request(app).post('/api/workspaces/join/expired-token');
    expect(expired.status).toBe(400);
    expect((await Workspace.findById(workspace._id)).inviteTokens).toHaveLength(1);
  });

  it('returns 400 when an invitation token is replayed after successful acceptance', async () => {
    const { cookie: ownerCookie } = await registerAndLogin();
    const workspace = await createWorkspace(ownerCookie);
    const invitedEmail = unique('replay') + '@example.com';
    const { userData } = await registerAndLogin({ email: invitedEmail });

    expect((await sendInvite(ownerCookie, workspace._id, invitedEmail)).status).toBe(200);
    const token = (await Workspace.findById(workspace._id)).inviteTokens[0].token;

    const first = await request(app).post(`/api/workspaces/join/${token}`);
    expect(first.status).toBe(200);
    const replay = await request(app).post(`/api/workspaces/join/${token}`);
    expect(replay.status).toBe(400);
    expect(await User.findOne({ email: userData.email })).not.toBeNull();
    expect((await Workspace.findById(workspace._id)).inviteTokens).toHaveLength(0);
  });
});
