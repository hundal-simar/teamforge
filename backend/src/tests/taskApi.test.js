import mongoose from 'mongoose';
import request from 'supertest';
import app from './helpers/testApp.js';
import { registerAndLogin } from './helpers/createTestUser.js';
import Workspace from '../models/Workspace.js';
import Project from '../models/Project.js';
import Task from '../models/Task.js';
import User from '../models/User.js';
import Notification from '../models/Notification.js';

const unique = (prefix) => `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;

const createFixture = async () => {
  const { cookie, userData } = await registerAndLogin();
  const owner = await User.findOne({ email: userData.email });

  const workspaceRes = await request(app)
    .post('/api/workspaces')
    .set('Cookie', cookie)
    .send({ name: unique('Task Workspace'), slug: unique('task-ws') });

  expect(workspaceRes.status).toBe(201);

  const projectRes = await request(app)
    .post(`/api/workspaces/${workspaceRes.body._id}/projects`)
    .set('Cookie', cookie)
    .send({ name: unique('Task Project') });

  expect(projectRes.status).toBe(201);

  return {
    cookie,
    owner,
    workspace: await Workspace.findById(workspaceRes.body._id),
    project: await Project.findById(projectRes.body._id),
  };
};

const createMember = async (workspace) => {
  const { cookie, userData } = await registerAndLogin();
  const member = await User.findOne({ email: userData.email });

  workspace.members.push({ user: member._id, role: 'member' });
  await workspace.save();

  return { cookie, member };
};

describe('Task APIs', () => {
  it('creates a task with all fields and persists it', async () => {
    const fixture = await createFixture();
    const { member } = await createMember(fixture.workspace);
    const dueDate = new Date(Date.now() + 86400000).toISOString();

    const res = await request(app)
      .post(`/api/projects/${fixture.project._id}/tasks`)
      .set('Cookie', fixture.cookie)
      .send({
        title: 'Implement task coverage',
        description: 'Integration test the task API',
        columnId: 'in-progress',
        assignedTo: member._id.toString(),
        priority: 'high',
        dueDate,
        labels: ['testing', 'backend'],
      });

    expect(res.status).toBe(201);

    const task = await Task.findById(res.body._id);
    expect(task).not.toBeNull();
    expect(task.title).toBe('Implement task coverage');
    expect(task.description).toBe('Integration test the task API');
    expect(task.project.toString()).toBe(fixture.project._id.toString());
    expect(task.columnId).toBe('in-progress');
    expect(task.order).toBe(1000);
    expect(task.assignedTo.toString()).toBe(member._id.toString());
    expect(task.priority).toBe('high');
    expect(task.labels).toEqual(['testing', 'backend']);
    expect(task.dueDate.toISOString()).toBe(new Date(dueDate).toISOString());

    const notification = await Notification.findOne({ user: member._id });
    expect(notification).not.toBeNull();
    expect(notification.type).toBe('assignment');
  });

  it('creates a task with default priority, labels and no assignee', async () => {
    const fixture = await createFixture();

    const res = await request(app)
      .post(`/api/projects/${fixture.project._id}/tasks`)
      .set('Cookie', fixture.cookie)
      .send({ title: 'Default task', columnId: 'todo' });

    expect(res.status).toBe(201);

    const task = await Task.findById(res.body._id);
    expect(task.priority).toBe('medium');
    expect(task.labels).toEqual([]);
    expect(task.assignedTo).toBeNull();
  });

  it('fetches tasks for a project in column and order order', async () => {
    const fixture = await createFixture();

    await Task.create([
      {
        title: 'Later todo',
        project: fixture.project._id,
        columnId: 'todo',
        order: 2000,
      },
      {
        title: 'First todo',
        project: fixture.project._id,
        columnId: 'todo',
        order: 1000,
      },
    ]);

    const res = await request(app)
      .get(`/api/projects/${fixture.project._id}/tasks`)
      .set('Cookie', fixture.cookie);

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(2);
    expect(res.body.map((task) => task.title)).toEqual(['First todo', 'Later todo']);
  });

  it('fetches a task by ID with its assignee populated', async () => {
    const fixture = await createFixture();
    const { member } = await createMember(fixture.workspace);
    const task = await Task.create({
      title: 'Task detail',
      project: fixture.project._id,
      columnId: 'todo',
      order: 1000,
      assignedTo: member._id,
    });

    const res = await request(app)
      .get(`/api/tasks/${task._id}`)
      .set('Cookie', fixture.cookie);

    expect(res.status).toBe(200);
    expect(res.body._id).toBe(task._id.toString());
    expect(res.body.assignedTo.username).toBe(member.username);
  });

  it('updates task details, priority and assignee and persists database changes', async () => {
    const fixture = await createFixture();
    const { member } = await createMember(fixture.workspace);
    const task = await Task.create({
      title: 'Original title',
      description: 'Original description',
      project: fixture.project._id,
      columnId: 'todo',
      order: 1000,
      priority: 'low',
    });

    const dueDate = new Date(Date.now() + 172800000).toISOString();
    const res = await request(app)
      .patch(`/api/tasks/${task._id}`)
      .set('Cookie', fixture.cookie)
      .send({
        title: 'Updated title',
        description: 'Updated description',
        priority: 'high',
        assignedTo: member._id.toString(),
        dueDate,
        labels: ['updated'],
      });

    expect(res.status).toBe(200);

    const saved = await Task.findById(task._id);
    expect(saved.title).toBe('Updated title');
    expect(saved.description).toBe('Updated description');
    expect(saved.priority).toBe('high');
    expect(saved.assignedTo.toString()).toBe(member._id.toString());
    expect(saved.labels).toEqual(['updated']);
    expect(saved.dueDate.toISOString()).toBe(new Date(dueDate).toISOString());
  });

  it('unassigns a task and persists a null assignee', async () => {
    const fixture = await createFixture();
    const { member } = await createMember(fixture.workspace);
    const task = await Task.create({
      title: 'Assigned task',
      project: fixture.project._id,
      columnId: 'todo',
      order: 1000,
      assignedTo: member._id,
    });

    const res = await request(app)
      .patch(`/api/tasks/${task._id}`)
      .set('Cookie', fixture.cookie)
      .send({ assignedTo: null });

    expect(res.status).toBe(200);

    const saved = await Task.findById(task._id);
    expect(saved.assignedTo).toBeNull();
  });

  it('changes task status and order and persists both fields', async () => {
    const fixture = await createFixture();
    const task = await Task.create({
      title: 'Status task',
      project: fixture.project._id,
      columnId: 'todo',
      order: 1000,
    });

    const res = await request(app)
      .patch(`/api/tasks/${task._id}/status`)
      .set('Cookie', fixture.cookie)
      .send({ columnId: 'done', order: 3000 });

    expect(res.status).toBe(200);

    const saved = await Task.findById(task._id);
    expect(saved.columnId).toBe('done');
    expect(saved.order).toBe(3000);
  });

  it('changes task priority and persists the priority enum', async () => {
    const fixture = await createFixture();
    const task = await Task.create({
      title: 'Priority task',
      project: fixture.project._id,
      columnId: 'todo',
      order: 1000,
      priority: 'low',
    });

    const res = await request(app)
      .patch(`/api/tasks/${task._id}`)
      .set('Cookie', fixture.cookie)
      .send({ priority: 'medium' });

    expect(res.status).toBe(200);

    const saved = await Task.findById(task._id);
    expect(saved.priority).toBe('medium');
  });

  it('adds, toggles and deletes a subtask while persisting each database change', async () => {
    const fixture = await createFixture();
    const task = await Task.create({
      title: 'Subtask task',
      project: fixture.project._id,
      columnId: 'todo',
      order: 1000,
    });

    const addRes = await request(app)
      .post(`/api/tasks/${task._id}/subtasks`)
      .set('Cookie', fixture.cookie)
      .send({ title: 'Write assertion' });

    expect(addRes.status).toBe(201);
    const subtaskId = addRes.body.subtasks[0]._id;

    const toggleRes = await request(app)
      .patch(`/api/tasks/${task._id}/subtasks/${subtaskId}/toggle`)
      .set('Cookie', fixture.cookie)
      .send({ isDone: true });

    expect(toggleRes.status).toBe(200);
    expect((await Task.findById(task._id)).subtasks[0].isDone).toBe(true);

    const deleteRes = await request(app)
      .delete(`/api/tasks/${task._id}/subtasks/${subtaskId}`)
      .set('Cookie', fixture.cookie);

    expect(deleteRes.status).toBe(200);
    expect((await Task.findById(task._id)).subtasks).toHaveLength(0);
  });

  it('deletes a task and removes it from the database', async () => {
    const fixture = await createFixture();
    const task = await Task.create({
      title: 'Delete me',
      project: fixture.project._id,
      columnId: 'todo',
      order: 1000,
    });

    const res = await request(app)
      .delete(`/api/tasks/${task._id}`)
      .set('Cookie', fixture.cookie);

    expect(res.status).toBe(200);
    expect(await Task.findById(task._id)).toBeNull();
  });

  it('returns 400 for malformed project and task IDs', async () => {
    const fixture = await createFixture();

    const projectRes = await request(app)
      .get('/api/projects/not-an-object-id/tasks')
      .set('Cookie', fixture.cookie);
    expect(projectRes.status).toBe(400);

    const taskRes = await request(app)
      .get('/api/tasks/not-an-object-id')
      .set('Cookie', fixture.cookie);
    expect(taskRes.status).toBe(400);
  });

  it('returns 404 for missing project and task resources', async () => {
    const fixture = await createFixture();
    const missingId = new mongoose.Types.ObjectId();

    const projectRes = await request(app)
      .get(`/api/projects/${missingId}/tasks`)
      .set('Cookie', fixture.cookie);
    expect(projectRes.status).toBe(404);

    const taskRes = await request(app)
      .get(`/api/tasks/${missingId}`)
      .set('Cookie', fixture.cookie);
    expect(taskRes.status).toBe(404);
  });

  it('rejects malformed task creation and status requests with 400', async () => {
    const fixture = await createFixture();

    const missingTitle = await request(app)
      .post(`/api/projects/${fixture.project._id}/tasks`)
      .set('Cookie', fixture.cookie)
      .send({ columnId: 'todo' });
    expect(missingTitle.status).toBe(400);
    expect(await Task.countDocuments({ project: fixture.project._id })).toBe(0);

    const invalidPriority = await request(app)
      .post(`/api/projects/${fixture.project._id}/tasks`)
      .set('Cookie', fixture.cookie)
      .send({ title: 'Invalid priority', columnId: 'todo', priority: 'urgent' });
    expect(invalidPriority.status).toBe(400);
    expect(await Task.countDocuments({ project: fixture.project._id })).toBe(0);

    const task = await Task.create({
      title: 'Status validation',
      project: fixture.project._id,
      columnId: 'todo',
      order: 1000,
    });

    const invalidStatus = await request(app)
      .patch(`/api/tasks/${task._id}/status`)
      .set('Cookie', fixture.cookie)
      .send({ columnId: 'done', order: 'third' });
    expect(invalidStatus.status).toBe(400);
  });

  it('filters searched tasks by priority and assignee', async () => {
    const fixture = await createFixture();
    const { member } = await createMember(fixture.workspace);

    await Task.create([
      {
        title: 'High assigned task',
        project: fixture.project._id,
        columnId: 'todo',
        order: 1000,
        priority: 'high',
        assignedTo: member._id,
      },
      {
        title: 'Low assigned task',
        project: fixture.project._id,
        columnId: 'todo',
        order: 2000,
        priority: 'low',
        assignedTo: member._id,
      },
    ]);

    const res = await request(app)
      .get('/api/tasks')
      .set('Cookie', fixture.cookie)
      .query({ priority: 'high', assignee: member._id.toString() });

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0].title).toBe('High assigned task');
  });
});
