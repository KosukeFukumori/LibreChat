import {
  PermissionBits,
  ResourceType,
  MAX_CHAT_PROJECT_DESCRIPTION_LENGTH,
  MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH,
  MAX_PROJECT_FILE_SUMMARY_LENGTH,
  getProjectFileMode,
} from 'librechat-data-provider';
import {
  DEFAULT_AVAILABLE_PROJECT_FILES_LIMIT,
  InvalidAvailableProjectFilesCursorError,
  ChatProjectError,
  MAX_AVAILABLE_PROJECT_FILES_LIMIT,
  parseAvailableProjectFilesCursor,
  logger,
  projectFileRefs,
  isValidObjectIdString,
} from '@librechat/data-schemas';
import type {
  AppConfig,
  AvailableProjectFileRecord,
  AvailableProjectFilesOptions,
  AvailableProjectFilesResult,
  ChatProjectAccessMethods,
  ChatProjectMethods,
  ChatProjectViewer,
  IChatProject,
  ChatProjectSortBy,
  ChatProjectErrorCode,
  ChatProjectSortDirection,
  CreateChatProjectInput,
  UpdateChatProjectInput,
} from '@librechat/data-schemas';
import type {
  TChatProjectAvailableFile,
  TChatProjectFileMode,
  TChatProjectFileChoice,
  TProjectFileSummaryResponse,
} from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { AdminAuditEvent, RecordAuditEntry } from '~/admin/audit';
import type { AccessibleProject, ProjectAccessDeps } from './access';
import type { ProjectSummarizer } from './read/summary';
import type { GetProjectFiles } from './resources';
import type { ServerRequest } from '~/types/http';
import type { ServeFile } from '~/files/serve';
import {
  toRuntimeFile,
  toSummaryView,
  findChatProjectFile,
  listChatProjectFileViews,
  getProjectFileModeOptions,
} from './resources';
import { createAdminAuditEmitter, isAuditFailClosed } from '~/admin/audit';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { checkProjectAccess, withoutOwnerActivity } from './access';
import { isContentFilterError } from '~/middleware/contentFilter';
import { reportLocatorTraversalFailure } from '~/app/metrics';
import { getSafeErrorMetadata } from '~/utils/errors';
import { normalizeLimit, queryString } from '~/utils';
import { getSummaryConfig } from './read/summary';

const CHAT_PROJECT_CONFLICT = 'Project revision conflict';
const PROJECT_NOT_FOUND = 'Project not found';
const PROJECT_FORBIDDEN = 'Insufficient permissions for this project';
const CONVERSATION_NOT_FOUND = 'Conversation not found';
const PROJECT_FILE_UNAVAILABLE = 'Project file unavailable';
const PROJECT_FILE_LIMIT_REACHED = 'Project file limit reached';
/** The status each `projects` refusal answers with; the client maps the code to its copy. */
const PROJECT_REFUSAL_STATUS: Record<ChatProjectErrorCode, number> = {
  CHAT_PROJECT_LIMIT: 409,
  CHAT_PROJECT_FILES_OFF: 403,
  CHAT_PROJECT_FILE_TOO_LARGE: 400,
  CHAT_PROJECT_FILE_TYPE: 400,
  CHAT_PROJECT_FILE_MODE: 400,
  CHAT_PROJECT_STORAGE_LIMIT: 409,
};

const PROJECT_FILE_MODES = new Set<TChatProjectFileMode>(['context', 'read', 'search']);
const PROJECT_FILE_MODE_ERROR = 'mode must be "context", "read" or "search"';
const PROJECT_FILE_CHOICE_ERROR = 'mode must be "default", "context", "read" or "search"';
/** 1 回のモード変更で受け付けるファイル数の上限。プロジェクトのファイル数の上限より十分大きい。 */
const MAX_MODE_FILE_IDS = 1_000;

const isProjectFileMode = (value: unknown): value is TChatProjectFileMode =>
  typeof value === 'string' && PROJECT_FILE_MODES.has(value as TChatProjectFileMode);

const isProjectFileChoice = (value: unknown): value is TChatProjectFileChoice =>
  value === 'default' || isProjectFileMode(value);

const PROJECT_SORT_FIELDS = new Set<ChatProjectSortBy>(['name', 'createdAt', 'lastConversationAt']);

/** A picker candidate: the runtime file plus the timestamps the shared file card dates itself by,
 *  with the modes the file can be added in. */
function toAvailableFile(file: AvailableProjectFileRecord): TChatProjectAvailableFile {
  const { modes, contextTokens } = getProjectFileModeOptions(file);
  return {
    ...toRuntimeFile(file),
    ...(file.createdAt !== undefined ? { createdAt: file.createdAt } : {}),
    ...(file.updatedAt !== undefined ? { updatedAt: file.updatedAt } : {}),
    projectModes: modes,
    ...(contextTokens !== undefined ? { contextTokens } : {}),
  };
}

interface ProjectUser {
  id: string;
  role?: string | null;
  tenantId?: string;
  idOnTheSource?: string | null;
  _id?: {
    toString(): string;
  };
}
interface ProjectRequest extends Request {
  user?: ProjectUser;
  config?: AppConfig;
}

/** A request whose caller goes on record. */
type AuditedProjectRequest = ProjectRequest & ServerRequest;

type ProjectHandlerDependencies = Pick<
  ChatProjectMethods,
  | 'listChatProjects'
  | 'createChatProject'
  | 'updateChatProject'
  | 'deleteChatProject'
  | 'assignConversationToProject'
  | 'addChatProjectFile'
  | 'removeChatProjectFile'
  | 'releaseLostChats'
  | 'setChatProjectFileModes'
  | 'setChatProjectDefaultFileMode'
  | 'setChatProjectFileSummary'
> &
  Pick<ChatProjectAccessMethods, 'listSharedChatProjects' | 'countChatProjectShares'> &
  ProjectAccessDeps & {
    recordAuditEntry?: RecordAuditEntry;
    /** Display names by user id; somebody who is gone is left out. */
    getUserNames: (ids: string[]) => Promise<Map<string, string>>;
    isRagEnabled?: () => boolean;
    getProjectFiles: GetProjectFiles;
    summarizer: ProjectSummarizer;
    serveFile: ServeFile;
    getAvailableProjectFiles: (
      options: AvailableProjectFilesOptions,
    ) => Promise<AvailableProjectFilesResult>;
  };

const getUserId = (req: { user?: Partial<ProjectUser> }): string =>
  req.user?.id ?? req.user?._id?.toString() ?? '';

const getViewer = (req: { user?: Partial<ProjectUser> }): ChatProjectViewer => ({
  id: getUserId(req),
  role: req.user?.role,
  tenantId: req.user?.tenantId,
  idOnTheSource: req.user?.idOnTheSource,
});

const refuse = (res: Response, code: 'not_found' | 'forbidden'): Response =>
  code === 'forbidden'
    ? res.status(403).json({ error: PROJECT_FORBIDDEN })
    : res.status(404).json({ error: PROJECT_NOT_FOUND });

/** A project as its caller's screens need it. */
type ProjectAnswer = Omit<
  AccessibleProject,
  'contributed' | 'instructionsBy' | 'file_summaries'
> & {
  permissions: number;
  /** The owner's name, for everybody else. */
  owner?: string;
  /** Who last changed the instructions, unless the owner asks and did it themselves. */
  instructionsEditor?: string;
  /** How many it is shared with, for its owner. */
  sharedWith?: number;
};

const normalizeString = (value: string | null | undefined): string =>
  typeof value === 'string' ? value.trim() : '';

const parseAvailableProjectFilesLimit = (value: Request['query'][string]): number | null => {
  const raw = queryString(value);
  if (raw === undefined) {
    return DEFAULT_AVAILABLE_PROJECT_FILES_LIMIT;
  }
  if (!/^[1-9]\d*$/.test(raw)) {
    return null;
  }
  const limit = Number(raw);
  return Number.isSafeInteger(limit) && limit <= MAX_AVAILABLE_PROJECT_FILES_LIMIT ? limit : null;
};

const normalizeSortBy = (value: Request['query'][string]): ChatProjectSortBy | undefined => {
  const sortBy = queryString(value);
  return PROJECT_SORT_FIELDS.has(sortBy as ChatProjectSortBy)
    ? (sortBy as ChatProjectSortBy)
    : undefined;
};

const normalizeSortDirection = (
  value: Request['query'][string],
): ChatProjectSortDirection | undefined => {
  const sortDirection = queryString(value);
  return sortDirection === 'asc' || sortDirection === 'desc' ? sortDirection : undefined;
};
const instructionValidationError = (
  value: unknown,
  maxInstructionsLength: number = MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH,
): string | null => {
  if (typeof value !== 'string') {
    return 'instructions must be a string';
  }
  if (maxInstructionsLength === 0 && value.trim() !== '') {
    return 'project instructions are turned off';
  }
  if (value.length > maxInstructionsLength) {
    return `instructions must be at most ${maxInstructionsLength} characters`;
  }
  return null;
};
const descriptionValidationError = (
  description: string,
  maxDescriptionLength: number,
): string | null => {
  const length = description.trim().length;
  if (maxDescriptionLength === 0 && length > 0) {
    return 'project descriptions are turned off';
  }
  if (length > maxDescriptionLength) {
    return `description must be at most ${maxDescriptionLength} characters`;
  }
  return null;
};
const createProjectInput = (
  req: ProjectRequest,
  maxInstructionsLength?: number,
  maxDescriptionLength: number = MAX_CHAT_PROJECT_DESCRIPTION_LENGTH,
): { input: CreateChatProjectInput; error?: never } | { input?: never; error: string } => {
  const name = normalizeString(req.body?.name);
  if (!name) {
    return { error: 'name is required' };
  }
  if (req.body?.instructions !== undefined) {
    const error = instructionValidationError(req.body.instructions, maxInstructionsLength);
    if (error) {
      return { error };
    }
  }
  const description = typeof req.body?.description === 'string' ? req.body.description : '';
  /* Refuse an over-long description rather than storing a silently shortened one, the way
   * instructions already answer. */
  const descriptionError = descriptionValidationError(description, maxDescriptionLength);
  if (descriptionError) {
    return { error: descriptionError };
  }

  return {
    input: {
      name,
      description,
      ...(req.body?.instructions !== undefined && { instructions: req.body.instructions }),
    },
  };
};

/** Ids only: a project's name can say as much as its content. */
const deletionOf = (
  project: AccessibleProject,
  outcome: 'pending' | 'success' | 'failure',
): AdminAuditEvent => ({
  action: 'project.deleted',
  outcome,
  severity: 'warning',
  target: { type: ResourceType.PROJECT, id: String(project._id) },
  metadata: { owner: project.user },
});

export function createProjectHandlers(deps: ProjectHandlerDependencies): {
  listProjects: (req: ProjectRequest, res: Response) => Promise<Response>;
  createProject: (req: ProjectRequest, res: Response) => Promise<Response>;
  assignConversationToProject: (req: ProjectRequest, res: Response) => Promise<Response>;
  getProject: (req: ProjectRequest, res: Response) => Promise<Response>;
  updateProject: (req: ProjectRequest, res: Response) => Promise<Response>;
  deleteProject: (req: AuditedProjectRequest, res: Response) => Promise<Response>;
  listProjectFiles: (req: ProjectRequest, res: Response) => Promise<Response>;
  openProjectFile: (req: ProjectRequest, res: Response) => Promise<Response | void>;
  listAvailableProjectFiles: (req: ProjectRequest, res: Response) => Promise<Response>;
  addProjectFile: (req: ProjectRequest, res: Response) => Promise<Response>;
  updateProjectFileModes: (req: ProjectRequest, res: Response) => Promise<Response>;
  updateProjectDefaultFileMode: (req: ProjectRequest, res: Response) => Promise<Response>;
  updateProjectFileSummary: (req: ProjectRequest, res: Response) => Promise<Response>;
  createProjectFileSummary: (req: ProjectRequest, res: Response) => Promise<Response>;
  removeProjectFile: (req: ProjectRequest, res: Response) => Promise<Response>;
} {
  const { recordAuditEntry } = deps;
  const audit = createAdminAuditEmitter({ recordAuditEntry, logPrefix: '[projects]' });
  const announce = createAdminAuditEmitter({
    recordAuditEntry,
    failClosed: isAuditFailClosed(),
    logPrefix: '[projects]',
  });

  /** A name is an extra: an answer without it is better than none, above all after a write. */
  async function namesOf(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) {
      return new Map();
    }
    try {
      return await deps.getUserNames(ids);
    } catch (error) {
      logger.warn('[projects] Names not available', getSafeErrorMetadata(error));
      return new Map();
    }
  }

  async function toAnswer(
    project: AccessibleProject,
    { owner, permissions }: { owner: boolean; permissions: number },
  ): Promise<ProjectAnswer> {
    const {
      contributed: _contributed,
      file_summaries: _summaries,
      instructionsBy,
      ...rest
    } = project;
    const editor = owner && instructionsBy === project.user ? undefined : instructionsBy;
    const names = await namesOf([...(owner ? [] : [project.user]), ...(editor ? [editor] : [])]);
    const editorName = editor ? names.get(editor) : undefined;
    return {
      ...rest,
      permissions,
      /** Empty without a name, so that it still reads as the project of somebody else. */
      ...(!owner && { owner: names.get(project.user) ?? '' }),
      ...(editorName && { instructionsEditor: editorName }),
    };
  }

  const answerWrite = (project: IChatProject, access: { owner: boolean; permissions: number }) =>
    toAnswer(access.owner ? project : withoutOwnerActivity(project), access);

  /** An extra as well: without it the sharing dialog reads the members itself. */
  async function countShares(projectId: string, owner: string): Promise<{ sharedWith?: number }> {
    try {
      return { sharedWith: await deps.countChatProjectShares(projectId, owner) };
    } catch (error) {
      logger.warn('[projects] Shares not counted', getSafeErrorMetadata(error));
      return {};
    }
  }

  /** The projects others share with the caller come with the first page, all at once. */
  async function listShared(req: ProjectRequest) {
    const search = queryString(req.query.search);
    const { projects, hasMore } = await deps.listSharedChatProjects(getViewer(req), {
      search,
      limit: req.config?.projects?.maxSharedProjects,
    });
    const names = await namesOf(projects.map((project) => project.user));
    return {
      shared: projects.map((project) => ({ ...project, owner: names.get(project.user) ?? '' })),
      ...(hasMore && { moreShared: true }),
    };
  }

  /**
   * Access can end without a request that moves the chats out, and a chat in a project its author
   * cannot open is missing from their chat list. Runs after the answer, so nobody waits for it.
   */
  function releaseLost(req: ProjectRequest, projects: ReadonlyArray<{ _id?: unknown }>): void {
    const open = projects.map(({ _id }) => String(_id));
    void deps.releaseLostChats(getUserId(req), { open }).catch((error) => {
      logger.warn('[projects] Chats stay in lost projects', getSafeErrorMetadata(error));
    });
  }

  async function listProjects(req: ProjectRequest, res: Response): Promise<Response> {
    const cursor = queryString(req.query.cursor);
    const search = queryString(req.query.search);
    try {
      const [result, others] = await Promise.all([
        deps.listChatProjects(getUserId(req), {
          cursor,
          limit: normalizeLimit(req.query.limit),
          sortBy: normalizeSortBy(req.query.sortBy),
          sortDirection: normalizeSortDirection(req.query.sortDirection),
          search,
        }),
        cursor ? undefined : listShared(req),
      ]);
      res.status(200).json({ ...result, ...others });
      if (others && !search) {
        releaseLost(req, [...result.projects, ...others.shared]);
      }
      return res;
    } catch (error) {
      logger.error('[projects] Error listing projects', error);
      return res.status(500).json({ error: 'Error listing projects' });
    }
  }

  async function createProject(req: ProjectRequest, res: Response): Promise<Response> {
    const parsed = createProjectInput(
      req,
      req.config?.projects?.maxInstructionsLength,
      req.config?.projects?.maxDescriptionLength,
    );
    if ('error' in parsed) {
      return res.status(400).json({ error: parsed.error });
    }

    try {
      const project = await deps.createChatProject(
        getUserId(req),
        parsed.input,
        req.config?.projects,
      );
      return res.status(201).json(project);
    } catch (error) {
      if (error instanceof ChatProjectError && error.code === 'CHAT_PROJECT_LIMIT') {
        return res.status(409).json({ error: error.message, code: error.code });
      }
      logger.error('[projects] Error creating project', error);
      return res.status(500).json({ error: 'Error creating project' });
    }
  }

  async function assignConversationToProject(
    req: ProjectRequest,
    res: Response,
  ): Promise<Response> {
    const { conversationId } = req.params;
    const projectId = req.body?.projectId ?? null;

    if (projectId !== null && typeof projectId !== 'string') {
      return res.status(400).json({ error: 'projectId must be a string or null' });
    }

    try {
      const result = await deps.assignConversationToProject(
        getUserId(req),
        conversationId,
        projectId,
      );
      if (!result) {
        return res.status(404).json({ error: CONVERSATION_NOT_FOUND });
      }
      return res.status(200).json(result);
    } catch (error) {
      if (error instanceof Error && error.message === PROJECT_NOT_FOUND) {
        return res.status(404).json({ error: PROJECT_NOT_FOUND });
      }
      logger.error('[projects] Error assigning conversation to project', error);
      return res.status(500).json({ error: 'Error assigning conversation to project' });
    }
  }

  async function getProject(req: ProjectRequest, res: Response): Promise<Response> {
    const { projectId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return res.status(404).json({ error: PROJECT_NOT_FOUND });
    }

    try {
      /** Side by side, as the owner's page waits for both; nobody else is told the count. */
      const [access, shares] = await Promise.all([
        checkProjectAccess(getViewer(req), projectId, 'content', deps),
        countShares(projectId, getUserId(req)),
      ]);
      if (!access.ok) {
        /** Access can end without anybody removing them, such as with a group they left. `not_found`
         *  says less than that, so the release finds out for itself whether the project is lost. */
        if (access.error.code === 'not_found') {
          await deps.releaseLostChats(getUserId(req), { projectId }).catch((error) => {
            logger.warn('[projects] Chats stay in a lost project', getSafeErrorMetadata(error));
          });
        }
        return refuse(res, access.error.code);
      }
      const answer = await toAnswer(access.project, access);
      return res.status(200).json({ ...answer, ...(access.owner && shares) });
    } catch (error) {
      logger.error('[projects] Error getting project', error);
      return res.status(500).json({ error: 'Error getting project' });
    }
  }

  async function updateProject(req: ProjectRequest, res: Response): Promise<Response> {
    const { projectId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return res.status(404).json({ error: PROJECT_NOT_FOUND });
    }

    const input: UpdateChatProjectInput = {};
    if (req.body?.name !== undefined) {
      const name = normalizeString(req.body.name);
      if (!name) {
        return res.status(400).json({ error: 'name is required' });
      }
      input.name = name;
    }
    if (req.body?.description !== undefined) {
      const description = typeof req.body.description === 'string' ? req.body.description : '';
      const maxDescriptionLength =
        req.config?.projects?.maxDescriptionLength ?? MAX_CHAT_PROJECT_DESCRIPTION_LENGTH;
      const descriptionError = descriptionValidationError(description, maxDescriptionLength);
      if (descriptionError) {
        return res.status(400).json({ error: descriptionError });
      }
      input.description = description;
    }
    if (req.body?.instructions !== undefined) {
      const error = instructionValidationError(
        req.body.instructions,
        req.config?.projects?.maxInstructionsLength,
      );
      if (error) {
        return res.status(400).json({ error });
      }
      input.instructions = req.body.instructions;
    }
    if (req.body?.contextRevision !== undefined) {
      const revision = req.body.contextRevision;
      if (!Number.isInteger(revision) || revision < 0) {
        return res.status(400).json({ error: 'contextRevision must be a non-negative integer' });
      }
      input.contextRevision = revision;
    }

    try {
      const access = await checkProjectAccess(getViewer(req), projectId, 'edit', deps);
      if (!access.ok) {
        return refuse(res, access.error.code);
      }
      /** Writes name the owner the check just read, so a project handed over since is left alone. */
      const project = await deps.updateChatProject(
        access.project.user,
        projectId,
        { ...input, editor: getUserId(req) },
        req.config?.projects,
      );
      if (!project) {
        return res.status(404).json({ error: PROJECT_NOT_FOUND });
      }
      if ((access.permissions & PermissionBits.VIEW) === 0) {
        return res.status(204).end();
      }
      return res.status(200).json(await answerWrite(project, access));
    } catch (error) {
      if (error instanceof Error && error.message === CHAT_PROJECT_CONFLICT) {
        return res.status(409).json({
          message: 'Project was changed by another session',
          code: 'CHAT_PROJECT_CONFLICT',
        });
      }
      logger.error('[projects] Error updating project', error);
      return res.status(500).json({ error: 'Error updating project' });
    }
  }
  async function listProjectFiles(req: ProjectRequest, res: Response): Promise<Response> {
    const { projectId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return res.status(404).json({ error: PROJECT_NOT_FOUND });
    }

    try {
      const access = await checkProjectAccess(getViewer(req), projectId, 'content', deps);
      if (!access.ok) {
        return refuse(res, access.error.code);
      }
      const refs = projectFileRefs(access.project);
      const adders = new Map(refs.map(({ file_id, user }) => [file_id, user]));
      adders.forEach((user, file, all) => user === getUserId(req) && all.delete(file));
      const [files, names] = await Promise.all([
        listChatProjectFileViews({
          files: refs,
          context_file_ids: access.project.context_file_ids,
          read_file_ids: access.project.read_file_ids,
          default_file_ids: access.project.default_file_ids,
          summaries: access.project.file_summaries,
          tenantId: access.project.tenantId,
          getProjectFiles: deps.getProjectFiles,
        }),
        namesOf([...new Set(adders.values())]),
      ]);
      return res.status(200).json(
        files.map((file) => {
          const addedBy = names.get(adders.get(file.file_id) ?? '');
          return addedBy ? { ...file, addedBy } : file;
        }),
      );
    } catch (error) {
      logger.error('[projects] Error listing project files', error);
      return res.status(500).json({ error: 'Error listing project files' });
    }
  }

  /**
   * Opens one of the project's files (`?download=true` saves it). The person who added it may be
   * somebody else, so access is checked on every request and the stored file is found through the
   * project alone.
   */
  async function openProjectFile(req: ProjectRequest, res: Response): Promise<Response | void> {
    const { projectId, fileId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return res.status(404).json({ error: PROJECT_NOT_FOUND });
    }

    try {
      const access = await checkProjectAccess(getViewer(req), projectId, 'content', deps);
      if (!access.ok) {
        return refuse(res, access.error.code);
      }
      const file = await findChatProjectFile({
        fileId,
        files: projectFileRefs(access.project),
        context_file_ids: access.project.context_file_ids,
        read_file_ids: access.project.read_file_ids,
        tenantId: access.project.tenantId,
        getProjectFiles: deps.getProjectFiles,
      });
      if (file == null) {
        return res.status(404).json({ error: PROJECT_FILE_UNAVAILABLE });
      }
      /** Members open files they did not add, so these pass the same policy as shared links. */
      assertModelBoundContent({
        files: [file],
        filters: req.config?.filters,
        onTraversalFailure: reportLocatorTraversalFailure,
      });
      return await deps.serveFile(req, res, file, {
        disposition: queryString(req.query.download) === 'true' ? 'attachment' : 'inline',
        text: file.text,
      });
    } catch (error) {
      if (isContentFilterError(error)) {
        return res.status(error.statusCode).json(error.body);
      }
      logger.error('[projects] Error opening project file', getSafeErrorMetadata(error));
      if (res.headersSent) {
        res.destroy();
        return;
      }
      for (const header of ['ETag', 'Content-Type', 'Content-Disposition']) {
        res.removeHeader(header);
      }
      return res.status(500).json({ error: 'Error opening project file' });
    }
  }

  async function listAvailableProjectFiles(req: ProjectRequest, res: Response): Promise<Response> {
    const { projectId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return res.status(404).json({ error: PROJECT_NOT_FOUND });
    }

    const limit = parseAvailableProjectFilesLimit(req.query.limit);
    const cursor = queryString(req.query.cursor);
    if (limit == null || cursor === '') {
      return res.status(400).json({ error: 'Invalid project file pagination' });
    }

    try {
      parseAvailableProjectFilesCursor(cursor);
      const access = await checkProjectAccess(getViewer(req), projectId, 'edit', deps);
      if (!access.ok) {
        return refuse(res, access.error.code);
      }
      /** An editor picks from their own library, as the owner does. */
      const result = await deps.getAvailableProjectFiles({
        userId: getUserId(req),
        tenantId: access.project.tenantId ?? null,
        excludedFileIds: access.project.file_ids ?? [],
        includeUnindexed: true,
        limit,
        cursor: cursor ?? null,
        search: queryString(req.query.search),
      });
      return res.status(200).json({
        files: result.files.map(toAvailableFile),
        nextCursor: result.nextCursor,
      });
    } catch (error) {
      if (error instanceof InvalidAvailableProjectFilesCursorError || error instanceof RangeError) {
        return res.status(400).json({ error: 'Invalid project file pagination' });
      }
      logger.error('[projects] Error listing available project files', error);
      return res.status(500).json({ error: 'Error listing available project files' });
    }
  }

  async function addProjectFile(req: ProjectRequest, res: Response): Promise<Response> {
    const { projectId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return res.status(404).json({ error: PROJECT_NOT_FOUND });
    }
    const fileId = req.body?.file_id;
    if (typeof fileId !== 'string' || fileId.length === 0) {
      return res.status(400).json({ error: 'file_id must be a string' });
    }
    const mode = req.body?.mode ?? 'search';
    if (!isProjectFileChoice(mode)) {
      return res.status(400).json({ error: PROJECT_FILE_CHOICE_ERROR });
    }

    /* 「常に渡す」はファイル検索に依存しないので、検索が使えなくても追加できる。 */
    if (mode === 'search' && deps.isRagEnabled?.() === false) {
      return res.status(409).json({ error: 'Project file search is disabled' });
    }

    try {
      const access = await checkProjectAccess(getViewer(req), projectId, 'edit', deps);
      if (!access.ok) {
        return refuse(res, access.error.code);
      }
      const project = await deps.addChatProjectFile(
        access.project.user,
        projectId,
        fileId,
        req.config?.projects,
        getUserId(req),
        mode,
      );
      if (!project) {
        return res.status(404).json({ error: PROJECT_NOT_FOUND });
      }
      await summarizeRead(req, project, [fileId], mode);
      return res.status(200).json(await answerWrite(project, access));
    } catch (error) {
      if (error instanceof Error && error.message === PROJECT_FILE_UNAVAILABLE) {
        return res.status(400).json({ error: PROJECT_FILE_UNAVAILABLE });
      }
      if (error instanceof Error && error.message === PROJECT_FILE_LIMIT_REACHED) {
        return res.status(409).json({ error: PROJECT_FILE_LIMIT_REACHED });
      }
      if (error instanceof ChatProjectError) {
        return res
          .status(PROJECT_REFUSAL_STATUS[error.code])
          .json({ error: error.message, code: error.code });
      }
      if (error instanceof Error && error.message === CHAT_PROJECT_CONFLICT) {
        return res.status(409).json({
          message: 'Project was changed by another session',
          code: 'CHAT_PROJECT_CONFLICT',
        });
      }
      logger.error('[projects] Error adding project file', error);
      return res.status(500).json({ error: 'Error adding project file' });
    }
  }

  async function updateProjectFileModes(req: ProjectRequest, res: Response): Promise<Response> {
    const { projectId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return res.status(404).json({ error: PROJECT_NOT_FOUND });
    }
    const fileIds: unknown = req.body?.file_ids;
    if (
      !Array.isArray(fileIds) ||
      fileIds.length === 0 ||
      fileIds.length > MAX_MODE_FILE_IDS ||
      !fileIds.every((fileId) => typeof fileId === 'string' && fileId.length > 0)
    ) {
      return res.status(400).json({ error: 'file_ids must be a non-empty array of strings' });
    }
    const mode: unknown = req.body?.mode;
    if (!isProjectFileChoice(mode)) {
      return res.status(400).json({ error: PROJECT_FILE_CHOICE_ERROR });
    }
    if (mode === 'search' && deps.isRagEnabled?.() === false) {
      return res.status(409).json({ error: 'Project file search is disabled' });
    }

    try {
      const access = await checkProjectAccess(getViewer(req), projectId, 'edit', deps);
      if (!access.ok) {
        return refuse(res, access.error.code);
      }
      const project = await deps.setChatProjectFileModes(
        access.project.user,
        projectId,
        fileIds as string[],
        mode,
      );
      if (!project) {
        return res.status(404).json({ error: PROJECT_NOT_FOUND });
      }
      await summarizeRead(req, project, fileIds as string[], mode);
      return res.status(200).json(await answerWrite(project, access));
    } catch (error) {
      if (error instanceof Error && error.message === PROJECT_FILE_UNAVAILABLE) {
        return res.status(400).json({ error: PROJECT_FILE_UNAVAILABLE });
      }
      if (error instanceof ChatProjectError) {
        return res
          .status(PROJECT_REFUSAL_STATUS[error.code])
          .json({ error: error.message, code: error.code });
      }
      if (error instanceof Error && error.message === CHAT_PROJECT_CONFLICT) {
        return res.status(409).json({
          message: 'Project was changed by another session',
          code: 'CHAT_PROJECT_CONFLICT',
        });
      }
      logger.error('[projects] Error updating project file modes', error);
      return res.status(500).json({ error: 'Error updating project file modes' });
    }
  }

  /** 既定の渡し方を変える。プロジェクト全体の設定なので、ファイルの追加と同じく編集者もできる。 */
  async function updateProjectDefaultFileMode(
    req: ProjectRequest,
    res: Response,
  ): Promise<Response> {
    const { projectId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return res.status(404).json({ error: PROJECT_NOT_FOUND });
    }
    const mode: unknown = req.body?.mode;
    if (!isProjectFileMode(mode)) {
      return res.status(400).json({ error: PROJECT_FILE_MODE_ERROR });
    }
    if (mode === 'search' && deps.isRagEnabled?.() === false) {
      return res.status(409).json({ error: 'Project file search is disabled' });
    }

    try {
      const access = await checkProjectAccess(getViewer(req), projectId, 'edit', deps);
      if (!access.ok) {
        return refuse(res, access.error.code);
      }
      const project = await deps.setChatProjectDefaultFileMode(
        access.project.user,
        projectId,
        mode,
      );
      if (!project) {
        return res.status(404).json({ error: PROJECT_NOT_FOUND });
      }
      await summarizeRead(req, project, project.default_file_ids ?? [], 'default');
      return res.status(200).json(await answerWrite(project, access));
    } catch (error) {
      if (error instanceof Error && error.message === CHAT_PROJECT_CONFLICT) {
        return res.status(409).json({
          message: 'Project was changed by another session',
          code: 'CHAT_PROJECT_CONFLICT',
        });
      }
      logger.error('[projects] Error updating default file mode', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Error updating default file mode' });
    }
  }

  /**
   * 選んだ結果「必要なときに読む」になったファイルの要約を作り始める。要約がなくてもファイルは
   * 使えるので、始められなくても追加やモードの変更は成功のままにする。
   */
  async function summarizeRead(
    req: ProjectRequest,
    project: AccessibleProject,
    fileIds: readonly string[],
    choice: TChatProjectFileChoice,
  ): Promise<void> {
    if (choice !== 'read' && choice !== 'default') {
      return;
    }
    const wanted = new Set(fileIds.filter((id) => getProjectFileMode(project, id) === 'read'));
    if (wanted.size === 0) {
      return;
    }
    const files = projectFileRefs(project).filter(({ file_id }) => wanted.has(file_id));
    try {
      await deps.summarizer.start(req as ServerRequest, { project, files });
    } catch (error) {
      logger.warn('[projects] Summaries not started', getSafeErrorMetadata(error));
    }
  }

  /** 要約の 2 つの操作に共通する確認。通らなければ、返す応答を先に送って `null` を返す。 */
  async function openSummary(req: ProjectRequest, res: Response) {
    const { projectId, fileId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      res.status(404).json({ error: PROJECT_NOT_FOUND });
      return null;
    }
    const access = await checkProjectAccess(getViewer(req), projectId, 'edit', deps);
    if (!access.ok) {
      refuse(res, access.error.code);
      return null;
    }
    const file = projectFileRefs(access.project).find(({ file_id }) => file_id === fileId);
    if (!file) {
      res.status(404).json({ error: PROJECT_FILE_UNAVAILABLE });
      return null;
    }
    return { file, projectId, project: access.project };
  }

  async function updateProjectFileSummary(req: ProjectRequest, res: Response): Promise<Response> {
    const summary: unknown = req.body?.summary;
    const maxLength =
      getSummaryConfig(req.config)?.maxLength ??
      req.config?.projects?.files?.summary?.maxLength ??
      MAX_PROJECT_FILE_SUMMARY_LENGTH;
    if (typeof summary !== 'string') {
      return res.status(400).json({ error: 'summary must be a string' });
    }
    const text = summary.trim();
    if ([...text].length > maxLength) {
      return res.status(400).json({ error: `summary must be at most ${maxLength} characters` });
    }
    try {
      const target = await openSummary(req, res);
      if (!target) {
        return res;
      }
      const { file, project, projectId } = target;
      const entry = { file_id: file.file_id, text, status: 'ready' as const, at: new Date() };
      if (!(await deps.setChatProjectFileSummary(project.user, projectId, entry))) {
        return res.status(404).json({ error: PROJECT_FILE_UNAVAILABLE });
      }
      const answer: TProjectFileSummaryResponse = {
        file_id: file.file_id,
        ...toSummaryView(entry),
      };
      return res.status(200).json(answer);
    } catch (error) {
      logger.error('[projects] Error updating file summary', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Error updating file summary' });
    }
  }

  /** 小型モデルに要約を作り直させる。作成は応答のあとに続くので、202 で受け付けたことだけを返す。 */
  async function createProjectFileSummary(req: ProjectRequest, res: Response): Promise<Response> {
    if (!getSummaryConfig(req.config)) {
      return res.status(409).json({
        error: 'No model is configured for project file summaries',
        code: 'CHAT_PROJECT_SUMMARY_OFF',
      });
    }
    try {
      const target = await openSummary(req, res);
      if (!target) {
        return res;
      }
      const { file, project } = target;
      if (getProjectFileMode(project, file.file_id) !== 'read') {
        return res.status(400).json({
          error: 'Only files read on demand have a summary',
          code: 'CHAT_PROJECT_FILE_MODE',
        });
      }
      await deps.summarizer.start(req as ServerRequest, { project, files: [file], redo: true });
      const answer: TProjectFileSummaryResponse = {
        file_id: file.file_id,
        summaryStatus: 'pending',
      };
      return res.status(202).json(answer);
    } catch (error) {
      logger.error('[projects] Error creating file summary', getSafeErrorMetadata(error));
      return res.status(500).json({ error: 'Error creating file summary' });
    }
  }

  async function removeProjectFile(req: ProjectRequest, res: Response): Promise<Response> {
    const { projectId, fileId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return res.status(404).json({ error: PROJECT_NOT_FOUND });
    }
    if (typeof fileId !== 'string' || fileId.length === 0) {
      return res.status(400).json({ error: 'fileId must be a string' });
    }

    try {
      const access = await checkProjectAccess(getViewer(req), projectId, 'edit', deps);
      if (!access.ok) {
        return refuse(res, access.error.code);
      }
      const project = await deps.removeChatProjectFile(access.project.user, projectId, fileId);
      if (!project) {
        return res.status(404).json({ error: PROJECT_NOT_FOUND });
      }
      return res.status(200).json(await answerWrite(project, access));
    } catch (error) {
      logger.error('[projects] Error removing project file', error);
      return res.status(500).json({ error: 'Error removing project file' });
    }
  }

  async function deleteProject(req: AuditedProjectRequest, res: Response): Promise<Response> {
    const { projectId } = req.params;
    if (!isValidObjectIdString(projectId)) {
      return res.status(404).json({ error: PROJECT_NOT_FOUND });
    }

    let record: ((outcome: 'success' | 'failure') => Promise<void>) | undefined;
    try {
      const access = await checkProjectAccess(getViewer(req), projectId, 'delete', deps);
      if (!access.ok) {
        return refuse(res, access.error.code);
      }
      const { owner, project } = access;
      record = (outcome) => audit(req, deletionOf(project, outcome));
      /** Deleting somebody else's project is refused when it cannot be put on record first. */
      if (!owner) {
        await announce(req, deletionOf(project, 'pending'));
      }
      const result = await deps.deleteChatProject(project.user, projectId);
      await record(result.deletedCount ? 'success' : 'failure');
      if (!result.deletedCount) {
        return res.status(404).json({ error: PROJECT_NOT_FOUND });
      }
      /** How many chats the owner had in it is not a manager's to know. */
      return res.status(200).json(owner ? result : { ...result, modifiedCount: 0 });
    } catch (error) {
      await record?.('failure');
      logger.error('[projects] Error deleting project', error);
      return res.status(500).json({ error: 'Error deleting project' });
    }
  }

  return {
    listProjects,
    createProject,
    assignConversationToProject,
    getProject,
    updateProject,
    deleteProject,
    listProjectFiles,
    openProjectFile,
    listAvailableProjectFiles,
    addProjectFile,
    updateProjectFileModes,
    updateProjectDefaultFileMode,
    updateProjectFileSummary,
    createProjectFileSummary,
    removeProjectFile,
  };
}
