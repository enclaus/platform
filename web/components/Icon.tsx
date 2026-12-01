// SVG icons from the sprite (public/assets/icons.svg, Phosphor Icons, built by scripts/build-icons.mjs).
// Never use typed characters as icons.
export type IconName = "x" | "check" | "arrow-right" | "plus" | "minus" | "question" | "flow" | "coin" | "users" | "doc" | "copy" | "lock" | "eye-slash" | "x-logo" | "github-logo";

export function Icon({ name, size = 14 }: { name: IconName; size?: 14 | 16 | 20 }) {
  const sizeClass = size === 14 ? "" : ` icon--${size}`;
  return (
    <svg className={`icon${sizeClass}`} aria-hidden="true">
      <use href={`/assets/icons.svg#${name}`} />
    </svg>
  );
}
