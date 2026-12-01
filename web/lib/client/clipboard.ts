// Copy text to the clipboard from a click handler. In-app browsers (X, Telegram) and some embedded
// views refuse the Clipboard API; the old select-and-copy command still works in most of them, so
// it is the fallback. Returns whether the copy worked.
export async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const field = document.createElement("textarea");
    field.value = text;
    field.setAttribute("readonly", "");
    field.style.position = "fixed";
    field.style.opacity = "0";
    document.body.append(field);
    field.select();
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      field.remove();
    }
  }
}
