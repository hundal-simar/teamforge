import { jest } from '@jest/globals';

const queueAdd = jest.fn();
const queueInstance = { add: queueAdd };
const Queue = jest.fn(() => queueInstance);
const workerOn = jest.fn();
const workerInstance = { on: workerOn };
const Worker = jest.fn(() => workerInstance);
const sendInviteEmail = jest.fn();
const sendDueDateReminderEmail = jest.fn();
const cronSchedule = jest.fn();
const taskFind = jest.fn();

jest.unstable_mockModule('bullmq', () => ({ Queue, Worker }));
jest.unstable_mockModule('../utils/mailer.js', () => ({
  sendInviteEmail,
  sendDueDateReminderEmail,
}));
jest.unstable_mockModule('node-cron', () => ({
  default: { schedule: cronSchedule },
}));
jest.unstable_mockModule('../models/Task.js', () => ({ default: { find: taskFind } }));

const previousNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'production';
const { emailQueue } = await import('../queues/emailQueue.js');
const emailWorker = (await import('../queues/emailWorker.js')).default;
const { startDueDateReminderJob } = await import('../jobs/dueDateReminderJob.js');
if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
else process.env.NODE_ENV = previousNodeEnv;

describe('BullMQ email jobs and due-date cron', () => {
  beforeEach(() => {
    queueAdd.mockReset();
    queueAdd.mockResolvedValue({ id: 'job-1' });
    sendInviteEmail.mockReset();
    sendDueDateReminderEmail.mockReset();
    cronSchedule.mockReset();
    taskFind.mockReset();
  });

  it('creates the email queue with Redis connection settings and enqueues named job payloads', async () => {
    expect(emailQueue).toBe(queueInstance);
    expect(Queue).toHaveBeenCalledWith('emailQueue', {
      connection: { url: process.env.REDIS_URL },
    });

    await emailQueue.add('due-date-reminder', {
      toEmail: 'dev@example.com',
      taskTitle: 'Release',
      dueDate: new Date('2025-01-02T00:00:00.000Z'),
    });
    expect(queueAdd).toHaveBeenCalledWith('due-date-reminder', {
      toEmail: 'dev@example.com',
      taskTitle: 'Release',
      dueDate: new Date('2025-01-02T00:00:00.000Z'),
    });
  });

  it('dispatches invite and reminder jobs to the matching mailer methods', async () => {
    const handler = Worker.mock.calls[0][1];
    await handler({
      name: 'invite',
      data: {
        toEmail: 'invitee@example.com',
        workspaceName: 'Design',
        inviteLink: 'https://app.test/invite',
      },
    });
    await handler({
      name: 'due-date-reminder',
      data: {
        toEmail: 'owner@example.com',
        taskTitle: 'Release',
        dueDate: new Date('2025-01-02T00:00:00.000Z'),
      },
    });
    await handler({ name: 'unrecognized', data: {} });

    expect(sendInviteEmail).toHaveBeenCalledWith(
      'invitee@example.com',
      'Design',
      'https://app.test/invite'
    );
    expect(sendDueDateReminderEmail).toHaveBeenCalledWith(
      'owner@example.com',
      'Release',
      new Date('2025-01-02T00:00:00.000Z')
    );
    expect(sendInviteEmail).toHaveBeenCalledTimes(1);
    expect(sendDueDateReminderEmail).toHaveBeenCalledTimes(1);
  });

  it('propagates mailer failures so BullMQ can mark the job failed', async () => {
    sendInviteEmail.mockRejectedValue(new Error('SMTP failed'));
    const handler = Worker.mock.calls[0][1];

    await expect(handler({
      name: 'invite',
      data: { toEmail: 'invitee@example.com', workspaceName: 'Design', inviteLink: 'url' },
    })).rejects.toThrow('SMTP failed');
  });

  it('logs worker failed and completed events', () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const failedHandler = workerOn.mock.calls.find(([event]) => event === 'failed')[1];
      const completedHandler = workerOn.mock.calls.find(([event]) => event === 'completed')[1];
      failedHandler({ id: '42', name: 'invite' }, new Error('SMTP failed'));
      completedHandler({ id: '43', name: 'due-date-reminder' });

      expect(errorSpy).toHaveBeenCalledWith('Email job 42 (invite) failed:', 'SMTP failed');
      expect(logSpy).toHaveBeenCalledWith('Email job 43 (due-date-reminder) completed');
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('schedules hourly due-date scans and queues reminders for matching tasks', async () => {
    const scheduledCallback = () => {};
    cronSchedule.mockImplementation((_expression, callback) => {
      scheduledCallback.callback = callback;
    });
    const now = new Date('2025-01-01T10:00:00.000Z');
    const task = {
      title: 'Release',
      dueDate: new Date('2025-01-01T18:00:00.000Z'),
      assignedTo: { email: 'owner@example.com' },
      save: jest.fn().mockResolvedValue(undefined),
    };
    taskFind.mockReturnValue({
      populate: jest.fn().mockResolvedValue([task]),
    });
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    jest.useFakeTimers();
    jest.setSystemTime(now);
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    try {
      startDueDateReminderJob();
      expect(cronSchedule).toHaveBeenCalledWith('0 * * * *', expect.any(Function));
      await scheduledCallback.callback();

      expect(taskFind).toHaveBeenCalledWith({
        dueDate: { $gte: now, $lte: new Date(now.getTime() + 24 * 60 * 60 * 1000) },
        assignedTo: { $ne: null },
        remindedAt: null,
      });
      expect(queueAdd).toHaveBeenCalledWith('due-date-reminder', {
        toEmail: 'owner@example.com',
        taskTitle: 'Release',
        dueDate: task.dueDate,
      });
      expect(task.remindedAt).toEqual(now);
      expect(task.save).toHaveBeenCalledTimes(1);
    } finally {
      logSpy.mockRestore();
      jest.useRealTimers();
      if (originalEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalEnv;
    }
  });

  it('does not queue reminders for an empty scan and logs scan failures', async () => {
    const callback = () => {};
    cronSchedule.mockImplementation((_expression, scheduled) => {
      callback.run = scheduled;
    });
    taskFind.mockReturnValue({ populate: jest.fn().mockResolvedValue([]) });
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    try {
      startDueDateReminderJob();
      await callback.run();
      expect(queueAdd).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith('Due-date scan: queued 0 reminder(s)');

      taskFind.mockReturnValueOnce({
        populate: jest.fn().mockRejectedValue(new Error('Mongo unavailable')),
      });
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      await callback.run();
      expect(errorSpy).toHaveBeenCalledWith(
        'Due-date reminder job failed:',
        expect.objectContaining({ message: 'Mongo unavailable' })
      );
      errorSpy.mockRestore();
    } finally {
      logSpy.mockRestore();
      if (originalEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalEnv;
    }
  });

  it('does not register the cron schedule in test mode', () => {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';

    try {
      startDueDateReminderJob();
      expect(cronSchedule).not.toHaveBeenCalled();
    } finally {
      if (originalEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalEnv;
    }
  });
});
