export function PageHead({ eyebrow, title, lead, right }: { eyebrow: string; title: string; lead?: string; right?: React.ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <span className="eyebrow">{eyebrow}</span>
        <h1 className="display">{title}</h1>
        {lead ? <p>{lead}</p> : null}
      </div>
      {right}
    </div>
  );
}

/** Honest empty or not-ready state, with the prototype's line icon. */
export function StateBox({ eyebrow, title, children }: { eyebrow: string; title: string; children?: React.ReactNode }) {
  return (
    <div className="state-box">
      <svg className="state-icon" viewBox="0 0 64 64" aria-hidden="true">
        <path d="M10 14H34L38 10H54V54H10Z" />
        <path className="faint" d="M18 26H46M18 34H40M18 42H30" strokeDasharray="2 4" />
        <path className="accent" d="M44 44m-8 0a8 8 0 1 1 16 0a8 8 0 1 1-16 0" />
      </svg>
      <span className="eyebrow">{eyebrow}</span>
      <h3 className="display">{title}</h3>
      {children}
    </div>
  );
}
