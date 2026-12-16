import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { jest } from '@jest/globals';

const { default: authRoutes } = await import('../routes/authRoutes.js');
const { default: notificationRoutes } = await import('../routes/notificationRoutes.js');
const { registerAndLogin } = await import('./helpers/createTestUser.js');
const { default: User } = await import('../models/User.js');
const { default: Notification } = await import('../models/Notification.js');

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use('/api/auth', authRoutes);
app.use('/api/notifications', notificationRoutes);

describe('Notification APIs', () => {
  it('lists only the current user’s notifications with unread counts and pagination', async () => {
    const { cookie, userData } = await registerAndLogin();
    const user = await User.findOne({ email: userData.email });
    const { userData: otherData } = await registerAndLogin();
    const other = await User.findOne({ email: otherData.email });

    await Notification.create([
      { user: user._id, type: 'task_assigned', payload: { taskId: 't1' }, isRead: false },
      { user: user._id, type: 'comment', payload: { taskId: 't2' }, isRead: true },
      { user: user._id, type: 'mention', payload: { taskId: 't3' }, isRead: false },
      { user: other._id, type: 'private', payload: {}, isRead: false },
    ]);

    const page = await request(app)
      .get('/api/notifications?page=1&limit=2')
      .set('Cookie', cookie);
    expect(page.status).toBe(200);
    expect(page.body.notifications).toHaveLength(2);
    expect(page.body.unreadCount).toBe(2);
    expect(page.body.pagination).toMatchObject({
      page: 1,
      limit: 2,
      total: 3,
      hasMore: true,
    });

    const unread = await request(app)
      .get('/api/notifications?isRead=false')
      .set('Cookie', cookie);
    expect(unread.status).toBe(200);
    expect(unread.body.notifications).toHaveLength(2);
    expect(unread.body.notifications.every(({ isRead }) => !isRead)).toBe(true);
    expect(unread.body.notifications.some(({ type }) => type === 'private')).toBe(false);
  });

  it('marks one owned notification as read and does not allow another user to change it', async () => {
    const { cookie, userData } = await registerAndLogin();
    const { cookie: otherCookie, userData: otherData } = await registerAndLogin();
    const user = await User.findOne({ email: userData.email });
    expect(await User.findOne({ email: otherData.email })).not.toBeNull();
    const notification = await Notification.create({
      user: user._id,
      type: 'task_assigned',
      isRead: false,
    });

    const forbiddenRead = await request(app)
      .patch(`/api/notifications/${notification._id}/read`)
      .set('Cookie', otherCookie);
    expect(forbiddenRead.status).toBe(404);
    expect((await Notification.findById(notification._id)).isRead).toBe(false);

    const ownRead = await request(app)
      .patch(`/api/notifications/${notification._id}/read`)
      .set('Cookie', cookie);
    expect(ownRead.status).toBe(200);
    expect(ownRead.body.isRead).toBe(true);
    expect((await Notification.findById(notification._id)).isRead).toBe(true);
  });

  it('marks all unread notifications for the signed-in user and preserves other users’ records', async () => {
    const { cookie, userData } = await registerAndLogin();
    const { userData: otherData } = await registerAndLogin();
    const user = await User.findOne({ email: userData.email });
    const other = await User.findOne({ email: otherData.email });
    await Notification.create([
      { user: user._id, type: 'one', isRead: false },
      { user: user._id, type: 'two', isRead: true },
      { user: other._id, type: 'other', isRead: false },
    ]);

    const res = await request(app)
      .patch('/api/notifications/read-all')
      .set('Cookie', cookie);

    expect(res.status).toBe(200);
    expect(await Notification.countDocuments({ user: user._id, isRead: false })).toBe(0);
    expect(await Notification.countDocuments({ user: user._id, isRead: true })).toBe(2);
    expect(await Notification.countDocuments({ user: other._id, isRead: false })).toBe(1);
  });

  it('returns not found for missing notifications and a generic error when bulk updates fail', async () => {
    const { cookie } = await registerAndLogin();
    const missing = await request(app)
      .patch('/api/notifications/507f1f77bcf86cd799439011/read')
      .set('Cookie', cookie);
    expect(missing.status).toBe(404);

    const updateSpy = jest.spyOn(Notification, 'updateMany')
      .mockRejectedValueOnce(new Error('private database connection detail'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const failed = await request(app)
        .patch('/api/notifications/read-all')
        .set('Cookie', cookie);
      expect(failed.status).toBe(500);
      expect(failed.body.message).toBe('Server error updating notifications');
      expect(JSON.stringify(failed.body)).not.toContain('private database connection detail');
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      updateSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('requires authentication and reports database errors without exposing details', async () => {
    const unauthenticated = await request(app).get('/api/notifications');
    expect(unauthenticated.status).toBe(401);

    const { cookie } = await registerAndLogin();
    const findSpy = jest.spyOn(Notification, 'find').mockImplementationOnce(() => {
      throw new Error('private database connection detail');
    });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const failed = await request(app)
        .get('/api/notifications')
        .set('Cookie', cookie);
      expect(failed.status).toBe(500);
      expect(failed.body.message).toBe('Server error fetching notifications');
      expect(JSON.stringify(failed.body)).not.toContain('private database connection detail');
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      findSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});
