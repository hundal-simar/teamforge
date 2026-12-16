import { jest } from '@jest/globals';

const sendMail = jest.fn();
const createTransport = jest.fn(() => ({ sendMail }));

jest.unstable_mockModule('nodemailer', () => ({
  default: { createTransport },
}));

const { sendInviteEmail, sendDueDateReminderEmail } = await import('../utils/mailer.js');

describe('Email templates', () => {
  beforeEach(() => {
    sendMail.mockReset();
    sendMail.mockResolvedValue({ messageId: 'mock-message' });
  });

  it('sends an invitation email with the workspace, recipient and invite link', async () => {
    await sendInviteEmail('person@example.com', 'Design Team', 'https://app.test/join/token');

    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
      to: 'person@example.com',
      subject: "You've been invited to join Design Team",
      html: expect.stringContaining('https://app.test/join/token'),
    }));
    expect(sendMail.mock.calls[0][0].html).toContain('This link expires in 24 hours');
  });

  it('formats the due-date reminder and propagates provider errors', async () => {
    await sendDueDateReminderEmail('person@example.com', 'Ship the feature', '2025-04-12T00:00:00.000Z');

    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
      to: 'person@example.com',
      subject: 'Reminder: "Ship the feature" is due soon',
      html: expect.stringContaining('Ship the feature'),
    }));

    sendMail.mockRejectedValueOnce(new Error('SMTP unavailable'));
    await expect(sendDueDateReminderEmail('person@example.com', 'Task', new Date()))
      .rejects.toThrow('SMTP unavailable');
  });
});
