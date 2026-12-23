import { ChatProjectError } from '@librechat/data-schemas';
import { PermissionBits, MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH } from 'librechat-data-provider';
import type { Response } from 'express';
import { createProjectHandlers } from './handlers';

const projectId = '507f1f77bcf86cd799439011';

function request(overrides: Record<string, unknown> = {}) {
  return {
    user: { id: 'owner', tenantId: 'tenant-a' },
    params: {},
    query: {},
    body: {},
    ...overrides,
  } as never;
}

function response() {
  const result = { statusCode: 200, body: undefined as unknown };
  const res = {
    status: jest.fn((statusCode: number) => {
      result.statusCode = statusCode;
      return res;
    }),
    end: jest.fn(() => res),
    json: jest.fn((body: unknown) => {
      result.body = body;
      return res;
    }),
  } as unknown as Response;
  return { res, result };
}

/** A grant lookup that answers with the caller's own project. */
const owned = (project: Record<string, unknown>) =>
  jest.fn().mockResolvedValue({
    project: { _id: projectId, user: 'owner', file_ids: [], ...project },
    owner: true,
    permissions: 15,
  });

function setup(overrides: Partial<Parameters<typeof createProjectHandlers>[0]> = {}) {
  const deps = {
    listChatProjects: jest.fn(),
    createChatProject: jest.fn().mockResolvedValue({ _id: projectId }),
    getChatProjectGrant: owned({}),
    updateChatProject: jest.fn().mockResolvedValue({ _id: projectId }),
    deleteChatProject: jest.fn().mockResolvedValue({ deletedCount: 1, modifiedCount: 1 }),
    assignConversationToProject: jest.fn(),
    addChatProjectFile: jest.fn(),
    removeChatProjectFile: jest.fn(),
    setChatProjectFileModes: jest.fn(),
    setChatProjectDefaultFileMode: jest.fn(),
    setChatProjectFileSummary: jest.fn().mockResolvedValue(true),
    summarizer: { start: jest.fn().mockResolvedValue([]) },
    releaseLostChats: jest.fn().mockResolvedValue(0),
    listSharedChatProjects: jest.fn().mockResolvedValue({ projects: [], hasMore: false }),
    countChatProjectShares: jest.fn().mockResolvedValue(0),
    getUserNames: jest.fn().mockResolvedValue(new Map()),
    getProjectFiles: jest.fn().mockResolvedValue([]),
    serveFile: jest.fn(),
    getAvailableProjectFiles: jest.fn().mockResolvedValue({ files: [], nextCursor: null }),
    ...overrides,
  };
  return { handlers: createProjectHandlers(deps), deps };
}

describe('deleting a project', () => {
  const stats = { deletedCount: 1, modifiedCount: 4 };
  const granted = (owner: boolean, permissions: number) => ({
    getChatProjectGrant: jest.fn().mockResolvedValue({
      project: { _id: projectId, user: owner ? 'user-1' : 'user-2', name: 'Secret plan' },
      owner,
      permissions,
    }),
    deleteChatProject: jest.fn().mockResolvedValue(stats),
    recordAuditEntry: jest.fn().mockResolvedValue({}),
  });
  const outcomes = (record: jest.Mock) => record.mock.calls.map(([entry]) => entry.outcome);

  async function remove(overrides: Parameters<typeof setup>[0]) {
    const { handlers, deps } = setup(overrides);
    const { res, result } = response();
    const user = { id: 'user-1', role: 'USER' };
    await handlers.deleteProject({ params: { projectId }, headers: {}, user } as never, res);
    return { deps, result };
  }

  it('lets the owner, and puts it on record without the name', async () => {
    const granting = granted(true, 15);
    const { result } = await remove(granting);
    expect(result).toEqual({ statusCode: 200, body: stats });
    expect(granting.deleteChatProject).toHaveBeenCalledWith('user-1', projectId);
    expect(outcomes(granting.recordAuditEntry)).toEqual(['success']);
    expect(granting.recordAuditEntry.mock.calls[0][0]).toMatchObject({
      action: 'project.deleted',
      actor: { id: 'user-1' },
      target: { type: 'project', id: projectId },
      metadata: { owner: 'user-1' },
    });
    expect(JSON.stringify(granting.recordAuditEntry.mock.calls)).not.toContain('Secret plan');
  });

  it('lets whoever manages projects, on record first and without the count of chats', async () => {
    const granting = granted(false, 0);
    const { result } = await remove({ ...granting, hasCapability: async () => true });
    expect(result).toEqual({ statusCode: 200, body: { deletedCount: 1, modifiedCount: 0 } });
    expect(granting.deleteChatProject).toHaveBeenCalledWith('user-2', projectId);
    expect(outcomes(granting.recordAuditEntry)).toEqual(['pending', 'success']);
  });

  it('leaves the project of somebody else alone when that cannot be put on record', async () => {
    const granting = granted(false, 0);
    granting.recordAuditEntry.mockRejectedValue(new Error('down'));
    const { result } = await remove({ ...granting, hasCapability: async () => true });
    expect(result.statusCode).toBe(500);
    expect(granting.deleteChatProject).not.toHaveBeenCalled();
  });

  it('does not keep an owner from deleting when the record is down', async () => {
    const granting = granted(true, 15);
    granting.recordAuditEntry.mockRejectedValue(new Error('down'));
    expect((await remove(granting)).result.statusCode).toBe(200);
  });

  it.each([
    ['an editor', 3, 403],
    ['a stranger', 0, 404],
  ])('refuses %s', async (_label, permissions, status) => {
    const granting = granted(false, permissions);
    const { result } = await remove({ ...granting, hasCapability: async () => false });
    expect(result.statusCode).toBe(status);
    expect(granting.deleteChatProject).not.toHaveBeenCalled();
    expect(granting.recordAuditEntry).not.toHaveBeenCalled();
  });

  it('records a failure when the deletion fails', async () => {
    const granting = granted(true, 15);
    granting.deleteChatProject.mockRejectedValue(new Error('down'));
    expect((await remove(granting)).result.statusCode).toBe(500);
    expect(outcomes(granting.recordAuditEntry)).toEqual(['failure']);
  });
});

describe('ChatProject handlers', () => {
  it.each([
    ['Project files are turned off', 403, 'CHAT_PROJECT_FILES_OFF'],
    ['Project file too large', 400, 'CHAT_PROJECT_FILE_TOO_LARGE'],
    ['Project file type not allowed', 400, 'CHAT_PROJECT_FILE_TYPE'],
    ['Project storage limit reached', 409, 'CHAT_PROJECT_STORAGE_LIMIT'],
  ] as const)('maps the attach refusal "%s" to %i %s', async (message, status, code) => {
    const { handlers } = setup({
      addChatProjectFile: jest.fn().mockRejectedValue(new ChatProjectError(code, message)),
    });
    const { res, result } = response();
    await handlers.addProjectFile(request({ params: { projectId }, body: { file_id: 'f' } }), res);

    expect(result.statusCode).toBe(status);
    expect(result.body).toEqual({ error: message, code });
  });

  it('answers 500 for an attach failure that is not a typed refusal', async () => {
    const { handlers } = setup({
      addChatProjectFile: jest.fn().mockRejectedValue(new Error('Project files are turned off')),
    });
    const { res, result } = response();
    await handlers.addProjectFile(request({ params: { projectId }, body: { file_id: 'f' } }), res);
    expect(result.statusCode).toBe(500);
  });

  describe('turned-off fields and the project cap', () => {
    const off = { projects: { maxInstructionsLength: 0, maxDescriptionLength: 0 } };

    it.each([
      ['create', { name: 'P', instructions: 'Be terse.' }],
      ['create', { name: 'P', description: 'About' }],
      ['update', { instructions: 'Be terse.' }],
      ['update', { description: 'About' }],
    ])('refuses a turned-off field on %s', async (action, body) => {
      const { handlers, deps } = setup();
      const { res, result } = response();
      const req = request({ body, config: off, params: { projectId } });
      await (action === 'create'
        ? handlers.createProject(req, res)
        : handlers.updateProject(req, res));

      expect(result.statusCode).toBe(400);
      expect(String((result.body as { error: string }).error)).toMatch(/turned off/);
      expect(deps.createChatProject).not.toHaveBeenCalled();
      expect(deps.updateChatProject).not.toHaveBeenCalled();
    });

    it('still accepts clearing a turned-off field', async () => {
      const { handlers, deps } = setup();
      const { res, result } = response();
      await handlers.updateProject(
        request({
          body: { instructions: '', description: '' },
          config: off,
          params: { projectId },
        }),
        res,
      );
      expect(result.statusCode).toBe(200);
      expect(deps.updateChatProject).toHaveBeenCalled();
    });

    it('answers 409 with a stable code when the user is at the cap', async () => {
      const { handlers } = setup({
        createChatProject: jest
          .fn()
          .mockRejectedValue(new ChatProjectError('CHAT_PROJECT_LIMIT', 'Project limit reached')),
      });
      const { res, result } = response();
      await handlers.createProject(request({ body: { name: 'P' } }), res);

      expect(result.statusCode).toBe(409);
      expect(result.body).toEqual({ error: 'Project limit reached', code: 'CHAT_PROJECT_LIMIT' });
    });
  });

  it.each([
    ['non-string', 42],
    ['oversized', 'x'.repeat(MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH + 1)],
  ])('rejects %s instructions on create before persistence', async (_label, instructions) => {
    const { handlers, deps } = setup();
    const { res, result } = response();
    await handlers.createProject(request({ body: { name: 'Project', instructions } }), res);
    expect(result.statusCode).toBe(400);
    expect(deps.createChatProject).not.toHaveBeenCalled();
  });

  it('rejects invalid update instructions before persistence', async () => {
    const { handlers, deps } = setup();
    const { res, result } = response();
    await handlers.updateProject(
      request({ params: { projectId }, body: { instructions: null } }),
      res,
    );
    expect(result.statusCode).toBe(400);
    expect(deps.updateChatProject).not.toHaveBeenCalled();
  });

  it('passes a contextRevision through and maps a stale one to a 409 conflict', async () => {
    const { handlers, deps } = setup({
      updateChatProject: jest.fn().mockRejectedValue(new Error('Project revision conflict')),
    });
    const { res, result } = response();
    await handlers.updateProject(
      request({ params: { projectId }, body: { name: 'Renamed', contextRevision: 3 } }),
      res,
    );
    expect(deps.updateChatProject).toHaveBeenCalledWith(
      'owner',
      projectId,
      { name: 'Renamed', contextRevision: 3, editor: 'owner' },
      undefined,
    );
    expect(result.statusCode).toBe(409);
    expect(result.body).toEqual({
      message: 'Project was changed by another session',
      code: 'CHAT_PROJECT_CONFLICT',
    });
  });

  it('keeps last-writer behavior when contextRevision is absent and rejects invalid values', async () => {
    const updateChatProject = jest.fn().mockResolvedValue({ _id: projectId });
    const { handlers } = setup({ updateChatProject });
    const ok = response();
    await handlers.updateProject(request({ params: { projectId }, body: { name: 'A' } }), ok.res);
    expect(ok.result.statusCode).toBe(200);
    expect(updateChatProject.mock.calls[0][2]).toEqual({ name: 'A', editor: 'owner' });

    const bad = response();
    await handlers.updateProject(
      request({ params: { projectId }, body: { name: 'A', contextRevision: -1 } }),
      bad.res,
    );
    expect(bad.result.statusCode).toBe(400);
    expect(updateChatProject).toHaveBeenCalledTimes(1);
  });

  it('refuses an over-long description instead of storing a shortened one', async () => {
    const { handlers, deps } = setup();
    const description = 'd'.repeat(41);
    const config = { config: { projects: { maxDescriptionLength: 40 } } };

    const created = response();
    await handlers.createProject(
      request({ body: { name: 'Project', description }, ...config }),
      created.res,
    );
    expect(created.result.statusCode).toBe(400);
    expect(created.result.body).toEqual({ error: 'description must be at most 40 characters' });
    expect(deps.createChatProject).not.toHaveBeenCalled();

    const updated = response();
    await handlers.updateProject(
      request({ params: { projectId }, body: { description }, ...config }),
      updated.res,
    );
    expect(updated.result.statusCode).toBe(400);
    expect(deps.updateChatProject).not.toHaveBeenCalled();
  });

  it('rejects attachments before persistence when RAG is disabled @scenario:rag-disabled', async () => {
    const { handlers, deps } = setup({
      isRagEnabled: () => false,
      addChatProjectFile: jest.fn().mockResolvedValue({ _id: projectId }),
    });
    const { res, result } = response();
    await handlers.addProjectFile(
      request({ params: { projectId }, body: { file_id: 'file-1' } }),
      res,
    );
    expect(result.statusCode).toBe(409);
    expect(result.body).toEqual({ error: 'Project file search is disabled' });
    expect(deps.addChatProjectFile).not.toHaveBeenCalled();
  });

  it('attaches a file when RAG is configured @scenario:rag-enabled', async () => {
    const project = { _id: projectId, file_ids: ['file-1'] };
    const { handlers } = setup({
      isRagEnabled: () => true,
      addChatProjectFile: jest.fn().mockResolvedValue(project),
    });
    const { res, result } = response();
    await handlers.addProjectFile(
      request({ params: { projectId }, body: { file_id: 'file-1' } }),
      res,
    );
    expect(result.statusCode).toBe(200);
    expect(result.body).toEqual({ ...project, permissions: 15 });
  });

  describe('file modes', () => {
    it('attaches a "context" file even when RAG is disabled', async () => {
      const project = { _id: projectId, file_ids: ['file-1'], context_file_ids: ['file-1'] };
      const { handlers, deps } = setup({
        isRagEnabled: () => false,
        addChatProjectFile: jest.fn().mockResolvedValue(project),
      });
      const { res, result } = response();
      await handlers.addProjectFile(
        request({ params: { projectId }, body: { file_id: 'file-1', mode: 'context' } }),
        res,
      );
      expect(result.statusCode).toBe(200);
      expect(deps.addChatProjectFile).toHaveBeenCalledWith(
        'owner',
        projectId,
        'file-1',
        undefined,
        'owner',
        'context',
      );
    });

    it('defaults an attach without a mode to "search"', async () => {
      const { handlers, deps } = setup({
        addChatProjectFile: jest.fn().mockResolvedValue({ _id: projectId }),
      });
      const { res } = response();
      await handlers.addProjectFile(
        request({ params: { projectId }, body: { file_id: 'file-1' } }),
        res,
      );
      expect(deps.addChatProjectFile).toHaveBeenCalledWith(
        'owner',
        projectId,
        'file-1',
        undefined,
        'owner',
        'search',
      );
    });

    it('rejects an unknown mode before persistence', async () => {
      const { handlers, deps } = setup();
      const { res, result } = response();
      await handlers.addProjectFile(
        request({ params: { projectId }, body: { file_id: 'file-1', mode: 'always' } }),
        res,
      );
      expect(result.statusCode).toBe(400);
      expect(deps.addChatProjectFile).not.toHaveBeenCalled();
    });

    it('maps a file that cannot use the mode to 400 CHAT_PROJECT_FILE_MODE', async () => {
      const message = 'Project file does not support this mode';
      const { handlers } = setup({
        setChatProjectFileModes: jest
          .fn()
          .mockRejectedValue(new ChatProjectError('CHAT_PROJECT_FILE_MODE', message)),
      });
      const { res, result } = response();
      await handlers.updateProjectFileModes(
        request({ params: { projectId }, body: { file_ids: ['f'], mode: 'context' } }),
        res,
      );
      expect(result.statusCode).toBe(400);
      expect(result.body).toEqual({ error: message, code: 'CHAT_PROJECT_FILE_MODE' });
    });

    it('changes several files at once', async () => {
      const project = { _id: projectId, file_ids: ['a', 'b'], context_file_ids: ['a', 'b'] };
      const { handlers, deps } = setup({
        setChatProjectFileModes: jest.fn().mockResolvedValue(project),
      });
      const { res, result } = response();
      await handlers.updateProjectFileModes(
        request({ params: { projectId }, body: { file_ids: ['a', 'b'], mode: 'context' } }),
        res,
      );
      expect(result.statusCode).toBe(200);
      expect(result.body).toEqual({ ...project, permissions: 15 });
      expect(deps.setChatProjectFileModes).toHaveBeenCalledWith(
        'owner',
        projectId,
        ['a', 'b'],
        'context',
      );
    });

    describe('"read"', () => {
      const project = {
        _id: projectId,
        user: 'owner',
        file_ids: ['a', 'b'],
        read_file_ids: ['a', 'b'],
        file_summaries: [],
      };
      const config = { projects: { files: { summary: { provider: 'Small', model: 'small' } } } };
      const refs = (...ids: string[]) => ids.map((file_id) => ({ file_id, user: 'owner' }));

      it('starts the summaries of what was added or switched, even while RAG is off', async () => {
        const { handlers, deps } = setup({
          isRagEnabled: () => false,
          addChatProjectFile: jest.fn().mockResolvedValue(project),
          setChatProjectFileModes: jest.fn().mockResolvedValue(project),
        });
        const added = response();
        const switched = response();

        await handlers.addProjectFile(
          request({ params: { projectId }, body: { file_id: 'a', mode: 'read' } }),
          added.res,
        );
        await handlers.updateProjectFileModes(
          request({ params: { projectId }, body: { file_ids: ['a', 'b'], mode: 'read' } }),
          switched.res,
        );

        expect([added.result.statusCode, switched.result.statusCode]).toEqual([200, 200]);
        expect(switched.result.body).not.toHaveProperty('file_summaries');
        const start = deps.summarizer.start as jest.Mock;
        expect(start.mock.calls.map(([, { files, redo }]) => [files, redo])).toEqual([
          [refs('a'), undefined],
          [refs('a', 'b'), undefined],
        ]);
      });

      it('starts none in the other modes', async () => {
        const { handlers, deps } = setup({
          addChatProjectFile: jest.fn().mockResolvedValue(project),
          setChatProjectFileModes: jest.fn().mockResolvedValue(project),
        });
        await handlers.addProjectFile(
          request({ params: { projectId }, body: { file_id: 'a', mode: 'context' } }),
          response().res,
        );
        await handlers.updateProjectFileModes(
          request({ params: { projectId }, body: { file_ids: ['a'], mode: 'search' } }),
          response().res,
        );
        expect(deps.summarizer.start).not.toHaveBeenCalled();
      });

      it('keeps the file when the summary cannot be started', async () => {
        const { handlers } = setup({
          addChatProjectFile: jest.fn().mockResolvedValue(project),
          summarizer: { start: jest.fn().mockRejectedValue(new Error('down')) },
        });
        const { res, result } = response();
        await handlers.addProjectFile(
          request({ params: { projectId }, body: { file_id: 'a', mode: 'read' } }),
          res,
        );
        expect(result.statusCode).toBe(200);
      });

      it('makes a summary again on request', async () => {
        const { handlers, deps } = setup({ getChatProjectGrant: owned(project) });
        const { res, result } = response();
        await handlers.createProjectFileSummary(
          request({ params: { projectId, fileId: 'a' }, config }),
          res,
        );
        expect(result).toEqual({
          statusCode: 202,
          body: { file_id: 'a', summaryStatus: 'pending' },
        });
        expect(deps.summarizer.start).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ files: refs('a'), redo: true }),
        );
      });

      it.each([
        ['no model is defined', {}, 'a', 409, 'CHAT_PROJECT_SUMMARY_OFF'],
        ['the file is in another mode', { config }, 'c', 400, 'CHAT_PROJECT_FILE_MODE'],
        ['the file is not on the project', { config }, 'x', 404, undefined],
      ])('does not make one when %s', async (_label, extra, fileId, status, code) => {
        const { handlers, deps } = setup({
          getChatProjectGrant: owned({ ...project, file_ids: ['a', 'b', 'c'] }),
        });
        const { res, result } = response();
        await handlers.createProjectFileSummary(
          request({ params: { projectId, fileId }, ...extra }),
          res,
        );
        expect(result.statusCode).toBe(status);
        expect((result.body as { code?: string }).code).toBe(code);
        expect(deps.summarizer.start).not.toHaveBeenCalled();
      });

      it.each([
        ['too long', 'x'.repeat(301), undefined],
        ['longer than the configured length', 'x'.repeat(51), 50],
        ['not a string', 1, undefined],
      ])('refuses a written summary that is %s', async (_label, summary, maxLength) => {
        const { handlers, deps } = setup({ getChatProjectGrant: owned(project) });
        const { res, result } = response();
        const files = { summary: { ...config.projects.files.summary, maxLength } };
        await handlers.updateProjectFileSummary(
          request({
            params: { projectId, fileId: 'a' },
            body: { summary },
            ...(typeof maxLength === 'number' && { config: { projects: { files } } }),
          }),
          res,
        );
        expect(result.statusCode).toBe(400);
        expect(deps.setChatProjectFileSummary).not.toHaveBeenCalled();
      });
    });

    describe('the default', () => {
      const project = {
        _id: projectId,
        user: 'owner',
        file_ids: ['a', 'b', 'own'],
        context_file_ids: ['b'],
        read_file_ids: ['a', 'own'],
        default_file_ids: ['a', 'b'],
        default_file_mode: 'read',
        file_summaries: [],
      };
      const change = async (mode: unknown, overrides: Parameters<typeof setup>[0] = {}) => {
        const { handlers, deps } = setup({
          setChatProjectDefaultFileMode: jest.fn().mockResolvedValue(project),
          ...overrides,
        });
        const { res, result } = response();
        await handlers.updateProjectDefaultFileMode(
          request({ params: { projectId }, body: { mode } }),
          res,
        );
        return { deps, result };
      };

      it('changes, and summarizes the files that are now read when needed', async () => {
        const { deps, result } = await change('read');
        expect(result.statusCode).toBe(200);
        expect(result.body).toMatchObject({ default_file_mode: 'read' });
        expect(result.body).not.toHaveProperty('file_summaries');
        expect(deps.setChatProjectDefaultFileMode).toHaveBeenCalledWith('owner', projectId, 'read');
        const start = deps.summarizer.start as jest.Mock;
        expect(start.mock.calls.map(([, { files }]) => files)).toEqual([
          [{ file_id: 'a', user: 'owner' }],
        ]);
      });

      it.each([
        ['an unknown mode', 'always', {}, 400],
        ['"default" itself', 'default', {}, 400],
        ['"search" while RAG is off', 'search', { isRagEnabled: () => false }, 409],
      ])('refuses %s', async (_label, mode, overrides, status) => {
        const { deps, result } = await change(mode, overrides);
        expect(result.statusCode).toBe(status);
        expect(deps.setChatProjectDefaultFileMode).not.toHaveBeenCalled();
      });

      it.each([
        ['a lost race', new Error('Project revision conflict'), 409],
        ['a failed write', new Error('db down at 10.0.0.1'), 500],
      ])('answers %s without its details', async (_label, error, status) => {
        const { result } = await change('read', {
          setChatProjectDefaultFileMode: jest.fn().mockRejectedValue(error),
        });
        expect(result.statusCode).toBe(status);
        expect(JSON.stringify(result.body)).not.toContain(error.message);
      });

      it('can be followed by an added and by an existing file, even while RAG is off', async () => {
        const { handlers, deps } = setup({
          isRagEnabled: () => false,
          addChatProjectFile: jest.fn().mockResolvedValue(project),
          setChatProjectFileModes: jest.fn().mockResolvedValue(project),
        });
        const added = response();
        const switched = response();
        await handlers.addProjectFile(
          request({ params: { projectId }, body: { file_id: 'b', mode: 'default' } }),
          added.res,
        );
        await handlers.updateProjectFileModes(
          request({ params: { projectId }, body: { file_ids: ['a', 'b'], mode: 'default' } }),
          switched.res,
        );
        expect([added.result.statusCode, switched.result.statusCode]).toEqual([200, 200]);
        const start = deps.summarizer.start as jest.Mock;
        expect(start.mock.calls.map(([, { files }]) => files)).toEqual([
          [{ file_id: 'a', user: 'owner' }],
        ]);
      });
    });

    it.each([
      ['no file ids', { file_ids: [], mode: 'context' }],
      ['a non-string id', { file_ids: [1], mode: 'context' }],
      ['an unknown mode', { file_ids: ['a'], mode: 'both' }],
    ])('rejects a mode change with %s', async (_label, body) => {
      const { handlers, deps } = setup();
      const { res, result } = response();
      await handlers.updateProjectFileModes(request({ params: { projectId }, body }), res);
      expect(result.statusCode).toBe(400);
      expect(deps.setChatProjectFileModes).not.toHaveBeenCalled();
    });

    it('refuses switching to "search" while RAG is disabled', async () => {
      const { handlers, deps } = setup({ isRagEnabled: () => false });
      const { res, result } = response();
      await handlers.updateProjectFileModes(
        request({ params: { projectId }, body: { file_ids: ['a'], mode: 'search' } }),
        res,
      );
      expect(result.statusCode).toBe(409);
      expect(deps.setChatProjectFileModes).not.toHaveBeenCalled();
    });

    it('answers 404 when the project is gone by the time it is written', async () => {
      const { handlers } = setup({ setChatProjectFileModes: jest.fn().mockResolvedValue(null) });
      const { res, result } = response();
      await handlers.updateProjectFileModes(
        request({ params: { projectId }, body: { file_ids: ['a'], mode: 'context' } }),
        res,
      );
      expect(result.statusCode).toBe(404);
    });
  });

  it('surfaces atomic resource errors without pretending the attach succeeded', async () => {
    const { handlers } = setup({
      addChatProjectFile: jest.fn().mockRejectedValue(new Error('Project file limit reached')),
    });
    const { res, result } = response();
    await handlers.addProjectFile(
      request({ params: { projectId }, body: { file_id: 'file-1' } }),
      res,
    );
    expect(result.statusCode).toBe(409);
    expect(result.body).toEqual({ error: 'Project file limit reached' });
  });

  it('keeps missing resource references as unavailable placeholders', async () => {
    const { handlers } = setup({
      getChatProjectGrant: owned({ tenantId: 'tenant-a', file_ids: ['gone'] }),
    });
    const { res, result } = response();
    await handlers.listProjectFiles(request({ params: { projectId } }), res);
    expect(result.statusCode).toBe(200);
    expect(result.body).toEqual([
      { file_id: 'gone', availability: 'unavailable', mode: 'search', modes: [] },
    ]);
  });

  it.each(['listProjectFiles', 'listAvailableProjectFiles'] as const)(
    '%s treats an empty caller tenant as no tenant for a tenantless project',
    async (handler) => {
      const { handlers } = setup({
        getChatProjectGrant: owned({}),
      });
      const { res, result } = response();
      await handlers[handler](
        request({ user: { id: 'owner', tenantId: '' }, params: { projectId } }),
        res,
      );
      expect(result.statusCode).toBe(200);
    },
  );

  it('denies attached-file metadata without a grant', async () => {
    const { handlers, deps } = setup({
      getChatProjectGrant: jest.fn().mockResolvedValue(null),
    });
    const { res, result } = response();
    await handlers.listProjectFiles(request({ params: { projectId } }), res);
    expect(result.statusCode).toBe(404);
    expect(deps.getProjectFiles).not.toHaveBeenCalled();
  });

  it('excludes extracted text from available-file metadata', async () => {
    const file = {
      file_id: 'candidate',
      filename: 'candidate.txt',
      filepath: '/uploads/candidate.txt',
      object: 'file',
      type: 'text/plain',
      bytes: 10,
      usage: 0,
      embedded: true,
      context: 'message_attachment',
      user: 'owner',
      tenantId: 'tenant-a',
      text: 'must not be returned',
    };
    const { handlers } = setup({
      getChatProjectGrant: owned({ tenantId: 'tenant-a', file_ids: ['attached'] }),
      getAvailableProjectFiles: jest.fn().mockResolvedValue({
        files: [file],
        nextCursor: 'next',
      }),
    });
    const { res, result } = response();

    await handlers.listAvailableProjectFiles(
      request({
        params: { projectId },
        query: { limit: '2', cursor: projectId, search: 'candidate' },
      }),
      res,
    );

    expect(result.statusCode).toBe(200);
    expect(result.body).toMatchObject({ files: [{ file_id: 'candidate' }] });
    expect(result.body).not.toHaveProperty('files.0.text');
  });

  it('returns available-file timestamps the picker card dates itself by', async () => {
    const createdAt = new Date('2026-03-01T12:00:00.000Z');
    const updatedAt = new Date('2026-03-14T12:00:00.000Z');
    const base = {
      filepath: '/uploads/candidate.txt',
      object: 'file' as const,
      type: 'text/plain',
      bytes: 10,
      usage: 0,
      embedded: true,
      context: 'message_attachment',
      user: 'owner',
      tenantId: 'tenant-a',
    };
    const { handlers } = setup({
      getChatProjectGrant: owned({ tenantId: 'tenant-a', file_ids: [] }),
      getAvailableProjectFiles: jest.fn().mockResolvedValue({
        files: [
          { ...base, _id: 'a', file_id: 'dated', filename: 'dated.txt', createdAt, updatedAt },
          { ...base, _id: 'b', file_id: 'legacy', filename: 'legacy.txt' },
        ],
        nextCursor: null,
      }),
    });
    const { res, result } = response();

    await handlers.listAvailableProjectFiles(request({ params: { projectId } }), res);

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(JSON.stringify(result.body));
    expect(body.files[0]).toMatchObject({
      file_id: 'dated',
      createdAt: createdAt.toISOString(),
      updatedAt: updatedAt.toISOString(),
    });
    expect(body.files[1]).not.toHaveProperty('createdAt');
    expect(body.files[1]).not.toHaveProperty('updatedAt');
  });

  it.each([{ limit: '0' }, { limit: '51' }, { limit: '1.5' }, { limit: 'nope' }])(
    'rejects invalid available-file limit %# before project access',
    async (query) => {
      const { handlers, deps } = setup();
      const { res, result } = response();
      await handlers.listAvailableProjectFiles(request({ params: { projectId }, query }), res);
      expect(result.statusCode).toBe(400);
      expect(deps.getChatProjectGrant).not.toHaveBeenCalled();
    },
  );

  it('rejects malformed available-file cursors before project access', async () => {
    const { handlers, deps } = setup();
    const { res, result } = response();
    await handlers.listAvailableProjectFiles(
      request({ params: { projectId }, query: { cursor: 'malformed' } }),
      res,
    );
    expect(result.statusCode).toBe(400);
    expect(deps.getChatProjectGrant).not.toHaveBeenCalled();
  });
  it('denies available-file metadata without a grant', async () => {
    const { handlers, deps } = setup({
      getChatProjectGrant: jest.fn().mockResolvedValue(null),
    });
    const { res, result } = response();
    await handlers.listAvailableProjectFiles(request({ params: { projectId } }), res);
    expect(result.statusCode).toBe(404);
    expect(deps.getAvailableProjectFiles).not.toHaveBeenCalled();
  });

  describe("for somebody else's project", () => {
    const shared = (permissions: number) => ({
      getChatProjectGrant: jest.fn().mockResolvedValue({
        project: {
          _id: projectId,
          user: 'other',
          instructions: 'shared',
          instructionsBy: 'editor',
          contributed: [{ file_id: 'file-1', user: 'editor' }],
          updatedAt: '2026-12-01T00:00:00.000Z',
          conversationCount: 3,
          lastConversationId: 'others-chat',
        },
        owner: false,
        permissions,
      }),
      getUserNames: jest.fn().mockResolvedValue(
        new Map([
          ['other', 'Olga'],
          ['editor', 'Edgar'],
        ]),
      ),
      updateChatProject: jest.fn().mockResolvedValue({
        _id: projectId,
        user: 'other',
        instructions: 'changed',
        conversationCount: 3,
        lastConversationId: 'others-chat',
      }),
    });
    const edit = { params: { projectId }, body: { instructions: 'changed' } };

    it('shows a viewer the project without the owner chat statistics and refuses edits', async () => {
      const { handlers, deps } = setup(shared(PermissionBits.VIEW));
      const opened = response();
      await handlers.getProject(request({ params: { projectId } }), opened.res);
      expect(opened.result.statusCode).toBe(200);
      expect(opened.result.body).toEqual({
        _id: projectId,
        user: 'other',
        owner: 'Olga',
        permissions: PermissionBits.VIEW,
        instructions: 'shared',
        instructionsEditor: 'Edgar',
      });

      const edited = response();
      await handlers.updateProject(request(edit), edited.res);
      expect(edited.result.statusCode).toBe(403);
      expect(deps.updateChatProject).not.toHaveBeenCalled();
    });

    it.each([{}, { instructions: 'changed' }])(
      'updates a project without returning its content for an edit-only grant (%o)',
      async (body) => {
        const { handlers, deps } = setup(shared(PermissionBits.EDIT));
        const { res, result } = response();
        await handlers.updateProject(request({ params: { projectId }, body }), res);

        expect(deps.updateChatProject).toHaveBeenCalledWith(
          'other',
          projectId,
          { ...body, editor: 'owner' },
          undefined,
        );
        expect(result).toEqual({ statusCode: 204, body: undefined });
      },
    );

    it('saves an edit of an editor on the project of its owner', async () => {
      const { handlers, deps } = setup(shared(PermissionBits.VIEW | PermissionBits.EDIT));
      const { res, result } = response();
      await handlers.updateProject(request(edit), res);
      expect(result.statusCode).toBe(200);
      expect(result.body).toEqual({
        _id: projectId,
        user: 'other',
        owner: 'Olga',
        permissions: PermissionBits.VIEW | PermissionBits.EDIT,
        instructions: 'changed',
      });
      expect(deps.updateChatProject).toHaveBeenCalledWith(
        'other',
        projectId,
        { instructions: 'changed', editor: 'owner' },
        undefined,
      );
    });

    it.each(['getProject', 'updateProject'] as const)(
      '%s answers 404 without a grant and 500 when the lookup fails',
      async (handler) => {
        const refused = response();
        const { handlers, deps } = setup(shared(0));
        await handlers[handler](request(edit), refused.res);
        expect(refused.result.statusCode).toBe(404);
        expect(deps.updateChatProject).not.toHaveBeenCalled();

        const failed = response();
        const down = setup({ getChatProjectGrant: jest.fn().mockRejectedValue(new Error('down')) });
        await down.handlers[handler](request(edit), failed.res);
        expect(failed.result.statusCode).toBe(500);
        expect(down.deps.releaseLostChats).not.toHaveBeenCalled();
      },
    );

    it('answers without the names while they cannot be read', async () => {
      const { handlers } = setup({
        ...shared(PermissionBits.VIEW),
        getUserNames: jest.fn().mockRejectedValue(new Error('down')),
      });
      const { res, result } = response();
      await handlers.getProject(request({ params: { projectId } }), res);
      expect(result.statusCode).toBe(200);
      expect(result.body).toHaveProperty('owner', '');
    });

    it('tells only the owner how many it is shared with, and answers without it too', async () => {
      const countChatProjectShares = jest.fn().mockResolvedValueOnce(3);
      countChatProjectShares.mockRejectedValueOnce(new Error('down'));
      const { handlers } = setup({ countChatProjectShares });
      for (const expected of [{ sharedWith: 3 }, {}]) {
        const { res, result } = response();
        await handlers.getProject(request({ params: { projectId } }), res);
        expect(result.statusCode).toBe(200);
        expect(result.body).toEqual({
          _id: projectId,
          user: 'owner',
          file_ids: [],
          permissions: 15,
          ...expected,
        });
      }
      const member = setup({
        ...shared(PermissionBits.VIEW),
        countChatProjectShares: jest.fn().mockResolvedValue(3),
      });
      const { res, result } = response();
      await member.handlers.getProject(request({ params: { projectId } }), res);
      expect(result.body).not.toHaveProperty('sharedWith');
    });

    it('never takes chats out for something the person may merely not do', async () => {
      const { handlers, deps } = setup(shared(PermissionBits.VIEW));
      const { res, result } = response();
      await handlers.updateProject(request(edit), res);
      expect(result.statusCode).toBe(403);
      expect(deps.releaseLostChats).not.toHaveBeenCalled();
    });

    it('takes the chats of somebody who lost the project out of it', async () => {
      const releaseLostChats = jest.fn().mockResolvedValueOnce(2);
      releaseLostChats.mockRejectedValueOnce(new Error('down'));
      const { handlers } = setup({ ...shared(0), releaseLostChats });
      for (const _outcome of ['released', 'failed']) {
        const { res, result } = response();
        await handlers.getProject(request({ params: { projectId } }), res);
        expect(result.statusCode).toBe(404);
      }
      expect(releaseLostChats.mock.calls).toEqual([
        ['owner', { projectId }],
        ['owner', { projectId }],
      ]);
    });
  });

  describe('the list', () => {
    const page = { projects: [{ _id: 'own' }], nextCursor: 'more' };
    const lists = () => ({
      listChatProjects: jest.fn().mockResolvedValue(page),
      listSharedChatProjects: jest
        .fn()
        .mockResolvedValue({ projects: [{ _id: projectId, user: 'other' }], hasMore: false }),
      getUserNames: jest.fn().mockResolvedValue(new Map([['other', 'Olga']])),
    });

    it('brings the shared projects with their owners on the first page', async () => {
      const { handlers, deps } = setup(lists());
      const { res, result } = response();
      await handlers.listProjects(
        request({ query: { search: 'plan' }, config: { projects: { maxSharedProjects: 7 } } }),
        res,
      );
      expect(result.body).toEqual({
        ...page,
        shared: [{ _id: projectId, user: 'other', owner: 'Olga' }],
      });
      expect(deps.listSharedChatProjects).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'owner', tenantId: 'tenant-a' }),
        { search: 'plan', limit: 7 },
      );
    });

    it('then lets go of chats in projects the person lost', async () => {
      const releaseLostChats = jest.fn().mockRejectedValueOnce(new Error('down'));
      const { handlers } = setup({ ...lists(), releaseLostChats });
      const { res, result } = response();
      releaseLostChats.mockImplementationOnce(async () => {
        expect(result.body).toBeDefined();
        return 1;
      });
      await handlers.listProjects(request(), res);
      expect(result.statusCode).toBe(200);
      await handlers.listProjects(request({ query: { cursor: 'more' } }), res);
      await handlers.listProjects(request({ query: { search: 'plan' } }), res);
      expect(releaseLostChats.mock.calls).toEqual([['owner', { open: ['own', projectId] }]]);
      await handlers.listProjects(request(), res);
      expect(releaseLostChats).toHaveBeenCalledTimes(2);
    });

    it('says when there are more of them than it lists', async () => {
      const shared = [{ _id: projectId, user: 'other' }];
      const { handlers } = setup({
        ...lists(),
        listSharedChatProjects: jest.fn().mockResolvedValue({ projects: shared, hasMore: true }),
      });
      const { res, result } = response();
      await handlers.listProjects(request(), res);
      expect(result.body).toMatchObject({ moreShared: true, shared: [{ owner: 'Olga' }] });
    });

    it('lists them without a name while the names cannot be read', async () => {
      const { handlers } = setup({
        ...lists(),
        getUserNames: jest.fn().mockRejectedValue(new Error('down')),
      });
      const { res, result } = response();
      await handlers.listProjects(request(), res);
      expect(result).toEqual({
        statusCode: 200,
        body: { ...page, shared: [{ _id: projectId, user: 'other', owner: '' }] },
      });
    });

    it('brings them once', async () => {
      const { handlers, deps } = setup(lists());
      const { res, result } = response();
      await handlers.listProjects(request({ query: { cursor: 'more' } }), res);
      expect(result.body).toEqual(page);
      expect(deps.listSharedChatProjects).not.toHaveBeenCalled();
    });

    it('fails as a whole rather than hiding the shared ones', async () => {
      const { handlers } = setup({
        ...lists(),
        listSharedChatProjects: jest.fn().mockRejectedValue(new Error('down')),
      });
      const { res, result } = response();
      await handlers.listProjects(request(), res);
      expect(result.statusCode).toBe(500);
    });
  });
});
