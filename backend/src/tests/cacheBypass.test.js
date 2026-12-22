import { jest } from '@jest/globals';

const projectFindById = jest.fn();
const taskFind = jest.fn();
const cacheGet = jest.fn();
const cacheSet = jest.fn();

jest.unstable_mockModule('../models/Project.js', () => ({
  default: { findById: projectFindById },
}));
jest.unstable_mockModule('../models/Task.js', () => ({
  default: { find: taskFind },
}));
jest.unstable_mockModule('../utils/cache.js', () => ({
  cacheGet,
  cacheSet,
  boardCacheKey: (projectId) => `board:${projectId}`,
}));

const { getBoard } = await import('../controllers/boardController.js');

describe('development cache bypass', () => {
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    process.env.NODE_ENV = 'development';
    projectFindById.mockReset();
    taskFind.mockReset();
    cacheGet.mockReset();
    cacheSet.mockReset();
  });

  afterAll(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  });

  it('bypasses board reads and writes only when explicitly requested in development', async () => {
    const project = { _id: 'project-1' };
    const tasks = [{ _id: 'task-1' }];
    const populateProject = jest.fn().mockResolvedValue(project);
    const sortTasks = jest.fn().mockResolvedValue(tasks);
    projectFindById.mockReturnValue({ populate: populateProject });
    taskFind.mockReturnValue({
      populate: jest.fn().mockReturnValue({ sort: sortTasks }),
    });

    const response = { status: jest.fn(), json: jest.fn() };
    response.status.mockReturnValue(response);

    await getBoard({
      params: { id: 'project-1' },
      get: jest.fn((name) =>
        name === 'x-teamforge-cache-bypass' || name === 'x-teamforge-benchmark' ? '1' : undefined
      ),
    }, response);

    expect(cacheGet).not.toHaveBeenCalled();
    expect(cacheSet).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.json).toHaveBeenCalledWith({ project, tasks, cached: false });
  });

  it('ignores the bypass header outside development', async () => {
    process.env.NODE_ENV = 'production';
    const cachedBoard = { project: { _id: 'project-1' }, tasks: [] };
    cacheGet.mockResolvedValue(cachedBoard);

    const response = { status: jest.fn(), json: jest.fn() };
    response.status.mockReturnValue(response);

    await getBoard({
      params: { id: 'project-1' },
      get: jest.fn((name) =>
        name === 'x-teamforge-cache-bypass' || name === 'x-teamforge-benchmark' ? '1' : undefined
      ),
    }, response);

    expect(cacheGet).toHaveBeenCalledWith('board:project-1');
    expect(projectFindById).not.toHaveBeenCalled();
    expect(response.json).toHaveBeenCalledWith({ ...cachedBoard, cached: true });
  });
});
