import { cn } from '@librechat/client';
import type { TChatProjectFile } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';

/** 「必要なときに読む」ファイルの要約。エージェントがファイルを選ぶときに見るもの。 */
export default function ProjectSummary({ file }: { file: TChatProjectFile }) {
  const localize = useLocalize();
  const { summary, summaryStatus } = file;
  const failed = summaryStatus === 'failed';
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5 py-1.5 text-start text-xs">
      {summary ? (
        <span dir="auto" className="text-text-secondary line-clamp-2 wrap-anywhere">
          {summary}
        </span>
      ) : null}
      {summaryStatus === 'pending' || failed ? (
        <span className={cn(failed ? 'text-text-destructive' : 'text-text-tertiary')}>
          {localize(failed ? 'com_ui_project_summary_failed' : 'com_ui_project_summary_pending')}
        </span>
      ) : null}
      {!summary && summaryStatus !== 'pending' && !failed ? (
        <span className="text-text-tertiary">{localize('com_ui_project_summary_none')}</span>
      ) : null}
    </span>
  );
}
