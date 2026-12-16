import type { ReactElement } from 'react';
import { ConfirmDialog } from './ConfirmDialog';

/** GIT-92: the exact warning shown before a local tag is deleted. */
export function tagDeleteMessage(name: string): string {
  return `Delete local tag ${name}? This does not delete the tag from remotes.`;
}

export interface DeleteTagDialogProps {
  open: boolean;
  name: string;
  onConfirm(): void;
  onCancel(): void;
}

/** Confirmation required for every tag deletion — never delete on hover alone. */
export function DeleteTagDialog({
  open,
  name,
  onConfirm,
  onCancel,
}: DeleteTagDialogProps): ReactElement | null {
  return (
    <ConfirmDialog
      open={open}
      danger
      title="Delete tag?"
      confirmLabel="Delete tag"
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      <p>{tagDeleteMessage(name)}</p>
    </ConfirmDialog>
  );
}

/**
 * The only path from a confirmed dialog to the host command. Keeping it as a
 * tiny injectable seam lets tests assert that confirmation actually calls
 * `deleteTag` with the requested path and name.
 */
export function performTagDelete(
  path: string,
  name: string,
  invoke: (path: string, name: string) => Promise<void>,
): Promise<void> {
  return invoke(path, name);
}
