// The Enclaus mark, traced from the logo PNG (prototype/assets/brand/enclaus-mark.svg). Inherits text colour.
export function BrandMark({ className = "mark" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 473 523" aria-hidden="true">
      <path fill="currentColor" d="M0 0L154 156L2 310L2 521L438 521L321 402L166 401L201 313L309 312L158 159L470 158L313 0Z" />
    </svg>
  );
}
