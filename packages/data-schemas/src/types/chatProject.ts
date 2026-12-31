import type { TChatProjectFileMode, TChatProjectFileSummaryStatus } from 'librechat-data-provider';
import type { Document, Types } from 'mongoose';

/** A file a project refers to, named with the person whose library it is in: `file_id` is not
 *  unique on its own. */
export interface ProjectFileRef {
  file_id: string;
  user: string;
}

/** 「必要なときに読む」ファイルの一覧に、名前と並べて出す要約。 */
export interface ProjectFileSummary {
  file_id: string;
  /** 作り直しているあいだと失敗したあとは、前の要約が残る。 */
  text: string;
  status: TChatProjectFileSummaryStatus;
  /** 最後に状態が変わった時刻。作成を始めた側が、途中で書き換えられていないかの確認にも使う。 */
  at: Date;
}

export interface IChatProject {
  _id?: Types.ObjectId;
  name: string;
  description?: string;
  instructions?: string;
  /** Who last changed the instructions, and when. */
  instructionsBy?: string;
  instructionsAt?: Date;
  contextRevision?: number;
  file_ids?: string[];
  /** Who added a file, for those that are not the owner's. An entry counts only while its id is in
   *  `file_ids`; read both through `projectFileRefs`. */
  contributed?: ProjectFileRef[];
  /** `file_ids` のうち、全文・画像のまま毎回渡すもの。ここにないファイルは検索用。 */
  context_file_ids?: string[];
  /** `file_ids` のうち、名前と要約だけを毎回渡し、中身はエージェントが必要なときに読むもの。 */
  read_file_ids?: string[];
  /** `file_ids` のうち、`default_file_mode` に従うもの。従った結果のモードは、ほかのファイルと
   *  同じく `context_file_ids` と `read_file_ids` に入れておくので、使う側はここを見なくてよい。 */
  default_file_ids?: string[];
  /** 既定の渡し方。読むときは `getProjectDefaultFileMode` を通す。 */
  default_file_mode?: TChatProjectFileMode;
  /** `read_file_ids` のファイルの要約。モードを変えても、ファイルを外すまで残す。 */
  file_summaries?: ProjectFileSummary[];
  hasInstructions?: boolean;
  fileCount?: number;
  user: string;
  conversationCount: number;
  lastConversationAt?: Date | null;
  lastConversationId?: string | null;
  /** Soonest `expiredAt` among the owner's visible chats, or `null` when none expire. */
  nextConversationExpiryAt?: Date | null;
  /** Set when its deletion starts, after which it can no longer be handed over. */
  deletionStartedAt?: Date;
  createdAt?: Date;
  updatedAt?: Date;
  tenantId?: string;
  /** Per-user occupancy slot under `projects.maxProjectsPerUser`; absent when created uncapped. */
  slot?: number;
}

export interface IChatProjectDocument extends Omit<IChatProject, '_id'>, Document {}
