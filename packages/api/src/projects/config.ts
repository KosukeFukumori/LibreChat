import type { TPublicChatProjectsConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import { getSummaryConfig } from './read/summary';

/**
 * 画面に渡す `projects` の設定。読み取りの上限と、要約に使うモデルや指示文は渡さず、
 * 要約を作れるかどうかと文字数だけを知らせる。
 */
export function getPublicProjectsConfig(
  config: Pick<AppConfig, 'projects'> | undefined,
): TPublicChatProjectsConfig | undefined {
  const projects = config?.projects;
  if (!projects?.files) {
    return projects;
  }
  const { read: _read, summary: _summary, ...files } = projects.files;
  const summary = getSummaryConfig(config);
  return {
    ...projects,
    files: { ...files, ...(summary && { summary: { maxLength: summary.maxLength } }) },
  };
}
