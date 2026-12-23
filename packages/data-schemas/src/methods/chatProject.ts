import {
  mbToBytes,
  FileContext,
  ResourceType,
  projectFilesEnabled,
  convertStringsToRegex,
  canProjectFileUseSearch,
  canProjectFileUseContext,
  canProjectFileUseRead,
  getProjectFileMode,
  pickProjectFileMode,
  getProjectDefaultFileMode,
  MAX_CHAT_PROJECT_FILES,
  MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH,
  MAX_CHAT_PROJECT_NAME_LENGTH,
  MAX_CHAT_PROJECT_DESCRIPTION_LENGTH,
} from 'librechat-data-provider';
import type {
  TChatProjectsConfig,
  TChatProjectFileMode,
  TChatProjectFileChoice,
} from 'librechat-data-provider';
import type { QueryFilter, Model, SortOrder, Types } from 'mongoose';
import type {
  IMongoFile,
  IChatProject,
  IConversation,
  ProjectFileRef,
  ProjectFileSummary,
  IChatProjectDocument,
} from '~/types';
import type { ChatProjectAccessMethods } from './chatProjectAccess';
import type { AclEntryMethods } from './aclEntry';
import {
  refreshChatProjectStatsForUser,
  updateChatProjectLastConversationForUser,
  reconcileChatProjectStats,
  reconcileChatProjectStatsBatch,
  needsProjectStatsReconcile,
  staleChatProjectsFilter,
  omitInternalProjectStats,
} from './chatProjectStats';
import { detachProjectChats, unshareProjectChat, unshareProjects } from './projectChatRows';
import { matchProjectFiles, projectFileRefs } from '~/utils/projectFiles';
import { createChatProjectAccessMethods } from './chatProjectAccess';
import { isValidObjectIdString } from '~/utils/objectId';
import { createIndexesWithRetry } from '~/utils/retry';
import { runAsSystem } from '~/config/tenantContext';
import { createAclEntryMethods } from './aclEntry';
import { escapeRegExp } from '~/utils/string';
import { holdFiles } from './fileHolds';
import logger from '~/config/winston';

export { refreshChatProjectStatsForUser, updateChatProjectLastConversationForUser };

export type ChatProjectSortBy = 'name' | 'createdAt' | 'lastConversationAt';
export type ChatProjectSortDirection = 'asc' | 'desc';

export type CreateChatProjectInput = {
  name: string;
  description?: string | null;
  instructions?: string;
};

export type UpdateChatProjectInput = Partial<CreateChatProjectInput> & {
  contextRevision?: number;
  /** Who makes the change; kept with the instructions, which steer everybody's chats. */
  editor?: string;
};

export const CHAT_PROJECT_CONFLICT = 'Project revision conflict';

export type ListChatProjectsOptions = {
  cursor?: string | null;
  limit?: number;
  sortBy?: ChatProjectSortBy;
  sortDirection?: ChatProjectSortDirection;
  search?: string;
};

export type ListChatProjectsResult = {
  projects: IChatProject[];
  nextCursor: string | null;
};

export type DeleteChatProjectResult = {
  deletedCount: number;
  /** The owner's own chats that left the project. Members' chats are never counted for anybody. */
  modifiedCount: number;
};

export type AssignConversationToProjectResult = {
  conversation: IConversation;
  previousProjectId: string | null;
  projectId: string | null;
};

export interface LostChatsOptions {
  projectId?: string;
  /** Projects already known to be open, which are not checked again. */
  open?: readonly string[];
}

export interface ChatProjectMethods {
  createChatProject(
    user: string,
    input: CreateChatProjectInput,
    limits?: Partial<ChatProjectLimits>,
  ): Promise<IChatProject>;
  /** The owner's own copy of the lookup. Anything a member may reach goes through
   *  `getChatProjectGrant`, which also answers for projects shared with the user. */
  getOwnedChatProject(user: string, projectId: string): Promise<IChatProject | null>;
  listChatProjects(
    user: string,
    options?: ListChatProjectsOptions,
  ): Promise<ListChatProjectsResult>;
  updateChatProject(
    user: string,
    projectId: string,
    input: UpdateChatProjectInput,
    limits?: Partial<ChatProjectLimits>,
  ): Promise<IChatProject | null>;
  /** Deletes `user`'s project with its grants. Everybody's chats stay, outside the project. */
  deleteChatProject(user: string, projectId: string): Promise<DeleteChatProjectResult>;
  /** `deleteChatProject` for every project of `user`, as account deletion needs it. */
  deleteUserChatProjects(user: string): Promise<number>;
  /** Everybody who has a chat in the project, its owner included. */
  getChatProjectUsers(projectId: string): Promise<string[]>;
  /**
   * Moves `user`'s chats out of the projects the user lost (see `findLostProjects`): out of
   * `projectId`, or without it out of every one their chats are in. It cannot be undone, so access
   * is always read again here, and a failed read throws and moves nothing.
   */
  releaseLostChats(user: string, options?: LostChatsOptions): Promise<number>;
  /** Adds a file from `adder`'s own library (the owner's by default) to `user`'s project. Whether
   *  the adder may is the caller's to check. */
  addChatProjectFile(
    user: string,
    projectId: string,
    fileId: string,
    limits?: Partial<ChatProjectLimits>,
    adder?: string,
    mode?: TChatProjectFileChoice,
  ): Promise<IChatProject | null>;
  removeChatProjectFile(
    user: string,
    projectId: string,
    fileId: string,
  ): Promise<IChatProject | null>;
  /** `user` のプロジェクトにあるファイルのモードを、追加した人を問わずまとめて変える。1 件でも
   *  選べないファイルがあれば何も変えない。変えてよい人かどうかは、呼び出し側が確かめる。 */
  setChatProjectFileModes(
    user: string,
    projectId: string,
    fileIds: string[],
    mode: TChatProjectFileChoice,
  ): Promise<IChatProject | null>;
  /** 既定の渡し方を変え、「既定」にしてあるファイルを、追加した人を問わず一緒に切り替える。
   *  新しい既定を選べない形式のファイルは、選べるモードにする。 */
  setChatProjectDefaultFileMode(
    user: string,
    projectId: string,
    mode: TChatProjectFileMode,
  ): Promise<IChatProject | null>;
  /**
   * ファイルの要約を保存し、書けたかどうかを返す。`text` を省くと前の要約を残す。
   *
   * `since` を渡すと、要約の状態がその時刻から変わっていないときだけ書く。裏で作った要約が、
   * あとから手で書いた要約を上書きしないようにするため。`contextRevision` は変えないので、
   * 指示を編集している人の保存とは衝突しない。
   */
  setChatProjectFileSummary(
    user: string,
    projectId: string,
    summary: Omit<ProjectFileSummary, 'text'> & { text?: string },
    since?: Date,
  ): Promise<boolean>;
  assignConversationToProject(
    user: string,
    conversationId: string,
    projectId: string | null,
  ): Promise<AssignConversationToProjectResult | null>;
}

type ProjectCursor = {
  primary: string | null;
  id: string;
};
export type ChatProjectLimits = Pick<
  TChatProjectsConfig,
  'maxFiles' | 'maxInstructionsLength' | 'maxDescriptionLength' | 'maxProjectsPerUser' | 'files'
>;

export type ChatProjectErrorCode =
  | 'CHAT_PROJECT_LIMIT'
  | 'CHAT_PROJECT_FILES_OFF'
  | 'CHAT_PROJECT_FILE_TOO_LARGE'
  | 'CHAT_PROJECT_FILE_TYPE'
  | 'CHAT_PROJECT_FILE_MODE'
  | 'CHAT_PROJECT_STORAGE_LIMIT';

/** A project write refused by a `projects` limit; `code` is the stable contract callers match. */
export class ChatProjectError extends Error {
  readonly code: ChatProjectErrorCode;
  constructor(code: ChatProjectErrorCode, message: string) {
    super(message);
    this.name = 'ChatProjectError';
    this.code = code;
  }
}

const projectLimitReached = () =>
  new ChatProjectError('CHAT_PROJECT_LIMIT', 'Project limit reached');

/** Refusals `addChatProjectFile` reports for `projects.files` and `maxFiles: 0`. */
const projectFileRefusal = {
  off: () => new ChatProjectError('CHAT_PROJECT_FILES_OFF', 'Project files are turned off'),
  tooLarge: () => new ChatProjectError('CHAT_PROJECT_FILE_TOO_LARGE', 'Project file too large'),
  type: () => new ChatProjectError('CHAT_PROJECT_FILE_TYPE', 'Project file type not allowed'),
  mode: () =>
    new ChatProjectError('CHAT_PROJECT_FILE_MODE', 'Project file does not support this mode'),
  storage: () =>
    new ChatProjectError('CHAT_PROJECT_STORAGE_LIMIT', 'Project storage limit reached'),
};

type ModeCandidate = Pick<IMongoFile, 'type' | 'embedded' | 'text' | 'metadata'>;

const hasSearchDestination = (file: ModeCandidate): boolean =>
  file.embedded === true || file.metadata?.searchDestination === true;

const shapeOf = (file: ModeCandidate) => ({ type: file.type, textLength: file.text?.length });

/** 検索を通さないモードの対象か。検索だけは索引の状態も見るので、ここでは扱わない。 */
const supportsMode: Record<
  Exclude<TChatProjectFileMode, 'search'>,
  (file: ModeCandidate) => boolean
> = {
  context: (file) => canProjectFileUseContext(shapeOf(file)),
  read: (file) => canProjectFileUseRead(shapeOf(file)),
};

/** 選べるモード。並びは、既定の渡し方を選べないときに代わりにする順。 */
function modesOf(file: ModeCandidate): TChatProjectFileMode[] {
  const modes: TChatProjectFileMode[] = [];
  if (supportsMode.context(file)) {
    modes.push('context');
  }
  if (supportsMode.read(file)) {
    modes.push('read');
  }
  if (hasSearchDestination(file) || canProjectFileUseSearch(file)) {
    modes.push('search');
  }
  return modes;
}

/** 既定に従うファイルの書き込みが、同時の変更に負けたときにやり直す回数。 */
const DEFAULT_MODE_ATTEMPTS = 5;

/** ファイルは `context_file_ids` と `read_file_ids` の片方にだけ入り、検索用ならどちらにも入らない。 */
function modeChange(mode: TChatProjectFileMode, fileIds: string[]) {
  const ids = { $in: fileIds };
  const added = { $each: fileIds };
  /** 個別に選んだファイルは、既定に従わなくなる。 */
  const unfollow = { default_file_ids: ids };
  if (mode === 'context') {
    return { $addToSet: { context_file_ids: added }, $pull: { ...unfollow, read_file_ids: ids } };
  }
  if (mode === 'read') {
    return { $addToSet: { read_file_ids: added }, $pull: { ...unfollow, context_file_ids: ids } };
  }
  return { $pull: { ...unfollow, context_file_ids: ids, read_file_ids: ids } };
}

const DUPLICATE_KEY = 11000;

/** A duplicate-key error on the per-user slot index, which a concurrent capped create caused. */
function isSlotConflict(error: unknown): boolean {
  const err = error as { code?: number; keyPattern?: Record<string, unknown> } | null;
  return err?.code === DUPLICATE_KEY && err.keyPattern != null && 'slot' in err.keyPattern;
}

type ProjectLean = IChatProject & { _id: Types.ObjectId };

const VALID_SORT_FIELDS = new Set<ChatProjectSortBy>(['name', 'createdAt', 'lastConversationAt']);

const resolveChatProjectLimits = (limits?: Partial<ChatProjectLimits>): ChatProjectLimits => ({
  maxFiles: limits?.maxFiles ?? MAX_CHAT_PROJECT_FILES,
  maxInstructionsLength: limits?.maxInstructionsLength ?? MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH,
  maxDescriptionLength: limits?.maxDescriptionLength ?? MAX_CHAT_PROJECT_DESCRIPTION_LENGTH,
});

function normalizeSortBy(sortBy?: string): ChatProjectSortBy {
  return VALID_SORT_FIELDS.has(sortBy as ChatProjectSortBy)
    ? (sortBy as ChatProjectSortBy)
    : 'lastConversationAt';
}

function normalizeSortDirection(sortDirection?: string): ChatProjectSortDirection {
  return sortDirection === 'asc' ? 'asc' : 'desc';
}

function normalizeLimit(limit?: number): number {
  if (!Number.isFinite(limit) || !limit) {
    return 25;
  }
  return Math.min(Math.max(Math.floor(limit), 1), 100);
}

function validateProjectInstructions(
  instructions: string | undefined,
  limits?: Partial<ChatProjectLimits>,
): string {
  if (instructions === undefined) {
    return '';
  }
  const { maxInstructionsLength } = resolveChatProjectLimits(limits);
  if (typeof instructions !== 'string' || instructions.length > maxInstructionsLength) {
    throw new Error('Invalid project instructions');
  }
  return instructions.trim();
}

function sanitizeProjectInput(
  input: CreateChatProjectInput,
  limits?: Partial<ChatProjectLimits>,
): { name: string; description: string; instructions: string } {
  const { maxDescriptionLength } = resolveChatProjectLimits(limits);
  return {
    name: input.name.trim().slice(0, MAX_CHAT_PROJECT_NAME_LENGTH),
    description: input.description?.trim().slice(0, maxDescriptionLength) ?? '',
    instructions: validateProjectInstructions(input.instructions, limits),
  };
}

function parseCursor(cursor?: string | null): ProjectCursor | null {
  if (!cursor) {
    return null;
  }

  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64').toString()) as ProjectCursor;
    if (!decoded.id || !isValidObjectIdString(decoded.id)) {
      return null;
    }
    return {
      primary: decoded.primary ?? null,
      id: decoded.id,
    };
  } catch {
    logger.warn('[listChatProjects] Invalid cursor format, starting from beginning');
    return null;
  }
}

function encodeCursor(project: ProjectLean, sortBy: ChatProjectSortBy): string {
  let primary: string | null = null;
  if (sortBy === 'name') {
    primary = project.name;
  } else {
    const date = project[sortBy];
    primary = date instanceof Date ? date.toISOString() : null;
  }
  return Buffer.from(JSON.stringify({ primary, id: project._id.toString() })).toString('base64');
}

function cursorPrimaryValue(
  primary: string | null,
  sortBy: ChatProjectSortBy,
): string | Date | null | undefined {
  if (primary == null) {
    return sortBy === 'lastConversationAt' ? null : undefined;
  }

  if (sortBy === 'name') {
    return primary;
  }

  const date = new Date(primary);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function createCursorFilter(
  mongoose: typeof import('mongoose'),
  cursor: ProjectCursor | null,
  sortBy: ChatProjectSortBy,
  sortDirection: ChatProjectSortDirection,
): QueryFilter<IChatProjectDocument> | null {
  if (!cursor) {
    return null;
  }

  const op = sortDirection === 'asc' ? '$gt' : '$lt';
  const id = new mongoose.Types.ObjectId(cursor.id);
  const primary = cursorPrimaryValue(cursor.primary, sortBy);

  if (primary === undefined) {
    logger.warn('[listChatProjects] Invalid cursor primary value, starting from beginning');
    return null;
  }

  const branches: QueryFilter<IChatProjectDocument>[] = [
    { [sortBy]: { [op]: primary } },
    { [sortBy]: primary, _id: { [op]: id } },
  ];

  /**
   * Projects with no conversations have `lastConversationAt: null`, which sorts
   * after all dated projects in descending order. A `$lt: <date>` predicate does
   * not match null, so once the cursor moves past the dated projects we must
   * include the null bucket explicitly, otherwise empty projects never paginate.
   */
  if (sortBy === 'lastConversationAt' && sortDirection === 'desc' && primary instanceof Date) {
    branches.push({ lastConversationAt: null });
  } else if (sortBy === 'lastConversationAt' && sortDirection === 'asc' && primary === null) {
    branches.push({ lastConversationAt: { $ne: null } });
  }

  return { $or: branches };
}

export function createChatProjectMethods(
  mongoose: typeof import('mongoose'),
  access: Pick<
    ChatProjectAccessMethods,
    'filterFilingProjects' | 'findLostProjects'
  > = createChatProjectAccessMethods(mongoose),
  acl: Pick<AclEntryMethods, 'deleteAclEntries'> = createAclEntryMethods(mongoose),
): ChatProjectMethods {
  let slotIndex: Promise<void> | null = null;
  /** The cap is only atomic with the slot index in place, and `MONGO_AUTO_INDEX=false` never
   *  builds it, so a capped create builds it first (once per process). */
  function ensureSlotIndex(): Promise<void> {
    if (!slotIndex) {
      slotIndex = createIndexesWithRetry(
        mongoose.models.ChatProject as Model<IChatProjectDocument>,
      ).catch((error) => {
        slotIndex = null;
        throw error;
      });
    }
    return slotIndex;
  }

  async function createChatProject(
    user: string,
    input: CreateChatProjectInput,
    limits?: Partial<ChatProjectLimits>,
  ): Promise<IChatProject> {
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const sanitized = sanitizeProjectInput(input, limits);
    if (!sanitized.name) {
      throw new Error('Project name is required');
    }

    const fields = {
      ...sanitized,
      user,
      conversationCount: 0,
      lastConversationAt: null,
      lastConversationId: null,
      nextConversationExpiryAt: null,
    };
    const cap = limits?.maxProjectsPerUser;
    if (cap == null) {
      const project = await ChatProject.create(fields);
      return omitInternalProjectStats(project.toObject<IChatProject>());
    }
    await ensureSlotIndex();
    /* Every project counts against the cap, including ones created before it was set (which
     * hold no slot); the slot index is what makes two concurrent creates unable to share the
     * last place. Each collision moves to a distinct slot, so cap + 1 attempts suffice. */
    for (let attempt = 0; attempt <= cap; attempt++) {
      /* Reading `cap` rows is enough: below the cap that is every project, and at the cap it is
       * already enough to refuse, however many projects predate it. */
      const owned = await ChatProject.find({ user })
        .select('slot')
        .limit(cap)
        .lean<{ slot?: number }[]>();
      if (owned.length >= cap) {
        throw projectLimitReached();
      }
      const taken = new Set(owned.map((project) => project.slot));
      let slot = 0;
      while (taken.has(slot)) {
        slot++;
      }
      if (slot >= cap) {
        throw projectLimitReached();
      }
      try {
        const project = await ChatProject.create({
          ...fields,
          slot,
        });
        return omitInternalProjectStats(project.toObject<IChatProject>());
      } catch (error) {
        if (!isSlotConflict(error)) {
          throw error;
        }
      }
    }
    throw projectLimitReached();
  }

  async function getOwnedChatProject(
    user: string,
    projectId: string,
  ): Promise<IChatProject | null> {
    if (!isValidObjectIdString(projectId)) {
      return null;
    }

    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const project = await ChatProject.findOne({
      _id: new mongoose.Types.ObjectId(projectId),
      user,
    })
      .select('+nextConversationExpiryAt')
      .lean<IChatProject>();
    if (!project) {
      return null;
    }
    return await reconcileChatProjectStats(mongoose, user, project);
  }

  async function listChatProjects(
    user: string,
    options: ListChatProjectsOptions = {},
  ): Promise<ListChatProjectsResult> {
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const limit = normalizeLimit(options.limit);
    const sortBy = normalizeSortBy(options.sortBy);
    const sortDirection = normalizeSortDirection(options.sortDirection);
    const sortOrder: SortOrder = sortDirection === 'asc' ? 1 : -1;
    const filters: QueryFilter<IChatProjectDocument>[] = [{ user }];

    if (options.search?.trim()) {
      const searchRegex = { $regex: escapeRegExp(options.search.trim()), $options: 'i' };
      filters.push({ $or: [{ name: searchRegex }, { description: searchRegex }] });
    }

    const cursorFilter = createCursorFilter(
      mongoose,
      parseCursor(options.cursor),
      sortBy,
      sortDirection,
    );
    if (cursorFilter) {
      filters.push(cursorFilter);
    }

    const query = filters.length === 1 ? filters[0] : { $and: filters };
    const runPageQuery = () =>
      ChatProject.aggregate<ProjectLean>([
        { $match: query },
        { $sort: { [sortBy]: sortOrder, _id: sortOrder } },
        { $limit: limit + 1 },
        {
          $project: {
            name: 1,
            description: 1,
            user: 1,
            tenantId: 1,
            conversationCount: 1,
            lastConversationAt: 1,
            lastConversationId: 1,
            nextConversationExpiryAt: 1,
            createdAt: 1,
            updatedAt: 1,
            contextRevision: 1,
            hasInstructions: { $ne: [{ $ifNull: ['$instructions', ''] }, ''] },
            fileCount: { $size: { $ifNull: ['$file_ids', []] } },
          },
        },
      ]);

    const now = new Date();
    const reconciledById = new Map<string, IChatProject | null>();
    const reconcileProjects = async (stale: IChatProject[]): Promise<void> => {
      const batchResults = await reconcileChatProjectStatsBatch(mongoose, user, stale, now);
      for (const [id, project] of batchResults) {
        reconciledById.set(id, project);
      }
    };
    const hydrateListedProjects = (rows: ProjectLean[], refetched: boolean): ProjectLean[] => {
      const hydrated: ProjectLean[] = [];
      for (const project of rows) {
        const updated = reconciledById.get(project._id.toString());
        if (updated === null) {
          continue;
        }
        const shouldOverlay =
          updated != null && (!refetched || needsProjectStatsReconcile(project, now));
        const merged = shouldOverlay
          ? {
              ...project,
              conversationCount: updated.conversationCount,
              lastConversationAt: updated.lastConversationAt ?? null,
              lastConversationId: updated.lastConversationId ?? null,
            }
          : project;
        hydrated.push(omitInternalProjectStats(merged) as ProjectLean);
      }
      return hydrated;
    };

    /**
     * Expiration only moves `lastConversationAt` older or to `null`. In descending order, a
     * stale project ranked past the current page can never jump ahead of it, so gating on
     * `staleOnPage` costs zero extra queries in the default steady state. In ascending order,
     * an expired project ranked later can drop to `null` or an earlier timestamp and belong on
     * an earlier page, so reconcile stale projects before selecting the ascending page.
     */
    const reconcileBeforeQuery = sortBy === 'lastConversationAt' && sortDirection === 'asc';
    if (reconcileBeforeQuery) {
      const allStale = await ChatProject.find(staleChatProjectsFilter(user, now))
        .select('conversationCount lastConversationAt lastConversationId +nextConversationExpiryAt')
        .lean<IChatProject[]>();
      if (allStale.length > 0) {
        await reconcileProjects(allStale);
      }
    }

    let projects = await runPageQuery();
    const staleOnPage = reconcileBeforeQuery
      ? []
      : projects.filter((project) => needsProjectStatsReconcile(project, now));

    if (staleOnPage.length > 0) {
      let toReconcile: IChatProject[] = staleOnPage;
      if (sortBy === 'lastConversationAt') {
        const seenIds = new Set(staleOnPage.map((project) => project._id.toString()));
        const allStale = await ChatProject.find(staleChatProjectsFilter(user, now))
          .select(
            'conversationCount lastConversationAt lastConversationId +nextConversationExpiryAt',
          )
          .lean<IChatProject[]>();
        toReconcile = [
          ...staleOnPage,
          ...allStale.filter((project) => project._id && !seenIds.has(String(project._id))),
        ];
      }

      await reconcileProjects(toReconcile);

      const anyDeleted = [...reconciledById.values()].some((project) => project == null);
      const anyOrderChanged =
        sortBy === 'lastConversationAt' &&
        (toReconcile.length > staleOnPage.length ||
          staleOnPage.some((project) => {
            const updated = reconciledById.get(project._id.toString());
            if (!updated) {
              return true;
            }
            const before = project.lastConversationAt
              ? new Date(project.lastConversationAt).getTime()
              : null;
            const after = updated.lastConversationAt
              ? new Date(updated.lastConversationAt).getTime()
              : null;
            return before !== after;
          }));

      const refetched = anyOrderChanged || anyDeleted;
      if (refetched) {
        projects = await runPageQuery();
      }
      projects = hydrateListedProjects(projects, refetched);
    } else if (reconciledById.size > 0) {
      projects = hydrateListedProjects(projects, true);
    } else {
      projects = projects.map((project) => omitInternalProjectStats(project) as ProjectLean);
    }

    let nextCursor: string | null = null;
    if (projects.length > limit) {
      projects.pop();
      const lastProject = projects[projects.length - 1];
      if (lastProject) {
        nextCursor = encodeCursor(lastProject, sortBy);
      }
    }

    return { projects, nextCursor };
  }

  async function updateChatProject(
    user: string,
    projectId: string,
    input: UpdateChatProjectInput,
    limits?: Partial<ChatProjectLimits>,
  ): Promise<IChatProject | null> {
    if (!isValidObjectIdString(projectId)) {
      return null;
    }

    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const update: Partial<Pick<IChatProject, 'name' | 'description' | 'instructions'>> = {};
    const { maxDescriptionLength } = resolveChatProjectLimits(limits);
    if (typeof input.name === 'string') {
      const name = input.name.trim().slice(0, MAX_CHAT_PROJECT_NAME_LENGTH);
      if (!name) {
        throw new Error('Project name is required');
      }
      update.name = name;
    }
    if (input.description !== undefined) {
      update.description = input.description?.trim().slice(0, maxDescriptionLength) ?? '';
    }
    const ownerFilter = { _id: new mongoose.Types.ObjectId(projectId), user };
    const expected = input.contextRevision;
    const hasExpected = typeof expected === 'number' && Number.isInteger(expected);
    const filter = hasExpected ? { ...ownerFilter, contextRevision: expected } : ownerFilter;
    const conflictOrNull = async (): Promise<IChatProject | null> => {
      if (!hasExpected) {
        return null;
      }
      const current = await getOwnedChatProject(user, projectId);
      if (current) {
        throw new Error(CHAT_PROJECT_CONFLICT);
      }
      return null;
    };
    if (input.instructions !== undefined) {
      const instructions = validateProjectInstructions(input.instructions, limits);
      const changed = await ChatProject.findOneAndUpdate(
        {
          ...filter,
          instructions: instructions === '' ? { $nin: ['', null] } : { $ne: instructions },
        },
        {
          $set: {
            ...update,
            instructions,
            instructionsBy: input.editor ?? user,
            instructionsAt: new Date(),
          },
          $inc: { contextRevision: 1 },
        },
        { returnDocument: 'after', runValidators: true },
      ).lean<IChatProject>();
      if (changed) {
        return changed;
      }
    }
    if (Object.keys(update).length === 0) {
      const current = await getOwnedChatProject(user, projectId);
      if (current && hasExpected && current.contextRevision !== expected) {
        throw new Error(CHAT_PROJECT_CONFLICT);
      }
      return current;
    }
    const saved = await ChatProject.findOneAndUpdate(
      filter,
      { $set: update },
      { returnDocument: 'after', runValidators: true },
    ).lean<IChatProject>();
    return saved ?? (await conflictOrNull());
  }

  async function addChatProjectFile(
    user: string,
    projectId: string,
    fileId: string,
    limits?: Partial<ChatProjectLimits>,
    adder = user,
    choice: TChatProjectFileChoice = 'search',
    attempt = 1,
  ): Promise<IChatProject | null> {
    const { maxFiles } = resolveChatProjectLimits(limits);
    if (!projectFilesEnabled(limits)) {
      throw projectFileRefusal.off();
    }
    const project = await getOwnedChatProject(user, projectId);
    if (!project) {
      return null;
    }
    if (!fileId || typeof fileId !== 'string' || fileId.length > 128) {
      throw new Error('Project file unavailable');
    }
    const refs = projectFileRefs(project);
    const attachedBy = refs.find((ref) => ref.file_id === fileId)?.user;
    const alreadyAttached = attachedBy !== undefined;
    /** Another person's file with the same id: the project can refer to only one of the two. */
    if (alreadyAttached && attachedBy !== adder) {
      throw new Error('Project file unavailable');
    }
    if (!alreadyAttached && (project.file_ids?.length ?? 0) >= maxFiles) {
      throw new Error('Project file limit reached');
    }

    const File = mongoose.models.File as Model<IMongoFile>;
    const file = await File.findOne({
      trashedAt: null,
      file_id: fileId,
      user: adder,
      tenantId: project.tenantId ?? null,
      context: FileContext.message_attachment,
      $and: [
        ...(choice === 'search'
          ? [{ $or: [{ embedded: true }, { 'metadata.searchDestination': true }] }]
          : []),
        { $or: [{ expiredAt: null }, { expiredAt: { $gt: new Date() } }] },
      ],
    })
      .select(
        '_id file_id expiresAt temp_file_id bytes type text embedded metadata.searchDestination',
      )
      .lean();
    if (!file) {
      throw new Error('Project file unavailable');
    }
    const follows = choice === 'default';
    const mode = follows
      ? pickProjectFileMode(modesOf(file), getProjectDefaultFileMode(project))
      : choice;
    if (mode == null || (mode !== 'search' && !supportsMode[mode](file))) {
      throw projectFileRefusal.mode();
    }
    const fileLimits = limits?.files;
    if (fileLimits?.fileSizeLimit != null && file.bytes > mbToBytes(fileLimits.fileSizeLimit)) {
      throw projectFileRefusal.tooLarge();
    }
    if (
      fileLimits?.supportedMimeTypes != null &&
      !convertStringsToRegex(fileLimits.supportedMimeTypes).some((pattern) =>
        pattern.test(file.type ?? ''),
      )
    ) {
      throw projectFileRefusal.type();
    }
    /* A storage cap is checked against the files attached at this revision, and the attach
     * below only lands while the project is still at it, so concurrent attaches cannot pass
     * the cap together; one that lost the race reads the project again. */
    /* Every capped write carries the revision guard, an attach of an already attached file
     * included: if that file is removed and another added meanwhile, the revision moves and the
     * retry checks the storage again instead of adding the file back unchecked. */
    const capsStorage = fileLimits?.totalSizeLimit != null;
    if (capsStorage && !alreadyAttached) {
      const attached =
        refs.length === 0
          ? []
          : await File.find({ ...matchProjectFiles(refs), tenantId: project.tenantId ?? null })
              .select('bytes')
              .lean<{ bytes?: number }[]>();
      const used = attached.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0);
      if (used + file.bytes > mbToBytes(fileLimits.totalSizeLimit as number)) {
        throw projectFileRefusal.storage();
      }
    }

    const released = await File.updateOne(
      { _id: file._id, file_id: fileId, user: adder, tenantId: project.tenantId ?? null },
      {
        $unset: { expiresAt: '', temp_file_id: '' },
        ...(mode === 'search' &&
          !hasSearchDestination(file) && { $set: { 'metadata.searchDestination': true } }),
      },
      { timestamps: false },
    );
    if (released.matchedCount === 0) {
      throw new Error('Project file unavailable');
    }
    const restoreTemporaryHold = async (): Promise<void> => {
      const hold = {
        ...(file.expiresAt != null ? { expiresAt: file.expiresAt } : {}),
        ...(file.temp_file_id != null ? { temp_file_id: file.temp_file_id } : {}),
      };
      if (Object.keys(hold).length === 0) {
        return;
      }
      try {
        await File.updateOne({ _id: file._id, user: adder }, { $set: hold }, { timestamps: false });
      } catch (error) {
        logger.warn('[chatProject] Failed to restore temporary file hold', error);
      }
    };

    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    /** Only while the id still stands for the file of this adder. */
    const detach = () =>
      ChatProject.updateOne(
        {
          _id: project._id,
          user,
          file_ids: fileId,
          ...(adder === user
            ? { 'contributed.file_id': { $ne: fileId } }
            : { contributed: { $elemMatch: { file_id: fileId, user: adder } } }),
        },
        {
          $pull: {
            file_ids: fileId,
            contributed: { file_id: fileId },
            context_file_ids: fileId,
            read_file_ids: fileId,
            default_file_ids: fileId,
            file_summaries: { file_id: fileId },
          },
          $inc: { contextRevision: 1 },
        },
      );
    /** A file deleted between the release and the attach has already run its project
     *  cleanup, so the reference added after it would dangle; take it back out. */
    const dropIfFileDeleted = async (attached: IChatProject): Promise<IChatProject> => {
      if (await File.exists({ _id: file._id })) {
        return attached;
      }
      await detach();
      throw new Error('Project file unavailable');
    };
    try {
      /** A server from before `contributed` removes only the id. What it left behind would name
       *  the wrong person for this file. */
      if (!alreadyAttached && project.contributed?.some((ref) => ref.file_id === fileId)) {
        await ChatProject.updateOne(
          { _id: project._id, file_ids: { $ne: fileId } },
          { $pull: { contributed: { file_id: fileId } } },
        );
      }
      const updated = await ChatProject.findOneAndUpdate(
        {
          _id: project._id,
          user,
          file_ids: { $ne: fileId },
          [`file_ids.${maxFiles - 1}`]: { $exists: false },
          ...(capsStorage && { contextRevision: project.contextRevision ?? 0 }),
          ...(follows && { default_file_mode: project.default_file_mode ?? null }),
        },
        {
          $addToSet: {
            file_ids: fileId,
            ...(mode === 'context' ? { context_file_ids: fileId } : {}),
            ...(mode === 'read' ? { read_file_ids: fileId } : {}),
            ...(follows ? { default_file_ids: fileId } : {}),
          },
          ...(adder !== user && { $push: { contributed: { file_id: fileId, user: adder } } }),
          $inc: { contextRevision: 1 },
        },
        { returnDocument: 'after', runValidators: true },
      ).lean<IChatProject>();
      if (updated) {
        /** The project keeps the file for as long as it lives. Only an attach that won the slot
         *  holds it, so a refused one leaves the file's retention as it found it, and the file was
         *  admitted as not yet expired, so no sweep can claim it before this write. */
        try {
          await holdFiles(mongoose, [fileId], { user: adder, tenantId: project.tenantId }, {});
        } catch (error) {
          await detach();
          throw error;
        }
        return await dropIfFileDeleted(updated);
      }
      const current = await getOwnedChatProject(user, projectId);
      const heldBy =
        current && projectFileRefs(current).find((ref) => ref.file_id === fileId)?.user;
      if (heldBy === adder) {
        return current;
      }
      await restoreTemporaryHold();
      if (!current) {
        return null;
      }
      if (heldBy != null) {
        throw new Error('Project file unavailable');
      }
      const lostRace =
        (capsStorage && (current.contextRevision ?? 0) !== (project.contextRevision ?? 0)) ||
        (follows && current.default_file_mode !== project.default_file_mode);
      if (lostRace) {
        /* Each lost race means another attach or removal landed, and a project holds at most
         * maxFiles files, so maxFiles + 1 rounds outlast any burst of competing attaches;
         * the bound follows maxFiles rather than adding a setting of its own. */
        if (attempt > maxFiles) {
          throw new Error(CHAT_PROJECT_CONFLICT);
        }
        return await addChatProjectFile(
          user,
          projectId,
          fileId,
          limits,
          adder,
          choice,
          attempt + 1,
        );
      }
    } catch (error) {
      await restoreTemporaryHold();
      throw error;
    }
    throw new Error('Project file limit reached');
  }

  async function removeChatProjectFile(
    user: string,
    projectId: string,
    fileId: string,
  ): Promise<IChatProject | null> {
    if (!isValidObjectIdString(projectId)) {
      return null;
    }
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const project = await ChatProject.findOneAndUpdate(
      { _id: new mongoose.Types.ObjectId(projectId), user, file_ids: fileId },
      {
        $pull: {
          file_ids: fileId,
          contributed: { file_id: fileId },
          context_file_ids: fileId,
          read_file_ids: fileId,
          default_file_ids: fileId,
          file_summaries: { file_id: fileId },
        },
        $inc: { contextRevision: 1 },
      },
      { returnDocument: 'after' },
    ).lean<IChatProject>();
    return project ?? getOwnedChatProject(user, projectId);
  }

  /** 既定に従うファイルのモードを、形式ごとに決める。見つからないファイルは結果に入らない。 */
  async function resolveDefaultModes(
    project: IChatProject,
    refs: ProjectFileRef[],
    preferred: TChatProjectFileMode,
  ): Promise<Map<string, TChatProjectFileMode>> {
    const placed = new Map<string, TChatProjectFileMode>();
    if (refs.length === 0) {
      return placed;
    }
    const File = mongoose.models.File as Model<IMongoFile>;
    const files = await File.find({
      ...matchProjectFiles(refs),
      tenantId: project.tenantId ?? null,
      context: FileContext.message_attachment,
    })
      .select('_id file_id type text embedded metadata.searchDestination')
      .lean<(ModeCandidate & { _id: Types.ObjectId; file_id: string })[]>();
    const unindexed: Types.ObjectId[] = [];
    for (const file of files) {
      const mode = pickProjectFileMode(modesOf(file), preferred);
      if (mode == null) {
        continue;
      }
      placed.set(file.file_id, mode);
      if (mode === 'search' && !hasSearchDestination(file)) {
        unindexed.push(file._id);
      }
    }
    /* 索引への登録は、個別に「検索」へ切り替えたときと同じく、次に検索を使うターンで行う。 */
    if (unindexed.length > 0) {
      await File.updateMany(
        { _id: { $in: unindexed } },
        { $set: { 'metadata.searchDestination': true } },
        { timestamps: false },
      );
    }
    return placed;
  }

  /**
   * `placed` のファイルを既定に従わせて、決めたモードに移す。読んだときから変わっていれば何も書かずに
   * `null` を返す。
   */
  async function placeByDefault(
    project: IChatProject,
    placed: ReadonlyMap<string, TChatProjectFileMode>,
    defaultMode?: TChatProjectFileMode,
  ): Promise<IChatProject | null> {
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const merge = (ids: string[] | undefined, mode: TChatProjectFileMode): string[] => [
      ...(ids ?? []).filter((id) => !placed.has(id)),
      ...[...placed.keys()].filter((id) => placed.get(id) === mode),
    ];
    return await ChatProject.findOneAndUpdate(
      {
        _id: project._id,
        user: project.user,
        contextRevision: project.contextRevision ?? null,
        /* 従うファイルがないときの既定の変更は、`contextRevision` を進めない。 */
        default_file_mode: project.default_file_mode ?? null,
      },
      {
        $set: {
          ...(defaultMode && { default_file_mode: defaultMode }),
          ...(placed.size > 0 && {
            context_file_ids: merge(project.context_file_ids, 'context'),
            read_file_ids: merge(project.read_file_ids, 'read'),
            default_file_ids: [...new Set([...(project.default_file_ids ?? []), ...placed.keys()])],
          }),
        },
        /* モードが変わらなければ、指示を編集している人の保存と衝突させない。 */
        ...(placed.size > 0 && { $inc: { contextRevision: 1 } }),
      },
      { returnDocument: 'after', runValidators: true },
    ).lean<IChatProject>();
  }

  /** `write` が同時の変更に負けたら、プロジェクトを読み直してやり直す。 */
  async function retryOnChange(
    user: string,
    projectId: string,
    write: (project: IChatProject) => Promise<IChatProject | null>,
  ): Promise<IChatProject | null> {
    for (let attempt = 0; attempt < DEFAULT_MODE_ATTEMPTS; attempt++) {
      const project = await getOwnedChatProject(user, projectId);
      if (!project) {
        return null;
      }
      const updated = await write(project);
      if (updated) {
        return updated;
      }
    }
    throw new Error(CHAT_PROJECT_CONFLICT);
  }

  async function setChatProjectDefaultFileMode(
    user: string,
    projectId: string,
    mode: TChatProjectFileMode,
  ): Promise<IChatProject | null> {
    return await retryOnChange(user, projectId, async (project) => {
      const following = new Set(project.default_file_ids ?? []);
      const refs = projectFileRefs(project).filter((ref) => following.has(ref.file_id));
      return await placeByDefault(project, await resolveDefaultModes(project, refs, mode), mode);
    });
  }

  /** 個別に選んだファイルを、既定に従うように戻す。 */
  async function followDefaultMode(
    user: string,
    projectId: string,
    fileIds: string[],
  ): Promise<IChatProject | null> {
    const requested = new Set(fileIds);
    return await retryOnChange(user, projectId, async (project) => {
      const refs = projectFileRefs(project).filter((ref) => requested.has(ref.file_id));
      const placed = await resolveDefaultModes(project, refs, getProjectDefaultFileMode(project));
      if (placed.size !== requested.size) {
        throw new Error('Project file unavailable');
      }
      return await placeByDefault(project, placed);
    });
  }

  async function setChatProjectFileModes(
    user: string,
    projectId: string,
    fileIds: string[],
    mode: TChatProjectFileChoice,
  ): Promise<IChatProject | null> {
    if (mode === 'default') {
      return await followDefaultMode(user, projectId, fileIds);
    }
    const project = await getOwnedChatProject(user, projectId);
    if (!project) {
      return null;
    }
    const wanted = new Set(fileIds);
    const requested = projectFileRefs(project).filter((ref) => wanted.has(ref.file_id));
    if (requested.length !== wanted.size) {
      throw new Error('Project file unavailable');
    }
    const following = new Set(project.default_file_ids ?? []);
    const changing = requested.filter(
      ({ file_id }) => following.has(file_id) || getProjectFileMode(project, file_id) !== mode,
    );
    if (changing.length === 0) {
      return project;
    }

    const File = mongoose.models.File as Model<IMongoFile>;
    const files = await File.find({
      ...matchProjectFiles(changing),
      trashedAt: null,
      tenantId: project.tenantId ?? null,
      context: FileContext.message_attachment,
    })
      .select('_id type text embedded metadata.searchDestination')
      .lean<(ModeCandidate & { _id: Types.ObjectId })[]>();
    if (files.length !== changing.length) {
      throw new Error('Project file unavailable');
    }
    if (mode !== 'search') {
      if (!files.every(supportsMode[mode])) {
        throw projectFileRefusal.mode();
      }
    } else {
      const unindexed = files.filter((file) => !hasSearchDestination(file));
      if (!unindexed.every((file) => canProjectFileUseSearch(file))) {
        throw projectFileRefusal.mode();
      }
      /* 索引への登録は、次にファイル検索を使うターンで既存の遅延登録が行う。 */
      if (unindexed.length > 0) {
        await File.updateMany(
          { _id: { $in: unindexed.map((file) => file._id) } },
          { $set: { 'metadata.searchDestination': true } },
          { timestamps: false },
        );
      }
    }

    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const changingIds = changing.map((ref) => ref.file_id);
    const updated = await ChatProject.findOneAndUpdate(
      { _id: project._id, user, file_ids: { $all: changingIds } },
      {
        ...modeChange(mode, changingIds),
        $inc: { contextRevision: 1 },
      },
      { returnDocument: 'after' },
    ).lean<IChatProject>();
    if (updated) {
      return updated;
    }
    if (await getOwnedChatProject(user, projectId)) {
      throw new Error(CHAT_PROJECT_CONFLICT);
    }
    return null;
  }

  async function setChatProjectFileSummary(
    user: string,
    projectId: string,
    { file_id, text, status, at }: Omit<ProjectFileSummary, 'text'> & { text?: string },
    since?: Date,
  ): Promise<boolean> {
    if (!isValidObjectIdString(projectId)) {
      return false;
    }
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const project = { _id: new mongoose.Types.ObjectId(projectId), user, file_ids: file_id };
    const entry = { file_id, ...(since && { at: since }) };
    const update = () =>
      ChatProject.updateOne(
        { ...project, file_summaries: { $elemMatch: entry } },
        {
          $set: {
            'file_summaries.$[entry].status': status,
            'file_summaries.$[entry].at': at,
            ...(text !== undefined && { 'file_summaries.$[entry].text': text }),
          },
        },
        { arrayFilters: [{ 'entry.file_id': file_id }] },
      );
    if ((await update()).matchedCount > 0) {
      return true;
    }
    if (since) {
      return false;
    }
    const added = await ChatProject.updateOne(
      { ...project, 'file_summaries.file_id': { $ne: file_id } },
      { $push: { file_summaries: { file_id, text: text ?? '', status, at } } },
    );
    /** どちらにも当たらなければ、間に別の書き込みが要約を足したか、ファイルが外れたか。 */
    return added.matchedCount > 0 || (await update()).matchedCount > 0;
  }

  async function deleteChatProject(
    user: string,
    projectId: string,
  ): Promise<DeleteChatProjectResult> {
    if (!isValidObjectIdString(projectId)) {
      return { deletedCount: 0, modifiedCount: 0 };
    }

    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const project = await ChatProject.findOne({
      _id: new mongoose.Types.ObjectId(projectId),
      user,
    })
      .select('_id')
      .lean<Pick<IChatProject, '_id'>>();
    return project
      ? dropProjects(user, [String(project._id)])
      : { deletedCount: 0, modifiedCount: 0 };
  }

  async function deleteUserChatProjects(user: string): Promise<number> {
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const projects = await ChatProject.find({ user })
      .select('_id')
      .lean<Pick<IChatProject, '_id'>[]>();
    const ids = projects.map((project) => String(project._id));
    return ids.length > 0 ? (await dropProjects(user, ids)).deletedCount : 0;
  }

  /**
   * The grants go first, which ends everybody else's access, and the projects last, so a run that
   * stops halfway finds them again when it is repeated. Clearing once more afterwards catches a
   * share or a chat that landed in between; what that misses opens nothing.
   */
  async function dropProjects(
    user: string,
    projectIds: string[],
  ): Promise<DeleteChatProjectResult> {
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const _id = { $in: projectIds.map((id) => new mongoose.Types.ObjectId(id)) };
    const chatProjectId = { $in: projectIds };
    const clear = async (): Promise<number> => {
      await acl.deleteAclEntries({ resourceType: ResourceType.PROJECT, resourceId: _id });
      await unshareProjects(mongoose, projectIds);
      const own = await Conversation.updateMany(
        { user, chatProjectId },
        { $unset: { chatProjectId: '' } },
      );
      /** Members did nothing here, so their chats keep their place in the list. */
      await Conversation.updateMany(
        { chatProjectId },
        { $unset: { chatProjectId: '' } },
        { timestamps: false },
      );
      return own.modifiedCount ?? 0;
    };

    const modifiedCount = await clear();
    const { deletedCount } = await ChatProject.deleteMany({ _id, user });
    const late = await clear().catch((error) => {
      logger.warn('[chatProject] Failed to clear up after a deleted project', error);
      return 0;
    });
    return { deletedCount: deletedCount ?? 0, modifiedCount: modifiedCount + late };
  }

  async function getChatProjectUsers(projectId: string): Promise<string[]> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const users = await Conversation.distinct('user', { chatProjectId: projectId });
    return users.filter((user): user is string => typeof user === 'string');
  }

  async function releaseLostChats(
    user: string,
    { projectId, open }: LostChatsOptions = {},
  ): Promise<number> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    /**
     * Outside the tenant filter, which no index has: with it MongoDB loads every chat of the user,
     * without it only one index entry per project. A user id belongs to one tenant, and the
     * check and the update below stay inside it.
     */
    const filed = projectId
      ? [projectId]
      : await runAsSystem(async () => Conversation.distinct('chatProjectId', { user }));
    const known = new Set(open);
    const unknown = filed.filter((id): id is string => typeof id === 'string' && !known.has(id));
    const lost = await access.findLostProjects(user, unknown);
    if (lost.length === 0) {
      return 0;
    }
    await detachProjectChats(mongoose, user, lost);
    const result = await Conversation.updateMany(
      { user, chatProjectId: { $in: lost } },
      { $unset: { chatProjectId: '' } },
      { timestamps: false },
    );
    return result.modifiedCount ?? 0;
  }

  async function assignConversationToProject(
    user: string,
    conversationId: string,
    projectId: string | null,
  ): Promise<AssignConversationToProjectResult | null> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const conversation = await Conversation.findOne({ user, conversationId }).lean<IConversation>();
    if (!conversation) {
      return null;
    }

    const normalizedProjectId = projectId || null;
    if (normalizedProjectId) {
      const filing = await access.filterFilingProjects(user, [normalizedProjectId]);
      if (!filing.has(normalizedProjectId)) {
        throw new Error('Project not found');
      }
    }

    const previousProjectId = conversation.chatProjectId ?? null;
    if (previousProjectId !== normalizedProjectId) {
      await unshareProjectChat(mongoose, user, conversationId);
    }
    const update =
      normalizedProjectId == null
        ? { $unset: { chatProjectId: '' } }
        : { $set: { chatProjectId: normalizedProjectId } };
    const updatedConversation = await Conversation.findOneAndUpdate(
      { user, conversationId },
      update,
      { returnDocument: 'after' },
    ).lean<IConversation>();

    if (!updatedConversation) {
      return null;
    }

    const projectIds = new Set(
      [previousProjectId, normalizedProjectId].filter((id): id is string => Boolean(id)),
    );
    await Promise.all(
      [...projectIds].map((id) => refreshChatProjectStatsForUser(mongoose, user, id)),
    );

    return {
      conversation: updatedConversation,
      previousProjectId,
      projectId: normalizedProjectId,
    };
  }

  return {
    createChatProject,
    getOwnedChatProject,
    listChatProjects,
    updateChatProject,
    deleteChatProject,
    deleteUserChatProjects,
    getChatProjectUsers,
    releaseLostChats,
    addChatProjectFile,
    removeChatProjectFile,
    setChatProjectFileModes,
    setChatProjectDefaultFileMode,
    setChatProjectFileSummary,
    assignConversationToProject,
  };
}
