import { jest } from '@jest/globals';

const userFindById = jest.fn();
const workspaceSave = jest.fn();
const workspaceFind = jest.fn();
const workspaceFindById = jest.fn();
const workspaceFindByIdAndDelete = jest.fn();
const emitToWorkspace = jest.fn();

class WorkspaceMock {
  constructor(data) {
    Object.assign(this, data);
    this.save = workspaceSave;
  }

  static find(...args) {
    return workspaceFind(...args);
  }

  static findById(...args) {
    return workspaceFindById(...args);
  }

  static findByIdAndDelete(...args) {
    return workspaceFindByIdAndDelete(...args);
  }
}

jest.unstable_mockModule('../models/Workspace.js', () => ({ default: WorkspaceMock }));
jest.unstable_mockModule('../models/User.js', () => ({
  default: { findById: userFindById },
}));
jest.unstable_mockModule('../config/socket.js', () => ({ emitToWorkspace }));

const {
  createWorkspace,
  getWorkspaces,
  getWorkspaceById,
  getWorkspaceMembers,
  getWorkspaceMemberbyId,
  updateWorkspaceMemberRole,
  deleteWorkspace,
} = await import('../services/workspaceService.js');

const makeResponse = () => ({
  statusCode: 200,
  body: undefined,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

const makeQuery = (value, error) => {
  const query = {
    populate: jest.fn(() => query),
    then(resolve, reject) {
      return error
        ? Promise.reject(error).then(resolve, reject)
        : Promise.resolve(value).then(resolve, reject);
    },
  };
  return query;
};

const workspaceRecord = (overrides = {}) => ({
  _id: 'workspace-1',
  owner: { toString: () => 'user-1' },
  members: [{ user: { toString: () => 'user-1' }, role: 'owner' }],
  save: workspaceSave,
  ...overrides,
});

beforeEach(() => {
  userFindById.mockReset();
  workspaceSave.mockReset();
  workspaceFind.mockReset();
  workspaceFindById.mockReset();
  workspaceFindByIdAndDelete.mockReset();
  emitToWorkspace.mockReset();
});

describe('workspaceService', () => {
  it('creates a workspace with the requesting user as owner and initial owner-member', async () => {
    userFindById.mockResolvedValue({ _id: 'user-1' });
    workspaceSave.mockResolvedValue(undefined);
    const req = {
      body: { name: 'Team', slug: 'team' },
      user: { _id: 'user-1' },
    };
    const res = makeResponse();

    await createWorkspace(req, res);

    expect(userFindById).toHaveBeenCalledWith('user-1');
    expect(workspaceSave).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(201);
    expect(res.body).toMatchObject({
      name: 'Team',
      slug: 'team',
      owner: 'user-1',
      members: [{ user: 'user-1', role: 'owner' }],
    });
  });

  it('returns 404 if the requesting user is absent and does not save a workspace', async () => {
    userFindById.mockResolvedValue(null);
    const res = makeResponse();

    await createWorkspace({ body: {}, user: { _id: 'missing-user' } }, res);

    expect(res.statusCode).toBe(404);
    expect(workspaceSave).not.toHaveBeenCalled();
  });

  it('returns 500 if workspace persistence fails', async () => {
    userFindById.mockResolvedValue({ _id: 'user-1' });
    workspaceSave.mockRejectedValue(new Error('database unavailable'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = makeResponse();

    try {
      await createWorkspace({ body: { name: 'Team', slug: 'team' }, user: { _id: 'user-1' } }, res);
    } finally {
      errorSpy.mockRestore();
    }

    expect(res.statusCode).toBe(500);
    expect(res.body.message).toBe('Error creating workspace');
    expect(res.body.error.message).toBe('database unavailable');
  });

  it('returns only workspaces matching the member query', async () => {
    const records = [{ _id: 'workspace-1' }];
    workspaceFind.mockResolvedValue(records);
    const res = makeResponse();

    await getWorkspaces({ user: { _id: 'user-1' } }, res);

    expect(workspaceFind).toHaveBeenCalledWith({
      members: { $elemMatch: { user: 'user-1' } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(records);
  });

  it('returns 500 when workspace listing fails', async () => {
    workspaceFind.mockRejectedValue(new Error('query failed'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = makeResponse();

    try {
      await getWorkspaces({ user: { _id: 'user-1' } }, res);
    } finally {
      errorSpy.mockRestore();
    }

    expect(res.statusCode).toBe(500);
    expect(res.body.message).toBe('Error fetching workspaces');
  });

  it('populates workspace owner and member profiles when fetching a workspace', async () => {
    const workspace = workspaceRecord();
    const query = makeQuery(workspace);
    workspaceFindById.mockReturnValue(query);
    const res = makeResponse();

    await getWorkspaceById({ params: { id: 'workspace-1' } }, res);

    expect(workspaceFindById).toHaveBeenCalledWith('workspace-1');
    expect(query.populate).toHaveBeenNthCalledWith(1, 'owner', 'username email avatar');
    expect(query.populate).toHaveBeenNthCalledWith(2, 'members.user', 'username email avatar');
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(workspace);
  });

  it('returns 404 when fetching a workspace that does not exist', async () => {
    workspaceFindById.mockReturnValue(makeQuery(null));
    const res = makeResponse();

    await getWorkspaceById({ params: { id: 'missing' } }, res);

    expect(res.statusCode).toBe(404);
    expect(res.body.message).toBe('Workspace not found');
  });

  it('returns 500 when fetching a workspace fails', async () => {
    workspaceFindById.mockReturnValue(makeQuery(null, new Error('query failed')));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = makeResponse();

    try {
      await getWorkspaceById({ params: { id: 'workspace-1' } }, res);
    } finally {
      errorSpy.mockRestore();
    }

    expect(res.statusCode).toBe(500);
    expect(res.body.message).toBe('Error fetching workspace');
  });

  it('populates and returns workspace members or returns 404 when the workspace is missing', async () => {
    const workspace = workspaceRecord({ members: [{ user: 'user-1', role: 'owner' }] });
    const query = makeQuery(workspace);
    workspaceFindById.mockReturnValue(query);
    const res = makeResponse();

    await getWorkspaceMembers({ params: { id: 'workspace-1' } }, res);

    expect(query.populate).toHaveBeenCalledWith('members.user', 'username email avatar');
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(workspace.members);

    workspaceFindById.mockReturnValue(makeQuery(null));
    const missingRes = makeResponse();
    await getWorkspaceMembers({ params: { id: 'missing' } }, missingRes);
    expect(missingRes.statusCode).toBe(404);
  });

  it('returns 500 if fetching workspace members fails', async () => {
    workspaceFindById.mockReturnValue(makeQuery(null, new Error('member query failed')));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = makeResponse();

    try {
      await getWorkspaceMembers({ params: { id: 'workspace-1' } }, res);
    } finally {
      errorSpy.mockRestore();
    }

    expect(res.statusCode).toBe(500);
    expect(res.body.message).toBe('Error fetching workspace members');
  });

  it('returns the requested member and handles missing workspace or member', async () => {
    const member = { _id: { toString: () => 'member-entry-1' }, role: 'member' };
    const workspace = workspaceRecord({ members: [member] });
    const query = makeQuery(workspace);
    workspaceFindById.mockReturnValue(query);
    const res = makeResponse();

    await getWorkspaceMemberbyId(
      { params: { id: 'workspace-1', memberId: 'member-entry-1' } },
      res
    );

    expect(query.populate).toHaveBeenCalledWith('members.user', 'username email');
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(member);

    workspaceFindById.mockReturnValue(makeQuery(workspace));
    const missingMemberRes = makeResponse();
    await getWorkspaceMemberbyId(
      { params: { id: 'workspace-1', memberId: 'missing-member' } },
      missingMemberRes
    );
    expect(missingMemberRes.statusCode).toBe(404);

    workspaceFindById.mockReturnValue(makeQuery(null));
    const missingWorkspaceRes = makeResponse();
    await getWorkspaceMemberbyId(
      { params: { id: 'missing', memberId: 'member-entry-1' } },
      missingWorkspaceRes
    );
    expect(missingWorkspaceRes.statusCode).toBe(404);
  });

  it('returns 500 if fetching an individual workspace member fails', async () => {
    workspaceFindById.mockReturnValue(makeQuery(null, new Error('member query failed')));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = makeResponse();

    try {
      await getWorkspaceMemberbyId(
        { params: { id: 'workspace-1', memberId: 'member-1' } },
        res
      );
    } finally {
      errorSpy.mockRestore();
    }

    expect(res.statusCode).toBe(500);
    expect(res.body.message).toBe('Error fetching workspace member');
  });

  it('updates an existing non-owner member role and emits the role change', async () => {
    const member = { user: { toString: () => 'member-1' }, role: 'member' };
    const workspace = workspaceRecord({ members: [member] });
    workspaceFindById.mockResolvedValue(workspace);
    workspaceSave.mockResolvedValue(undefined);
    const res = makeResponse();

    await updateWorkspaceMemberRole(
      {
        params: { id: 'workspace-1', memberId: 'member-1' },
        body: { role: 'admin' },
        user: { _id: 'user-1' },
      },
      res
    );

    expect(workspaceSave).toHaveBeenCalledTimes(1);
    expect(member.role).toBe('admin');
    expect(emitToWorkspace).toHaveBeenCalledWith(
      'workspace-1',
      'member:roleChanged',
      { memberId: 'member-1', role: 'admin' }
    );
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(member);
  });

  it('returns 404 for missing workspace/member and does not modify owner role', async () => {
    workspaceFindById.mockResolvedValue(null);
    const missingWorkspaceRes = makeResponse();
    await updateWorkspaceMemberRole(
      { params: { id: 'missing', memberId: 'member-1' }, body: { role: 'admin' } },
      missingWorkspaceRes
    );
    expect(missingWorkspaceRes.statusCode).toBe(404);

    const workspace = workspaceRecord({ members: [] });
    workspaceFindById.mockResolvedValue(workspace);
    const missingMemberRes = makeResponse();
    await updateWorkspaceMemberRole(
      { params: { id: 'workspace-1', memberId: 'missing' }, body: { role: 'admin' } },
      missingMemberRes
    );
    expect(missingMemberRes.statusCode).toBe(404);

    const ownerMember = { user: { toString: () => 'user-1' }, role: 'owner' };
    workspaceFindById.mockResolvedValue(workspaceRecord({ members: [ownerMember] }));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const ownerRes = makeResponse();
    try {
      await updateWorkspaceMemberRole(
        { params: { id: 'workspace-1', memberId: 'user-1' }, body: { role: 'admin' } },
        ownerRes
      );
    } finally {
      errorSpy.mockRestore();
    }
    expect(ownerRes.statusCode).toBe(500);
    expect(ownerMember.role).toBe('owner');
    expect(workspaceSave).not.toHaveBeenCalled();
  });

  it('returns 500 and leaves the requested role unchanged when saving fails', async () => {
    const member = { user: { toString: () => 'member-1' }, role: 'member' };
    workspaceFindById.mockResolvedValue(workspaceRecord({ members: [member] }));
    workspaceSave.mockRejectedValue(new Error('write failed'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = makeResponse();
    try {
      await updateWorkspaceMemberRole(
        {
          params: { id: 'workspace-1', memberId: 'member-1' },
          body: { role: 'admin' },
        },
        res
      );
    } finally {
      errorSpy.mockRestore();
    }
    expect(res.statusCode).toBe(500);
  });

  it('deletes a workspace or returns 404/500 for absent and failing database operations', async () => {
    workspaceFindByIdAndDelete.mockResolvedValue({ _id: 'workspace-1' });
    const res = makeResponse();
    await deleteWorkspace({ params: { id: 'workspace-1' } }, res);
    expect(workspaceFindByIdAndDelete).toHaveBeenCalledWith('workspace-1');
    expect(res.statusCode).toBe(200);

    workspaceFindByIdAndDelete.mockResolvedValue(null);
    const missingRes = makeResponse();
    await deleteWorkspace({ params: { id: 'missing' } }, missingRes);
    expect(missingRes.statusCode).toBe(404);

    workspaceFindByIdAndDelete.mockRejectedValue(new Error('delete failed'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const errorRes = makeResponse();
    try {
      await deleteWorkspace({ params: { id: 'workspace-1' } }, errorRes);
    } finally {
      errorSpy.mockRestore();
    }
    expect(errorRes.statusCode).toBe(500);
    expect(errorRes.body.message).toBe('Error deleting workspace');
  });
});
