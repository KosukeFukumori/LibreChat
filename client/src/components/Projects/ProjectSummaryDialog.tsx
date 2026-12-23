import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MAX_PROJECT_FILE_SUMMARY_LENGTH } from 'librechat-data-provider';
import {
  Button,
  Spinner,
  OGDialog,
  Textarea,
  OGDialogClose,
  OGDialogTitle,
  OGDialogFooter,
  OGDialogHeader,
  useToastContext,
  OGDialogContent,
  OGDialogDescription,
} from '@librechat/client';
import type { TChatProjectFile, TPublicChatProjectsConfig } from 'librechat-data-provider';
import type { FormEvent, RefObject } from 'react';
import {
  useCreateProjectFileSummaryMutation,
  useUpdateProjectFileSummaryMutation,
} from '~/data-provider';
import { NotificationSeverity } from '~/common';
import { formatProjectCount } from './format';
import { restoreDialogFocus } from './focus';
import { useLocalize } from '~/hooks';

type Props = {
  file: TChatProjectFile;
  projectId: string;
  /** 小型モデルが設定されているときだけ渡される。なければ、作り直しのボタンを出さない。 */
  limits?: NonNullable<TPublicChatProjectsConfig['files']>['summary'];
  onClose: () => void;
  triggerRef: RefObject<HTMLElement | null>;
  fallbackTriggerRef: RefObject<HTMLElement | null>;
};

/** 要約を手で書き直すか、小型モデルに作り直させる。 */
export default function ProjectSummaryDialog({
  file,
  projectId,
  limits,
  onClose,
  triggerRef,
  fallbackTriggerRef,
}: Props) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const locale = i18n?.language || undefined;
  const id = useId();
  const { showToast } = useToastContext();
  const update = useUpdateProjectFileSummaryMutation();
  const create = useCreateProjectFileSummaryMutation();
  const [text, setText] = useState(file.summary ?? '');
  const limit = limits?.maxLength ?? MAX_PROJECT_FILE_SUMMARY_LENGTH;
  const isBusy = update.isLoading || create.isLoading;
  const isPending = file.summaryStatus === 'pending';
  const name = file.filename || localize('com_files_unnamed');

  const settle = {
    onSuccess: onClose,
    onError: () =>
      showToast({
        message: localize('com_ui_project_summary_error'),
        severity: NotificationSeverity.ERROR,
        showIcon: true,
      }),
  };
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!isBusy) {
      update.mutate({ projectId, file_id: file.file_id, summary: text.trim() }, settle);
    }
  };
  const keepOpen = (event: Event) => {
    if (isBusy) {
      event.preventDefault();
    }
  };

  return (
    <OGDialog
      open
      onOpenChange={(open) => {
        if (!open && !isBusy) onClose();
      }}
      triggerRef={triggerRef}
    >
      <OGDialogContent
        showCloseButton={false}
        className="w-11/12 max-w-lg"
        onEscapeKeyDown={keepOpen}
        onInteractOutside={keepOpen}
        onCloseAutoFocus={(event) =>
          restoreDialogFocus(event, { deleted: false, triggerRef, fallbackTriggerRef })
        }
        onClick={(event) => event.stopPropagation()}
      >
        <OGDialogHeader>
          <OGDialogTitle className="wrap-anywhere">
            {localize('com_ui_project_summary_title', { name })}
          </OGDialogTitle>
          <OGDialogDescription>{localize('com_ui_project_summary_help')}</OGDialogDescription>
        </OGDialogHeader>
        <form id={id} onSubmit={save} aria-busy={isBusy} className="flex flex-col gap-2 py-1">
          <Textarea
            rows={5}
            dir="auto"
            value={text}
            maxLength={limit}
            readOnly={isBusy}
            className="wrap-anywhere"
            aria-label={localize('com_ui_project_summary')}
            onChange={(event) => setText(event.target.value)}
          />
          <p className="text-text-tertiary text-end text-xs tabular-nums">
            {formatProjectCount(text.length, locale)} / {formatProjectCount(limit, locale)}
          </p>
        </form>
        <OGDialogFooter>
          {limits != null && (
            <Button
              type="button"
              variant="outline"
              className="sm:me-auto"
              disabled={isBusy || isPending}
              aria-busy={create.isLoading || undefined}
              onClick={() => create.mutate({ projectId, file_id: file.file_id }, settle)}
            >
              {create.isLoading && <Spinner size={16} className="size-4" aria-hidden="true" />}
              {localize(
                isPending ? 'com_ui_project_summary_pending' : 'com_ui_project_summary_create',
              )}
            </Button>
          )}
          <OGDialogClose asChild>
            <Button type="button" variant="outline" disabled={isBusy}>
              {localize('com_ui_cancel')}
            </Button>
          </OGDialogClose>
          <Button
            type="submit"
            form={id}
            variant="submit"
            disabled={isBusy}
            aria-busy={update.isLoading || undefined}
          >
            {update.isLoading && <Spinner size={16} className="size-4" aria-hidden="true" />}
            {localize('com_ui_save')}
          </Button>
        </OGDialogFooter>
      </OGDialogContent>
    </OGDialog>
  );
}
