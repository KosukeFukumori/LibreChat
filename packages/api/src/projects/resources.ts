import { createHash } from 'crypto';
import {
  FileContext,
  FileSources,
  canProjectFileUseContext,
  canProjectFileUseSearch,
  canProjectFileUseRead,
  estimateProjectFileTokens,
  getProjectFileMode,
} from 'librechat-data-provider';
import type {
  ProjectFileRecord,
  ProjectFileRef,
  ProjectFileSummary,
} from '@librechat/data-schemas';
import type { TFile, TChatProjectFile, TChatProjectFileMode } from 'librechat-data-provider';
export type { ProjectFileRecord } from '@librechat/data-schemas';

export type CanonicalProjectResource = {
  file_id: string;
  identity: string;
  version: string;
  /** 保存されているモード。`search` のファイルだけをファイル検索に渡す。未設定は `search`。 */
  mode?: TChatProjectFileMode;
} & ({ availability: 'ready'; file: TFile } | { availability: 'unavailable' });

/** Canonical lookup; metadata snapshots omit bodies, while active policy selects full records.
 *  `files` names each file with the person who added it and comes from a project the user was just
 *  let into (`projectFileRefs`), never from the request. */
export type GetProjectFiles = (options: {
  files: readonly ProjectFileRef[];
  tenantId?: string | null;
  includeContent?: boolean;
  /** 検索用の索引がないファイルも返す。「常に渡す」のファイルは索引を持たないことがある。 */
  includeUnindexed?: boolean;
}) => Promise<ReadonlyArray<ProjectFileRecord> | null>;

/** Project resources are restricted to unscoped message attachments of whoever added them.
 *  検索用（`search`）のファイルだけが索引の登録を必要とし、ほかのモードのファイルは索引を問わない。 */
export function getChatProjectFileAvailability(
  file:
    | {
        embedded?: boolean;
        metadata?: { searchDestination?: boolean };
        context?: string;
        expiredAt?: Date | number | string | null;
      }
    | null
    | undefined,
  mode: TChatProjectFileMode = 'search',
): 'ready' | 'unavailable' {
  if (
    !file ||
    (mode === 'search' && file.embedded !== true && file.metadata?.searchDestination !== true) ||
    file.context !== FileContext.message_attachment
  ) {
    return 'unavailable';
  }

  if (file.expiredAt != null) {
    const expiry =
      file.expiredAt instanceof Date ? file.expiredAt.getTime() : Number(file.expiredAt);
    if (!Number.isFinite(expiry) || expiry <= Date.now()) {
      return 'unavailable';
    }
  }

  return 'ready';
}

interface ProjectFilesLookup {
  /** The project's files, through `projectFileRefs`. */
  files: readonly ProjectFileRef[];
  /** `files` のうち、全文・画像のまま毎回渡すもの。モードの判定にだけ使う。未設定は空と同じ。 */
  context_file_ids?: readonly string[];
  /** `files` のうち、エージェントが必要なときに読むもの。モードの判定にだけ使う。 */
  read_file_ids?: readonly string[];
  /** `files` のうち、既定の渡し方に従うもの。画面に見せる一覧にだけ使う。 */
  default_file_ids?: readonly string[];
  tenantId?: string;
  getProjectFiles: GetProjectFiles;
}

async function loadProjectFiles({
  files,
  tenantId,
  getProjectFiles,
  includeContent = false,
}: ProjectFilesLookup & { includeContent?: boolean }): Promise<Map<string, ProjectFileRecord>> {
  if (files.length === 0) {
    return new Map();
  }
  const records = await getProjectFiles({
    files,
    tenantId,
    includeContent,
    includeUnindexed: true,
  });
  return new Map((records ?? []).map((file) => [file.file_id, file]));
}

function canonicalResourceVersion(
  file: ProjectFileRecord,
  identity: string,
  availability: 'ready' | 'unavailable',
  mode: TChatProjectFileMode,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        identity,
        file_id: file.file_id,
        availability,
        mode,
        embedded: file.embedded ?? null,
        searchDestination: file.metadata?.searchDestination ?? null,
        ...(file.metadata?.routingMimeType !== undefined
          ? { routingMimeType: file.metadata.routingMimeType }
          : {}),
        context: file.context ?? null,
        expiredAt: file.expiredAt?.toISOString() ?? null,
        createdAt: file.createdAt?.toISOString() ?? null,
        updatedAt: file.updatedAt?.toISOString() ?? null,
        previewRevision: file.previewRevision ?? null,
        status: file.status ?? null,
        bytes: file.bytes,
        filename: file.filename,
        type: file.type,
      }),
    )
    .digest('hex');
}

/** 検索用のファイルとしての正規の資源。`Array.prototype.map` へ直接渡せるよう引数は 1 つにしている。 */
export function toCanonicalProjectResource(file: ProjectFileRecord): CanonicalProjectResource {
  return toModeProjectResource(file, 'search');
}

function toModeProjectResource(
  file: ProjectFileRecord,
  mode: TChatProjectFileMode,
): CanonicalProjectResource {
  if (file._id == null) {
    throw new Error('Project file identity unavailable');
  }
  const identity = file._id.toString();
  const availability = getChatProjectFileAvailability(file, mode);
  const version = canonicalResourceVersion(file, identity, availability, mode);
  if (availability === 'ready') {
    return {
      file_id: file.file_id,
      identity,
      availability,
      version,
      mode,
      file: toRuntimeFile(file),
    };
  }
  return { file_id: file.file_id, identity, availability, version, mode };
}

export async function resolveChatProjectResources(
  params: ProjectFilesLookup,
): Promise<CanonicalProjectResource[]> {
  const byId = await loadProjectFiles(params);
  return params.files.map(({ file_id }) => {
    const mode = getProjectFileMode(params, file_id);
    const file = byId.get(file_id);
    return file == null
      ? { file_id, identity: 'missing', availability: 'unavailable', version: 'missing', mode }
      : toModeProjectResource(file, mode);
  });
}

/** Full records of the project's usable files, for the active content policy. */
export async function resolveChatProjectPolicyFiles(
  params: ProjectFilesLookup,
): Promise<ProjectFileRecord[]> {
  const byId = await loadProjectFiles({ ...params, includeContent: true });
  return params.files
    .map(({ file_id }) => byId.get(file_id))
    .filter(
      (file): file is ProjectFileRecord =>
        file != null &&
        getChatProjectFileAvailability(file, getProjectFileMode(params, file.file_id)) === 'ready',
    );
}

/**
 * The stored file a project refers to as `fileId`, with its text, or `null` when the project does
 * not refer to it or its file is gone. Nothing outside the project is looked up.
 */
export async function findChatProjectFile({
  fileId,
  ...params
}: ProjectFilesLookup & { fileId: string }): Promise<ProjectFileRecord | null> {
  const files = params.files.filter((ref) => ref.file_id === fileId);
  const [file] = await resolveChatProjectPolicyFiles({ ...params, files });
  return file ?? null;
}

type RuntimeFileSource = {
  file_id: string;
  filename: string;
  filepath: string;
  object: 'file';
  type: string;
  bytes: number;
  usage: number;
  user: string | { toString(): string };
  tenantId?: string;
  embedded?: boolean;
  metadata?: { searchDestination?: boolean; routingMimeType?: string };
  source?: string;
  storageKey?: string;
  storageRegion?: string;
};

const storageSources = new Set<string>(Object.values(FileSources));

function isStorageSource(value: string): value is FileSources {
  return storageSources.has(value);
}

export function toRuntimeFile(file: RuntimeFileSource): TFile {
  const source = file.source;
  if (source != null && !isStorageSource(source)) {
    throw new Error('Invalid project file storage source');
  }
  return {
    file_id: file.file_id,
    filename: file.filename,
    filepath: file.filepath,
    object: file.object,
    type: file.type,
    bytes: file.bytes,
    usage: file.usage,
    embedded: file.embedded === true,
    ...(file.metadata?.searchDestination !== undefined ||
    file.metadata?.routingMimeType !== undefined
      ? {
          metadata: {
            ...(file.metadata.searchDestination !== undefined
              ? { searchDestination: file.metadata.searchDestination }
              : {}),
            ...(file.metadata.routingMimeType !== undefined
              ? { routingMimeType: file.metadata.routingMimeType }
              : {}),
          },
        }
      : {}),
    ...(source != null ? { source } : {}),
    ...(file.storageKey != null ? { storageKey: file.storageKey } : {}),
    ...(file.storageRegion != null ? { storageRegion: file.storageRegion } : {}),
    context: FileContext.message_attachment,
    user: typeof file.user === 'string' ? file.user : file.user.toString(),
    ...(file.tenantId != null ? { tenantId: file.tenantId } : {}),
  };
}

/**
 * Resolve resources for Agent runtime file search. Only currently eligible canonical files in
 * `search` mode are returned, deduplicated and with extracted text omitted; `context` files reach
 * the model whole through the project context message, and `read` files through a tool. Callers must still intersect
 * these files with the selected Agent's already-enabled file-search capability.
 */
export async function resolveChatProjectFiles(
  params: ProjectFilesLookup & { resources?: readonly CanonicalProjectResource[] },
): Promise<TFile[]> {
  const resources = params.resources ?? (await resolveChatProjectResources(params));
  const files: TFile[] = [];
  for (const resource of resources) {
    if (resource.availability === 'ready' && (resource.mode ?? 'search') === 'search') {
      files.push(resource.file);
    }
  }
  return files;
}

/**
 * Build the HTTP-safe project file view. Unlike runtime resolution, this retains an unavailable
 * placeholder for every stored ID so deleted, expired, or otherwise ineligible references are
 * visible without disclosing another owner's metadata.
 */
export async function listChatProjectFileViews({
  summaries,
  ...params
}: ProjectFilesLookup & { summaries?: readonly ProjectFileSummary[] }): Promise<
  TChatProjectFile[]
> {
  const byId = await loadProjectFiles(params);
  const following = new Set(params.default_file_ids);
  const summaryOf = new Map(summaries?.map((summary) => [summary.file_id, summary]));
  return params.files.map(({ file_id }) => {
    const file = byId.get(file_id);
    let createdAt: string | undefined;
    if (file?.createdAt instanceof Date) {
      createdAt = file.createdAt.toISOString();
    } else if (typeof file?.createdAt === 'string') {
      createdAt = file.createdAt;
    }
    const mode = getProjectFileMode(params, file_id);
    const summary = summaryOf.get(file_id);
    return {
      file_id,
      ...(file
        ? {
            ...(typeof file.filename === 'string' ? { filename: file.filename } : {}),
            ...(typeof file.type === 'string' ? { type: file.type } : {}),
            ...(typeof file.bytes === 'number' ? { bytes: file.bytes } : {}),
            ...(createdAt != null ? { createdAt } : {}),
          }
        : {}),
      availability: getChatProjectFileAvailability(file, mode),
      mode,
      ...(following.has(file_id) && { followsDefault: true }),
      ...(file ? getProjectFileModeOptions(file) : { modes: [] }),
      ...(file && summary ? toSummaryView(summary) : {}),
    };
  });
}

/** 作成中のまま動きがなければ、サーバーの再起動などで途切れたとみなす時間。 */
const SUMMARY_STALE_MS = 15 * 60 * 1000;

/** 画面に渡す要約の形。途切れた作成は失敗として見せ、作り直せるようにする。 */
export function toSummaryView({
  text,
  status,
  at,
}: Pick<ProjectFileSummary, 'text' | 'status' | 'at'>): Pick<
  TChatProjectFile,
  'summary' | 'summaryStatus'
> {
  const stale = status === 'pending' && Date.now() - new Date(at).getTime() > SUMMARY_STALE_MS;
  return { summary: text, summaryStatus: stale ? 'failed' : status };
}

/**
 * ファイルが選べるモードと、「常に渡す」にしたときの概算トークン数。
 * 検索は、索引に登録済みか、登録できる形式なら選べる。
 */
export function getProjectFileModeOptions(
  file: Pick<ProjectFileRecord, 'type' | 'bytes' | 'textLength' | 'text' | 'embedded'> & {
    metadata?: { searchDestination?: boolean };
  },
): { modes: TChatProjectFileMode[]; contextTokens?: number } {
  const shape = {
    type: file.type,
    bytes: file.bytes,
    textLength: file.textLength ?? file.text?.length ?? 0,
  };
  const modes: TChatProjectFileMode[] = [];
  const context = canProjectFileUseContext(shape);
  if (context) {
    modes.push('context');
  }
  if (canProjectFileUseRead(shape)) {
    modes.push('read');
  }
  if (
    file.embedded === true ||
    file.metadata?.searchDestination === true ||
    canProjectFileUseSearch(shape)
  ) {
    modes.push('search');
  }
  return context ? { modes, contextTokens: estimateProjectFileTokens(shape) } : { modes };
}
