import { jest } from '@jest/globals';

const taskCreate = jest.fn();
const taskFindOneSort = jest.fn();
const taskFindOne = jest.fn(() => ({ sort: taskFindOneSort }));
const taskLimit = jest.fn();
const taskLean = jest.fn();
const taskFind = jest.fn(() => ({ limit: taskLimit.mockReturnValue({ lean: taskLean }) }));
const projectFindOneSort = jest.fn();
const projectFindOne = jest.fn(() => ({ sort: projectFindOneSort }));
const projectFindById = jest.fn();
const projectFind = jest.fn();
const workspaceFind = jest.fn();

jest.unstable_mockModule('../models/Task.js', () => ({
  default: { create: taskCreate, findOne: taskFindOne, find: taskFind },
}));
jest.unstable_mockModule('../models/Project.js', () => ({
  default: { findOne: projectFindOne, findById: projectFindById, find: projectFind },
}));
jest.unstable_mockModule('../models/Workspace.js', () => ({
  default: { find: workspaceFind },
}));

const { executeTool } = await import('../utils/toolExecutor.js');

const workspaceId = 'workspace-1';
const workspaceRef = {
  toString: () => workspaceId,
  equals: value => value === workspaceId,
};
const projectId = 'project-1';
const project = {
  _id: { toString: () => projectId },
  workspace: workspaceId,
  columns: [
    { id: 'doing', name: 'Doing', order: 2 },
    { id: 'todo', name: 'To do', order: 0 },
  ],
};

describe('AI task tool executor', () => {
  beforeEach(() => {
    taskCreate.mockReset();
    taskFindOne.mockClear();
    taskFindOneSort.mockReset();
    taskLimit.mockReset();
    taskLean.mockReset();
    taskFind.mockClear();
    projectFindOne.mockClear();
    projectFindOneSort.mockReset();
    projectFindById.mockReset();
    projectFind.mockReset();
    workspaceFind.mockReset();
  });

  it('rejects unknown tools and invalid arguments without querying storage', async () => {
    await expect(executeTool('unknown', {}, 'user-1')).resolves.toEqual({
      success: false,
      error: 'Unknown tool: unknown',
    });
    await expect(executeTool('createTask', { title: '' }, 'user-1'))
      .resolves.toMatchObject({ success: false, error: expect.stringContaining('Invalid task arguments') });
    await expect(executeTool('searchTasks', { query: 'x', status: 'in_progress' }, 'user-1'))
      .resolves.toMatchObject({ success: false, error: expect.stringContaining('Invalid search arguments') });
    expect(workspaceFind).not.toHaveBeenCalled();
    expect(taskCreate).not.toHaveBeenCalled();
  });

  it('creates a task in the earliest project and next column position for the user', async () => {
    workspaceFind.mockResolvedValue([{ _id: workspaceRef }]);
    projectFindOneSort.mockResolvedValue(project);
    taskFindOneSort.mockResolvedValue({ order: 4 });
    taskCreate.mockResolvedValue({
      _id: { toString: () => 'task-1' },
      title: 'Release feature',
    });

    const result = await executeTool('createTask', {
      title: 'Release feature',
      dueDate: '2025-01-02T00:00:00.000Z',
      priority: 'high',
    }, 'user-1');

    expect(result).toEqual({ success: true, taskId: 'task-1', title: 'Release feature' });
    expect(projectFindOne).toHaveBeenCalledWith({ workspace: { $in: [workspaceRef] } });
    expect(projectFindOneSort).toHaveBeenCalledWith({ createdAt: 1 });
    expect(taskFindOne).toHaveBeenCalledWith({ project: projectId, columnId: 'todo' });
    expect(taskFindOneSort).toHaveBeenCalledWith({ order: -1 });
    expect(taskCreate).toHaveBeenCalledWith({
      title: 'Release feature',
      dueDate: new Date('2025-01-02T00:00:00.000Z'),
      priority: 'high',
      createdBy: 'user-1',
      order: 5,
      columnId: 'todo',
      project: projectId,
    });
  });

  it('refuses explicit projects outside the user’s workspaces and handles absent defaults', async () => {
    projectFindById.mockResolvedValue({ ...project, workspace: 'workspace-other' });
    workspaceFind.mockResolvedValue([{ _id: workspaceRef }]);

    await expect(executeTool('createTask', {
      title: 'Unauthorized',
      projectId,
    }, 'user-1')).resolves.toEqual({
      success: false,
      error: "You don't have access to that project.",
    });
    expect(taskCreate).not.toHaveBeenCalled();

    workspaceFind.mockResolvedValueOnce([]);
    await expect(executeTool('createTask', { title: 'No workspace' }, 'user-1'))
      .resolves.toMatchObject({ success: false, error: expect.stringContaining('workspace') });
  });

  it('searches only accessible projects and uses valid project column status values', async () => {
    workspaceFind.mockResolvedValue([{ _id: workspaceRef }]);
    projectFind.mockResolvedValue([{ _id: projectId }]);
    taskLean.mockResolvedValue([
      { title: 'Release feature', columnId: 'in-progress', dueDate: null },
    ]);

    const result = await executeTool('searchTasks', {
      query: 'release',
      status: 'in-progress',
    }, 'user-1');

    expect(result).toEqual({
      success: true,
      count: 1,
      tasks: [{ title: 'Release feature', status: 'in-progress', dueDate: null }],
    });
    expect(projectFind).toHaveBeenCalledWith({ workspace: { $in: [workspaceRef] } }, '_id');
    expect(taskFind).toHaveBeenCalledWith({
      project: { $in: [projectId] },
      title: { $regex: 'release', $options: 'i' },
      columnId: 'in-progress',
    });
    expect(taskLimit).toHaveBeenCalledWith(5);
  });

  it('checks workspace access before returning projects or columns', async () => {
    workspaceFind.mockResolvedValue([{ _id: workspaceRef }]);
    projectFind.mockResolvedValue([{ _id: { toString: () => projectId }, name: 'Main' }]);
    await expect(executeTool('getProjects', { workspaceId }, 'user-1')).resolves.toEqual({
      success: true,
      projects: [{ id: projectId, name: 'Main' }],
    });

    projectFindById.mockResolvedValue(project);
    await expect(executeTool('getColumns', { projectId }, 'user-1')).resolves.toEqual({
      success: true,
      columns: [{ id: 'todo', name: 'To do' }, { id: 'doing', name: 'Doing' }],
    });

    workspaceFind.mockResolvedValue([]);
    await expect(executeTool('getProjects', { workspaceId }, 'user-1'))
      .resolves.toMatchObject({ success: false, error: expect.stringContaining('access') });
    await expect(executeTool('getColumns', { projectId }, 'user-1'))
      .resolves.toMatchObject({ success: false, error: expect.stringContaining('access') });
    expect(projectFind).toHaveBeenCalledTimes(1);
  });

  it('returns structured errors for missing records and caught database failures', async () => {
    workspaceFind.mockResolvedValue([]);
    await expect(executeTool('getWorkspaces', {}, 'user-1'))
      .resolves.toEqual({ success: true, workspaces: [] });
    projectFindById.mockResolvedValue(null);
    await expect(executeTool('getColumns', { projectId }, 'user-1'))
      .resolves.toEqual({ success: false, error: 'Project not found.' });

    workspaceFind.mockRejectedValueOnce(new Error('Mongo unavailable'));
    await expect(executeTool('getWorkspaces', {}, 'user-1')).resolves.toEqual({
      success: false,
      error: 'Mongo unavailable',
    });
  });
});
