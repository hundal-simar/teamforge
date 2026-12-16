import { jest } from '@jest/globals';

const activityCreate = jest.fn();
jest.unstable_mockModule('../models/ActivityLog.js', () => ({
  default: { create: activityCreate },
}));

const { logActivity } = await import('../services/activityLogger.js');

describe('activityLogger', () => {
  beforeEach(() => {
    activityCreate.mockReset();
  });

  it('creates an activity record with default metadata', async () => {
    activityCreate.mockResolvedValue({ _id: 'activity-1' });

    await logActivity({
      entityType: 'Task',
      entityId: 'task-1',
      action: 'task_created',
      userId: 'user-1',
    });

    expect(activityCreate).toHaveBeenCalledWith({
      entityType: 'Task',
      entityId: 'task-1',
      action: 'task_created',
      user: 'user-1',
      metadata: {},
    });
  });

  it('passes through supplied metadata', async () => {
    const metadata = { title: 'Release task', columnId: 'todo' };
    activityCreate.mockResolvedValue({});

    await logActivity({
      entityType: 'Task',
      entityId: 'task-1',
      action: 'task_created',
      userId: 'user-1',
      metadata,
    });

    expect(activityCreate).toHaveBeenCalledWith(expect.objectContaining({ metadata }));
  });

  it('logs and swallows persistence errors', async () => {
    activityCreate.mockRejectedValue(new Error('database unavailable'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await expect(logActivity({
        entityType: 'Task',
        entityId: 'task-1',
        action: 'task_created',
        userId: 'user-1',
      })).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(
        'Failed to log activity:',
        expect.objectContaining({ message: 'database unavailable' })
      );
    } finally {
      errorSpy.mockRestore();
    }
  });
});
