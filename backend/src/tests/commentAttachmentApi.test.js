import { access } from 'fs/promises';
import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import request from 'supertest';

const cloudinaryUpload = jest.fn();
const cloudinaryDestroy = jest.fn();

jest.unstable_mockModule('../config/cloudinary.js', () => ({
  default: {
    uploader: {
      upload: cloudinaryUpload,
      destroy: cloudinaryDestroy,
    },
  },
}));

const { default: app } = await import('./helpers/testApp.js');
const { registerAndLogin } = await import('./helpers/createTestUser.js');
const { default: Comment } = await import('../models/Comment.js');
const { default: Notification } = await import('../models/Notification.js');
const { default: Project } = await import('../models/Project.js');
const { default: Task } = await import('../models/Task.js');
const { default: User } = await import('../models/User.js');
const { default: Workspace } = await import('../models/Workspace.js');

const unique = (prefix) => `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;

const createFixture = async () => {
  const { cookie, userData } = await registerAndLogin();
  const user = await User.findOne({ email: userData.email });

  const workspaceRes = await request(app)
    .post('/api/workspaces')
    .set('Cookie', cookie)
    .send({ name: unique('Collaboration Workspace'), slug: unique('collab-ws') });
  expect(workspaceRes.status).toBe(201);
  const workspace = await Workspace.findById(workspaceRes.body._id);

  const projectRes = await request(app)
    .post(`/api/workspaces/${workspace._id}/projects`)
    .set('Cookie', cookie)
    .send({ name: unique('Collaboration Project') });
  expect(projectRes.status).toBe(201);
  const project = await Project.findById(projectRes.body._id);

  const task = await Task.create({
    title: 'Collaboration task',
    project: project._id,
    columnId: 'todo',
    order: 1000,
  });

  return { cookie, user, workspace, project, task };
};

const addWorkspaceMember = async (workspace, role = 'member') => {
  const { cookie, userData } = await registerAndLogin();
  const user = await User.findOne({ email: userData.email });
  workspace.members.push({ user: user._id, role });
  await workspace.save();
  return { cookie, user };
};

beforeEach(() => {
  cloudinaryUpload.mockReset();
  cloudinaryDestroy.mockReset();
  cloudinaryUpload.mockResolvedValue({
    secure_url: 'https://cdn.example.test/files/attachment.png',
    public_id: 'devsync/tasks/task-id/attachment',
  });
  cloudinaryDestroy.mockResolvedValue({ result: 'ok' });
});

describe('Comment APIs', () => {
  it('creates a task comment, persists mentions and notifies mentioned users', async () => {
    const fixture = await createFixture();
    const { user: mentionedUser } = await addWorkspaceMember(fixture.workspace);

    const res = await request(app)
      .post(`/api/tasks/${fixture.task._id}/comments`)
      .set('Cookie', fixture.cookie)
      .send({ text: 'Please review this task', mentions: [mentionedUser._id.toString()] });

    expect(res.status).toBe(201);
    const comment = await Comment.findById(res.body._id);
    expect(comment.task.toString()).toBe(fixture.task._id.toString());
    expect(comment.author.toString()).toBe(fixture.user._id.toString());
    expect(comment.text).toBe('Please review this task');
    expect(comment.mentions.map(String)).toEqual([mentionedUser._id.toString()]);
    expect(res.body.author.username).toBe(fixture.user.username);

    const notification = await Notification.findOne({ user: mentionedUser._id });
    expect(notification.type).toBe('mention');
    expect(notification.payload.commentId).toBe(comment._id.toString());
  });

  it('fetches comments for a task in chronological order with authors and mentions populated', async () => {
    const fixture = await createFixture();
    const { user: mentionedUser } = await addWorkspaceMember(fixture.workspace);
    const earlier = await Comment.create({
      task: fixture.task._id,
      author: fixture.user._id,
      text: 'Earlier comment',
      mentions: [mentionedUser._id],
      createdAt: new Date('2025-01-01T00:00:00Z'),
    });
    const later = await Comment.create({
      task: fixture.task._id,
      author: mentionedUser._id,
      text: 'Later comment',
      mentions: [],
      createdAt: new Date('2025-01-02T00:00:00Z'),
    });

    const res = await request(app)
      .get(`/api/tasks/${fixture.task._id}/comments`)
      .set('Cookie', fixture.cookie);

    expect(res.status).toBe(200);
    expect(res.body.map((comment) => comment._id)).toEqual([
      earlier._id.toString(),
      later._id.toString(),
    ]);
    expect(res.body[0].author.username).toBe(fixture.user.username);
    expect(res.body[0].mentions[0].username).toBe(mentionedUser.username);
  });

  it('allows an author to delete their comment and persists the deletion', async () => {
    const fixture = await createFixture();
    const comment = await Comment.create({
      task: fixture.task._id,
      author: fixture.user._id,
      text: 'Remove this comment',
    });

    const res = await request(app)
      .delete(`/api/tasks/${fixture.task._id}/comments/${comment._id}`)
      .set('Cookie', fixture.cookie);

    expect(res.status).toBe(200);
    expect(await Comment.findById(comment._id)).toBeNull();
  });

  it("forbids a workspace member from deleting another author's comment", async () => {
    const fixture = await createFixture();
    const { cookie: memberCookie } = await addWorkspaceMember(fixture.workspace);
    const comment = await Comment.create({
      task: fixture.task._id,
      author: fixture.user._id,
      text: 'Owned by the workspace owner',
    });

    const res = await request(app)
      .delete(`/api/tasks/${fixture.task._id}/comments/${comment._id}`)
      .set('Cookie', memberCookie);

    expect(res.status).toBe(403);
    expect(await Comment.findById(comment._id)).not.toBeNull();
  });

  it('does not allow deleting a comment through a different task route', async () => {
    const fixture = await createFixture();
    const otherTask = await Task.create({
      title: 'Another task in the same project',
      project: fixture.project._id,
      columnId: 'todo',
      order: 2000,
    });
    const comment = await Comment.create({
      task: fixture.task._id,
      author: fixture.user._id,
      text: 'Belongs to the first task',
    });

    const res = await request(app)
      .delete(`/api/tasks/${otherTask._id}/comments/${comment._id}`)
      .set('Cookie', fixture.cookie);

    expect(res.status).toBe(404);
    expect(await Comment.findById(comment._id)).not.toBeNull();
  });

  it('rejects empty comment text and malformed mention IDs without persisting comments', async () => {
    const fixture = await createFixture();

    const empty = await request(app)
      .post(`/api/tasks/${fixture.task._id}/comments`)
      .set('Cookie', fixture.cookie)
      .send({ text: '   ' });
    expect(empty.status).toBe(400);

    const invalidMention = await request(app)
      .post(`/api/tasks/${fixture.task._id}/comments`)
      .set('Cookie', fixture.cookie)
      .send({ text: 'Valid text', mentions: ['not-an-object-id'] });
    expect(invalidMention.status).toBe(400);

    expect(await Comment.countDocuments({ task: fixture.task._id })).toBe(0);
  });

  it('returns 400 for an invalid comment ID and 404 for a missing comment', async () => {
    const fixture = await createFixture();

    const invalidId = await request(app)
      .delete(`/api/tasks/${fixture.task._id}/comments/not-an-object-id`)
      .set('Cookie', fixture.cookie);
    expect(invalidId.status).toBe(400);

    const missingId = new mongoose.Types.ObjectId();
    const missing = await request(app)
      .delete(`/api/tasks/${fixture.task._id}/comments/${missingId}`)
      .set('Cookie', fixture.cookie);
    expect(missing.status).toBe(404);
  });

  it('returns 400 for malformed task IDs and 404 for nonexistent task resources', async () => {
    const fixture = await createFixture();

    const invalidTask = await request(app)
      .get('/api/tasks/not-an-object-id/comments')
      .set('Cookie', fixture.cookie);
    expect(invalidTask.status).toBe(400);

    const missingTaskId = new mongoose.Types.ObjectId();
    const missingTask = await request(app)
      .post(`/api/tasks/${missingTaskId}/comments`)
      .set('Cookie', fixture.cookie)
      .send({ text: 'No task' });
    expect(missingTask.status).toBe(404);
  });

  it('denies outsiders access to comments from another workspace', async () => {
    const fixture = await createFixture();
    const { cookie: outsiderCookie } = await registerAndLogin();
    const comment = await Comment.create({
      task: fixture.task._id,
      author: fixture.user._id,
      text: 'Private workspace comment',
    });

    const read = await request(app)
      .get(`/api/tasks/${fixture.task._id}/comments`)
      .set('Cookie', outsiderCookie);
    expect(read.status).toBe(403);

    const remove = await request(app)
      .delete(`/api/tasks/${fixture.task._id}/comments/${comment._id}`)
      .set('Cookie', outsiderCookie);
    expect(remove.status).toBe(403);
    expect(await Comment.findById(comment._id)).not.toBeNull();
  });
});

describe('Attachment APIs', () => {
  it('uploads an attachment through Cloudinary mock and exposes stored metadata on task detail', async () => {
    const fixture = await createFixture();

    const upload = await request(app)
      .post(`/api/tasks/${fixture.task._id}/attachments`)
      .set('Cookie', fixture.cookie)
      .attach('file', Buffer.from('fake png data'), {
        filename: 'design.png',
        contentType: 'image/png',
      });

    expect(upload.status).toBe(201);
    expect(cloudinaryUpload).toHaveBeenCalledTimes(1);
    expect(cloudinaryUpload).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        folder: `devsync/tasks/${fixture.task._id}`,
        resource_type: 'auto',
      })
    );
    const tempPath = cloudinaryUpload.mock.calls[0][0];
    await expect(access(tempPath)).rejects.toThrow();

    const saved = await Task.findById(fixture.task._id);
    expect(saved.attachments).toHaveLength(1);
    expect(saved.attachments[0].url).toBe('https://cdn.example.test/files/attachment.png');
    expect(saved.attachments[0].publicId).toBe('devsync/tasks/task-id/attachment');
    expect(saved.attachments[0].name).toBe('design.png');

    const detail = await request(app)
      .get(`/api/tasks/${fixture.task._id}`)
      .set('Cookie', fixture.cookie);
    expect(detail.status).toBe(200);
    expect(detail.body.attachments[0]).toMatchObject({
      url: 'https://cdn.example.test/files/attachment.png',
      publicId: 'devsync/tasks/task-id/attachment',
      name: 'design.png',
    });
  });

  it('deletes an attachment from Cloudinary and the task document', async () => {
    const fixture = await createFixture();
    fixture.task.attachments.push({
      url: 'https://cdn.example.test/files/delete.png',
      publicId: 'devsync/tasks/delete-me',
      name: 'delete.png',
    });
    await fixture.task.save();
    const attachmentId = fixture.task.attachments[0]._id.toString();

    const res = await request(app)
      .delete(`/api/tasks/${fixture.task._id}/attachments/${attachmentId}`)
      .set('Cookie', fixture.cookie);

    expect(res.status).toBe(200);
    expect(cloudinaryDestroy).toHaveBeenCalledWith('devsync/tasks/delete-me');
    expect((await Task.findById(fixture.task._id)).attachments).toHaveLength(0);
  });

  it('returns 404 for an invalid or missing attachment ID without calling Cloudinary', async () => {
    const fixture = await createFixture();

    const invalid = await request(app)
      .delete(`/api/tasks/${fixture.task._id}/attachments/not-an-object-id`)
      .set('Cookie', fixture.cookie);
    expect(invalid.status).toBe(404);

    const missing = await request(app)
      .delete(`/api/tasks/${fixture.task._id}/attachments/507f1f77bcf86cd799439011`)
      .set('Cookie', fixture.cookie);
    expect(missing.status).toBe(404);
    expect(cloudinaryDestroy).not.toHaveBeenCalled();
  });

  it('rejects missing files, unsupported types, oversized files and unexpected fields', async () => {
    const fixture = await createFixture();

    const missing = await request(app)
      .post(`/api/tasks/${fixture.task._id}/attachments`)
      .set('Cookie', fixture.cookie)
      .field('description', 'no file');
    expect(missing.status).toBe(400);

    const unsupported = await request(app)
      .post(`/api/tasks/${fixture.task._id}/attachments`)
      .set('Cookie', fixture.cookie)
      .attach('file', Buffer.from('plain text'), {
        filename: 'notes.txt',
        contentType: 'text/plain',
      });
    expect(unsupported.status).toBe(400);

    const oversized = await request(app)
      .post(`/api/tasks/${fixture.task._id}/attachments`)
      .set('Cookie', fixture.cookie)
      .attach('file', Buffer.alloc(5 * 1024 * 1024 + 1), {
        filename: 'large.png',
        contentType: 'image/png',
      });
    expect(oversized.status).toBe(400);

    const unexpectedField = await request(app)
      .post(`/api/tasks/${fixture.task._id}/attachments`)
      .set('Cookie', fixture.cookie)
      .attach('other', Buffer.from('fake png data'), {
        filename: 'other.png',
        contentType: 'image/png',
      });
    expect(unexpectedField.status).toBe(400);

    expect(cloudinaryUpload).not.toHaveBeenCalled();
    expect((await Task.findById(fixture.task._id)).attachments).toHaveLength(0);
  });

  it('returns 500 and leaves the task unchanged when Cloudinary upload fails', async () => {
    const fixture = await createFixture();
    cloudinaryUpload.mockRejectedValueOnce(new Error('Cloudinary unavailable'));

    const res = await request(app)
      .post(`/api/tasks/${fixture.task._id}/attachments`)
      .set('Cookie', fixture.cookie)
      .attach('file', Buffer.from('fake png data'), {
        filename: 'failed.png',
        contentType: 'image/png',
      });

    expect(res.status).toBe(500);
    expect(res.body.message).toBe('Server error uploading attachment');
    expect((await Task.findById(fixture.task._id)).attachments).toHaveLength(0);
  });

  it('returns 500 and preserves attachment metadata when Cloudinary deletion fails', async () => {
    const fixture = await createFixture();
    fixture.task.attachments.push({
      url: 'https://cdn.example.test/files/preserve.png',
      publicId: 'devsync/tasks/preserve',
      name: 'preserve.png',
    });
    await fixture.task.save();
    const attachmentId = fixture.task.attachments[0]._id.toString();
    cloudinaryDestroy.mockRejectedValueOnce(new Error('Cloudinary unavailable'));

    const res = await request(app)
      .delete(`/api/tasks/${fixture.task._id}/attachments/${attachmentId}`)
      .set('Cookie', fixture.cookie);

    expect(res.status).toBe(500);
    expect((await Task.findById(fixture.task._id)).attachments).toHaveLength(1);
  });

  it('denies outsiders access to task attachments without calling Cloudinary', async () => {
    const fixture = await createFixture();
    fixture.task.attachments.push({
      url: 'https://cdn.example.test/files/private.png',
      publicId: 'devsync/tasks/private',
      name: 'private.png',
    });
    await fixture.task.save();
    const attachmentId = fixture.task.attachments[0]._id.toString();
    const { cookie: outsiderCookie } = await registerAndLogin();

    const upload = await request(app)
      .post(`/api/tasks/${fixture.task._id}/attachments`)
      .set('Cookie', outsiderCookie)
      .attach('file', Buffer.from('fake png data'), {
        filename: 'unauthorized.png',
        contentType: 'image/png',
      });
    expect(upload.status).toBe(403);

    const remove = await request(app)
      .delete(`/api/tasks/${fixture.task._id}/attachments/${attachmentId}`)
      .set('Cookie', outsiderCookie);
    expect(remove.status).toBe(403);
    expect(cloudinaryUpload).not.toHaveBeenCalled();
    expect(cloudinaryDestroy).not.toHaveBeenCalled();
    expect((await Task.findById(fixture.task._id)).attachments).toHaveLength(1);
  });
});
