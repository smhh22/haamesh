import { createContext, useContext } from 'react';
import { useTranslation } from 'react-i18next';
import { useReadingStore } from '../../stores/readingStore';
import { OverflowMenu } from './OverflowMenu';

interface BookStatusActions {
  markStatus: (bookId: string, status: 'reading' | 'finished') => void;
}

/**
 * Lets a row or card set its book's status without threading a callback
 * through every list that renders it. Provided by the library root.
 */
export const BookStatusActionsContext = createContext<BookStatusActions | null>(null);

interface BookActionsMenuProps {
  /** The book whose status the menu can change; omitted where it should not. */
  bookId?: string;
  hasFile: boolean;
  downloading: boolean;
  disabled: boolean;
  onEdit: () => void;
  onRemove: () => void;
  onDownload: () => void;
  /** Set inside a group's search/flat view: files the book into a group (ADR-0025). */
  onAddToGroup?: () => void;
  /** Set for members of a group: membership only — the book itself stays. */
  onRemoveFromGroup?: () => void;
}

/**
 * Secondary row actions. The primary action (Read/Listen/Watch) is a visible
 * sibling button; destructive or secondary actions stay in this menu so every
 * line does not repeat three text links.
 */
export const BookActionsMenu = ({
  bookId,
  hasFile,
  downloading,
  disabled,
  onEdit,
  onRemove,
  onDownload,
  onAddToGroup,
  onRemoveFromGroup,
}: BookActionsMenuProps) => {
  const { t } = useTranslation();
  const status = useReadingStore((state) =>
    bookId ? (state.states[bookId]?.status ?? 'unread') : 'unread',
  );
  const statusActions = useContext(BookStatusActionsContext);
  const canMark = Boolean(bookId && statusActions);

  return (
    <OverflowMenu label={t('library.bookActions')} disabled={disabled}>
      {(close) => (
        <>
          {canMark && status !== 'finished' ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                close();
                statusActions?.markStatus(bookId as string, 'finished');
              }}
            >
              {t('library.markFinished')}
            </button>
          ) : null}
          {canMark && status === 'finished' ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                close();
                statusActions?.markStatus(bookId as string, 'reading');
              }}
            >
              {t('library.markReading')}
            </button>
          ) : null}
          {!hasFile ? (
            <button
              type="button"
              role="menuitem"
              disabled={downloading}
              onClick={() => {
                close();
                onDownload();
              }}
            >
              {downloading ? t('library.downloading') : t('library.download')}
            </button>
          ) : null}
          {onAddToGroup ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                close();
                onAddToGroup();
              }}
            >
              {t('library.groupAddTo')}
            </button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              close();
              onEdit();
            }}
          >
            {t('library.edit')}
          </button>
          {onRemoveFromGroup ? (
            <button
              type="button"
              role="menuitem"
              className="is-danger"
              onClick={() => {
                close();
                onRemoveFromGroup();
              }}
            >
              {t('library.groupRemoveBook')}
            </button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            className="is-danger"
            onClick={() => {
              close();
              onRemove();
            }}
          >
            {t('library.remove')}
          </button>
        </>
      )}
    </OverflowMenu>
  );
};
