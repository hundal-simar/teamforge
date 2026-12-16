import { jest } from '@jest/globals';

const notificationCreate = jest.fn();
const emitToUser = jest.fn();

jest.unstable_mockModule('../models/Notification.js', () => ({
  default: { create: notificationCreate },
}));
jest.unstable_mockModule('../config/socket.js', () => ({ emitToUser }));

const { createNotification } = await import('../services/notificationService.js');

describe('notificationService', () => {
  beforeEach(() => {
    notificationCreate.mockReset();
    emitToUser.mockReset();
  });

  it('persists and emits a notification with an empty default payload', async () => {
    const notification = { _id: 'notification-1' };
    notificationCreate.mockResolvedValue(notification);

    const result = await createNotification({ userId: 'user-1', type: 'assignment' });

    expect(notificationCreate).toHaveBeenCalledWith({
      user: 'user-1',
      type: 'assignment',
      payload: {},
    });
    expect(emitToUser).toHaveBeenCalledWith('user-1', 'notification:new', notification);
    expect(result).toBe(notification);
  });

  it('preserves a supplied payload when persisting a notification', async () => {
    const payload = { taskId: 'task-1', projectId: 'project-1' };
    notificationCreate.mockResolvedValue({ _id: 'notification-2' });

    await createNotification({ userId: 'user-2', type: 'mention', payload });

    expect(notificationCreate).toHaveBeenCalledWith({
      user: 'user-2',
      type: 'mention',
      payload,
    });
  });

  it('does not emit when persistence fails and logs the dependency error', async () => {
    notificationCreate.mockRejectedValue(new Error('database unavailable'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await expect(createNotification({ userId: 'user-1', type: 'mention' }))
        .resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(
        'Failed to create notification:',
        expect.objectContaining({ message: 'database unavailable' })
      );
    } finally {
      errorSpy.mockRestore();
    }

    expect(emitToUser).not.toHaveBeenCalled();
  });
});
