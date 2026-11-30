// Links to Enclaus on X and GitHub (public repos only). Icons from the Phosphor sprite.
import { Icon } from "@/components/Icon";

export const X_URL = "https://x.com/EnclausPrivate";
export const GITHUB_URL = "https://github.com/enclaus";

export function SocialLinks({ footer = false }: { footer?: boolean }) {
  const Wrapper = footer ? "p" : "span";
  return (
    <Wrapper className={footer ? "social social--footer" : "social"}>
      <a className="social-link" href={X_URL} target="_blank" rel="noreferrer" aria-label="Enclaus on X"><Icon name="x-logo" size={16} /></a>
      <a className="social-link" href={GITHUB_URL} target="_blank" rel="noreferrer" aria-label="Enclaus on GitHub"><Icon name="github-logo" size={16} /></a>
    </Wrapper>
  );
}
