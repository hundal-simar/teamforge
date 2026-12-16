import mongoose from 'mongoose';
import request from 'supertest';
import app from './helpers/testApp.js';
import { registerAndLogin } from './helpers/createTestUser.js';
import Project from '../models/Project.js';
import Task from '../models/Task.js';
import User from '../models/User.js';
import Workspace from '../models/Workspace.js';

const unique = (prefix) => `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;

const createWorkspace = async (cookie) => {
  const res = await request(app)
    .post('/api/workspaces')
    .set('Cookie', cookie)
    .send({ name: unique('Project Workspace'), slug: unique('project-ws') });

  expect(res.status).toBe(201);
  return Workspace.findById(res.body._id);
};

const createProject = async (cookie, workspace, name = unique('Project')) => {
  const res = await request(app)
    .post(`/api/workspaces/${workspace._id}/projects`)
    .set('Cookie', cookie)
    .send({ name });

  expect(res.status).toBe(201);
  return Project.findById(res.body._id);
};

const createFixture = async () => {
  const { cookie, userData } = await registerAndLogin();
  const owner = await User.findOne({ email: userData.email });
  const workspace = await createWorkspace(cookie);
  const project = await createProject(cookie, workspace);

  return { cookie, owner, workspace, project };
};

const addWorkspaceUser = async (workspace, role) => {
  const { cookie, userData } = await registerAndLogin();
  const user = await User.findOne({ email: userData.email });
  workspace.members.push({ user: user._id, role });
  await workspace.save();
  return { cookie, user };
};

describe('Project and board APIs', () => {
  it('creates a project with default columns and persists it', async () => {
    const { cookie, workspace } = await createFixture();
    const name = unique('Created Project');
    const description = 'Project API integration coverage';

    const res = await request(app)
      .post(`/api/workspaces/${workspace._id}/projects`)
      .set('Cookie', cookie)
      .send({ name, description });

    expect(res.status).toBe(201);
    const project = await Project.findById(res.body._id);
    expect(project.name).toBe(name);
    expect(project.description).toBe(description);
    expect(project.workspace.toString()).toBe(workspace._id.toString());
    expect(project.columns.map(({ id, name: columnName, order }) => ({ id, name: columnName, order }))).toEqual([
      { id: 'todo', name: 'To Do', order: 0 },
      { id: 'in-progress', name: 'In Progress', order: 1 },
      { id: 'done', name: 'Done', order: 2 },
    ]);
  });

  it('rejects invalid project creation and duplicate names', async () => {
    const { cookie, workspace, project } = await createFixture();

    const invalid = await request(app)
      .post(`/api/workspaces/${workspace._id}/projects`)
      .set('Cookie', cookie)
      .send({ name: '   ' });

    expect(invalid.status).toBe(400);
    expect(await Project.countDocuments({ workspace: workspace._id })).toBe(1);

    const duplicate = await request(app)
      .post(`/api/workspaces/${workspace._id}/projects`)
      .set('Cookie', cookie)
      .send({ name: project.name });

    expect(duplicate.status).toBe(409);
    expect(await Project.countDocuments({ workspace: workspace._id, name: project.name })).toBe(1);
  });

  it('lists only workspace projects and omits board columns', async () => {
    const { cookie, workspace, project } = await createFixture();
    const first = await createProject(cookie, workspace, unique('List Project A'));
    const second = await createProject(cookie, workspace, unique('List Project B'));
    const otherWorkspace = await createWorkspace(cookie);
    await createProject(cookie, otherWorkspace, unique('Other Workspace Project'));

    const res = await request(app)
      .get(`/api/workspaces/${workspace._id}/projects`)
      .set('Cookie', cookie);

    expect(res.status).toBe(200);
    expect(res.body.map((project) => project._id).sort()).toEqual(
      [project._id.toString(), first._id.toString(), second._id.toString()].sort()
    );
    expect(res.body.every((project) => !Object.prototype.hasOwnProperty.call(project, 'columns'))).toBe(true);
  });

  it('allows a workspace member to fetch a project detail', async () => {
    const { workspace, project } = await createFixture();
    const { cookie } = await addWorkspaceUser(workspace, 'member');

    const res = await request(app)
      .get(`/api/projects/${project._id}`)
      .set('Cookie', cookie);

    expect(res.status).toBe(200);
    expect(res.body._id).toBe(project._id.toString());
    expect(res.body.name).toBe(project.name);
    expect(res.body.workspace._id).toBe(workspace._id.toString());
  });

  it('allows an admin to update project columns and persists the new board configuration', async () => {
    const { workspace, project } = await createFixture();
    const { cookie } = await addWorkspaceUser(workspace, 'admin');
    const columns = [
      { id: 'backlog', name: 'Backlog', order: 0 },
      { id: 'active', name: 'Active', order: 1 },
      { id: 'done', name: 'Done', order: 2 },
    ];

    const res = await request(app)
      .patch(`/api/projects/${project._id}/columns`)
      .set('Cookie', cookie)
      .send({ columns });

    expect(res.status).toBe(200);
    expect((await Project.findById(project._id)).columns.map(({ id, name, order }) => ({ id, name, order }))).toEqual(columns);
  });

  it('rejects empty or duplicate project columns without changing existing columns', async () => {
    const { cookie, project } = await createFixture();
    const originalColumns = (await Project.findById(project._id)).columns.map((column) => column.toObject());

    const empty = await request(app)
      .patch(`/api/projects/${project._id}/columns`)
      .set('Cookie', cookie)
      .send({ columns: [] });
    expect(empty.status).toBe(400);

    const duplicateIds = await request(app)
      .patch(`/api/projects/${project._id}/columns`)
      .set('Cookie', cookie)
      .send({
        columns: [
          { id: 'duplicate', name: 'One', order: 0 },
          { id: 'duplicate', name: 'Two', order: 1 },
        ],
      });
    expect(duplicateIds.status).toBe(400);

    const saved = await Project.findById(project._id);
    expect(saved.columns.map(({ id, name, order }) => ({ id, name, order }))).toEqual(
      originalColumns.map(({ id, name, order }) => ({ id, name, order }))
    );
  });

  it('returns project board details and sorted tasks for a member', async () => {
    const { cookie: ownerCookie, workspace, project } = await createFixture();
    const { cookie, user } = await addWorkspaceUser(workspace, 'member');
    const otherWorkspace = await createWorkspace(ownerCookie);
    const otherProject = await createProject(ownerCookie, otherWorkspace);
    await Task.create([
      {
        title: 'Later task',
        project: project._id,
        columnId: 'todo',
        order: 2000,
      },
      {
        title: 'Earlier task',
        project: project._id,
        columnId: 'todo',
        order: 1000,
        assignedTo: user._id,
      },
      {
        title: 'Task from another project',
        project: otherProject._id,
        columnId: 'todo',
        order: 500,
      },
    ]);

    const res = await request(app)
      .get(`/api/projects/${project._id}/board`)
      .set('Cookie', cookie);

    expect(res.status).toBe(200);
    expect(res.body.cached).toBe(false);
    expect(res.body.project._id).toBe(project._id.toString());
    expect(res.body.project.workspace.name).toBe(workspace.name);
    expect(res.body.tasks.map((task) => task.title)).toEqual(['Earlier task', 'Later task']);
    expect(res.body.tasks[0].assignedTo.username).toBe(user.username);
  });

  it('moves a task to a configured column and persists its new position in the board', async () => {
    const { cookie, project } = await createFixture();
    const task = await Task.create({
      title: 'Move across columns',
      project: project._id,
      columnId: 'todo',
      order: 1000,
    });

    const moved = await request(app)
      .patch(`/api/tasks/${task._id}/status`)
      .set('Cookie', cookie)
      .send({ columnId: 'in-progress', order: 2500 });

    expect(moved.status).toBe(200);
    const savedTask = await Task.findById(task._id);
    expect(savedTask.columnId).toBe('in-progress');
    expect(savedTask.order).toBe(2500);

    const board = await request(app)
      .get(`/api/projects/${project._id}/board`)
      .set('Cookie', cookie);
    expect(board.status).toBe(200);
    expect(board.body.tasks).toHaveLength(1);
    expect(board.body.tasks[0].columnId).toBe('in-progress');
    expect(board.body.tasks[0].order).toBe(2500);
  });

  it('rejects a status destination that is not configured in the task project', async () => {
    const { cookie, project } = await createFixture();
    const task = await Task.create({
      title: 'Invalid destination',
      project: project._id,
      columnId: 'todo',
      order: 1000,
    });

    const res = await request(app)
      .patch(`/api/tasks/${task._id}/status`)
      .set('Cookie', cookie)
      .send({ columnId: 'not-a-project-column', order: 1000 });

    expect(res.status).toBe(400);
    const savedTask = await Task.findById(task._id);
    expect(savedTask.columnId).toBe('todo');
    expect(savedTask.order).toBe(1000);
  });

  it('denies outsiders access to project details, boards, columns and workspace project lists', async () => {
    const { workspace, project } = await createFixture();
    const { cookie: outsiderCookie } = await registerAndLogin();

    const detail = await request(app)
      .get(`/api/projects/${project._id}`)
      .set('Cookie', outsiderCookie);
    expect(detail.status).toBe(403);

    const board = await request(app)
      .get(`/api/projects/${project._id}/board`)
      .set('Cookie', outsiderCookie);
    expect(board.status).toBe(403);

    const update = await request(app)
      .patch(`/api/projects/${project._id}/columns`)
      .set('Cookie', outsiderCookie)
      .send({ columns: [{ id: 'new', name: 'New', order: 0 }] });
    expect(update.status).toBe(403);

    const list = await request(app)
      .get(`/api/workspaces/${workspace._id}/projects`)
      .set('Cookie', outsiderCookie);
    expect(list.status).toBe(403);
  });

  it('prevents a member of another workspace from accessing a project or its board', async () => {
    const fixture = await createFixture();
    const { cookie: otherOwnerCookie } = await registerAndLogin();
    const otherWorkspace = await createWorkspace(otherOwnerCookie);
    const otherProject = await createProject(otherOwnerCookie, otherWorkspace);

    const detail = await request(app)
      .get(`/api/projects/${fixture.project._id}`)
      .set('Cookie', otherOwnerCookie);
    expect(detail.status).toBe(403);

    const board = await request(app)
      .get(`/api/projects/${fixture.project._id}/board`)
      .set('Cookie', otherOwnerCookie);
    expect(board.status).toBe(403);

    const list = await request(app)
      .get(`/api/workspaces/${fixture.workspace._id}/projects`)
      .set('Cookie', otherOwnerCookie);
    expect(list.status).toBe(403);

    expect(await Project.findById(otherProject._id)).not.toBeNull();
  });

  it('returns 400 for malformed project IDs and 404 for missing projects', async () => {
    const { cookie } = await createFixture();
    const malformedDetail = await request(app)
      .get('/api/projects/not-an-object-id')
      .set('Cookie', cookie);
    expect(malformedDetail.status).toBe(400);

    const malformedBoard = await request(app)
      .get('/api/projects/not-an-object-id/board')
      .set('Cookie', cookie);
    expect(malformedBoard.status).toBe(400);

    const missingId = new mongoose.Types.ObjectId();
    const missingDetail = await request(app)
      .get(`/api/projects/${missingId}`)
      .set('Cookie', cookie);
    expect(missingDetail.status).toBe(404);

    const missingBoard = await request(app)
      .get(`/api/projects/${missingId}/board`)
      .set('Cookie', cookie);
    expect(missingBoard.status).toBe(404);
  });
});
