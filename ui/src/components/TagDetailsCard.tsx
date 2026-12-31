import type { CSSProperties, ReactElement } from 'react';
import type { TagDetails } from '../types';

export interface TagDetailsCardProps {
  details: TagDetails;
  /** Optional delete shortcut; the action itself is always confirmed in App. */
  onDelete?(name: string): void;
}

const TITLE_STYLE: CSSProperties = {
  margin: '0 0 8px',
  fontSize: '0.8462rem',
  letterSpacing: 0.6,
  textTransform: 'uppercase',
  color: 'var(--text-muted, #8b949e)',
};

/**
 * GIT-92: the annotated-tag banner/card shown in the Inspector. Rendered as a
 * standalone component so the tagger, date and full multi-line message can be
 * asserted from server-rendered markup (there is no DOM runner here).
 */
export function TagDetailsCard({ details, onDelete }: TagDetailsCardProps): ReactElement {
  return (
    <section
      className={`tag-details-card${details.isAnnotated ? ' tag-details-card--annotated' : ''}`}
      data-tag-name={details.name}
      style={{
        border: '1px solid var(--border, #30363d)',
        borderRadius: 6,
        padding: '10px 12px',
        background: 'var(--bg-row, #161b22)',
        marginBottom: 18,
      }}
    >
      <h3 style={TITLE_STYLE}>
        {details.isAnnotated ? 'Annotated Tag Details' : 'Lightweight Tag'}
      </h3>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span className="tag-details-name" style={{ fontSize: '1rem', fontWeight: 600 }}>
          ◆ {details.name}
        </span>
        {details.isAnnotated && (
          <span className="ref-badge" title="Annotated tag">annotated</span>
        )}
        {onDelete && (
          <button
            type="button"
            className="btn btn--danger btn--small tag-details-delete"
            aria-label={`Delete tag ${details.name}`}
            title="Delete this local tag"
            onClick={() => onDelete(details.name)}
            style={{ marginLeft: 'auto' }}
          >
            Delete tag
          </button>
        )}
      </div>
      <dl
        className="tag-details-meta"
        style={{
          display: 'grid',
          gridTemplateColumns: 'max-content 1fr',
          gap: '6px 14px',
          margin: '10px 0 0',
          fontSize: '0.9231rem',
        }}
      >
        <dt style={{ color: 'var(--text-muted, #8b949e)' }}>Target</dt>
        <dd style={{ margin: 0 }}>
          <code style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: '0.8462rem' }}>
            {details.targetOid}
          </code>
        </dd>
        {details.isAnnotated && (
          <>
            <dt style={{ color: 'var(--text-muted, #8b949e)' }}>Tagger</dt>
            <dd className="tag-details-tagger" style={{ margin: 0 }}>
              {details.taggerName || '—'}{' '}
              <span style={{ color: 'var(--text-faint, #6e7681)' }}>
                &lt;{details.taggerEmail || '—'}&gt;
              </span>
            </dd>
            <dt style={{ color: 'var(--text-muted, #8b949e)' }}>Date</dt>
            <dd className="tag-details-date" style={{ margin: 0 }}>
              {details.taggerDate || '—'}
            </dd>
          </>
        )}
      </dl>
      {details.isAnnotated ? (
        <div className="tag-details-message" style={{ marginTop: 12 }}>
          <h4 style={{ ...TITLE_STYLE, marginBottom: 4 }}>Message</h4>
          <pre
            className="tag-details-body"
            style={{
              margin: 0,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              fontFamily: 'var(--font-ui, system-ui, sans-serif)',
              fontSize: '0.9231rem',
              lineHeight: 1.5,
            }}
          >
            {details.message || '(no message)'}
          </pre>
        </div>
      ) : (
        <p style={{ margin: '10px 0 0', fontSize: '0.9231rem', color: 'var(--text-muted, #8b949e)' }}>
          Lightweight tags point straight at this object and have no tagger or message.
        </p>
      )}
    </section>
  );
}

export default TagDetailsCard;
