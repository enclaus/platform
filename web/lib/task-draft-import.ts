// Reads a sealed-task draft (the arguments for the enclaus_post_task MCP tool, as the Enclaus Aeon
// pack's enclaus-prove prints them) into post-form values. It runs only in the browser, on text the
// requester pasted or a file they picked: a draft names a live contract and what breaks it, so it
// is never put in a link (server logs, history and chat previews would keep it).
//
// Pure and forgiving: every field is checked on its own. A field that is missing or malformed is
// left out and listed in `skipped`, so the form keeps its own value there; only a draft without a
// usable deployed-contract address is refused outright.

/** Longest text accepted: a draft is well under 2 KB, so anything far bigger is not one. */
const MAX_DRAFT_CHARS = 20_000;
const MAX_BOUNTY_USDG = 50;
const ATTEMPTS = [1, 2, 3, 5, 10];
const DEADLINES = [72, 168];
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** A no-argument view such as owner(): the shape the form's getter, lhs and rhs fields take. */
const VIEW_CALL = /^[A-Za-z_][A-Za-z0-9_]*\(\)$/;
/** A view signature with arguments, as the "Any view" measure takes it, e.g. balanceOf(address). */
const VIEW_SIGNATURE = /^[A-Za-z_][A-Za-z0-9_]*\([A-Za-z0-9_,[\] ]*\)$/;
const WHOLE_NUMBER = /^\d{1,78}$/;

export type DraftTemplate = "target-loses" | "role-taken" | "invariant";

export interface ImportedDraft {
  address: string;
  template?: DraftTemplate;
  getter?: string;
  lhs?: string;
  op?: ">=" | "<=" | "==";
  rhs?: string;
  measure?: { kind: "eth" } | { kind: "erc20"; token: string } | { kind: "view"; address: string; signature: string; args: string[] };
  minDrop?: string;
  bounty?: string;
  maxAttempts?: number;
  deadlineHours?: number;
  summary?: string;
}

export type DraftImport = { ok: true; draft: ImportedDraft; skipped: string[] } | { ok: false; error: string };

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" ? value.trim() : typeof value === "number" && Number.isFinite(value) ? String(value) : undefined);

/** The JSON object in the pasted text: the whole text, or the outermost {…} (a Markdown fence or report around it is fine). */
function findObject(raw: string): Json | null {
  const attempts = [raw.trim()];
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start !== -1 && end > start) attempts.push(raw.slice(start, end + 1));
  for (const candidate of attempts) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isObject(parsed)) return parsed;
    } catch {
      // not JSON as a whole: try the next shape
    }
  }
  return null;
}

export function parseTaskDraft(raw: string): DraftImport {
  if (raw.length > MAX_DRAFT_CHARS) return { ok: false, error: "That is too long to be a task draft." };
  const found = findObject(raw);
  if (!found) return { ok: false, error: "No draft found: paste the JSON block from the report, or pick the saved .json file." };
  // The bare arguments, the report's { tool, args } wrapper, or enclaus-prove --json output.
  const args = isObject(found.args) ? found.args : found;
  const contract = isObject(args.deployedContract) ? args.deployedContract : null;
  const address = text(contract?.address);
  if (!address || !ADDRESS.test(address)) {
    return { ok: false, error: "This draft has no deployed contract address. Only deployed-contract drafts can be imported." };
  }

  const draft: ImportedDraft = { address };
  const skipped: string[] = [];
  const condition = isObject(args.condition) ? args.condition : null;
  const template = text(condition?.template);
  if (template === "role-taken" || template === "invariant" || template === "target-loses") {
    draft.template = template;
  } else {
    skipped.push(template === "funds-leave" ? "condition (funds-leave is for unreleased source only)" : "condition");
  }

  if (condition && draft.template === "role-taken") {
    const getter = text(condition.getter);
    if (getter && VIEW_CALL.test(getter)) draft.getter = getter;
    else skipped.push("getter");
  }
  if (condition && draft.template === "invariant") {
    for (const side of ["lhs", "rhs"] as const) {
      const value = text(condition[side]);
      if (value && (VIEW_CALL.test(value) || WHOLE_NUMBER.test(value))) draft[side] = value;
      else skipped.push(side);
    }
    const op = text(condition.op);
    if (op === ">=" || op === "<=" || op === "==") draft.op = op;
    else skipped.push("op");
  }
  if (condition && draft.template === "target-loses") {
    const measure = isObject(condition.measure) ? condition.measure : null;
    const kind = text(measure?.kind);
    const token = text(measure?.token);
    const viewAddress = text(measure?.address);
    const signature = text(measure?.signature);
    const viewArgs = Array.isArray(measure?.args) ? measure.args.map((arg) => text(arg) ?? "") : [];
    if (kind === "eth") draft.measure = { kind: "eth" };
    else if (kind === "erc20" && token && ADDRESS.test(token)) draft.measure = { kind: "erc20", token };
    else if (kind === "view" && viewAddress && ADDRESS.test(viewAddress) && signature && VIEW_SIGNATURE.test(signature) && viewArgs.every((arg) => /^[0-9A-Za-z_x-]{1,80}$/.test(arg))) {
      draft.measure = { kind: "view", address: viewAddress, signature, args: viewArgs };
    } else skipped.push("what the target holds");
    const minDrop = text(condition.minDrop);
    if (minDrop === undefined) draft.minDrop = "1";
    else if (/^[1-9]\d{0,77}$/.test(minDrop)) draft.minDrop = minDrop;
    else skipped.push("smallest drop");
  }

  const bounty = text(args.bountyUsdg);
  if (bounty !== undefined) {
    if (/^\d+(\.\d{1,6})?$/.test(bounty) && Number(bounty) > 0 && Number(bounty) <= MAX_BOUNTY_USDG) draft.bounty = bounty;
    else skipped.push("bounty");
  }
  const attempts = Number(args.maxAttempts);
  if (args.maxAttempts !== undefined) {
    if (ATTEMPTS.includes(attempts)) draft.maxAttempts = attempts;
    else skipped.push("attempts");
  }
  const deadline = Number(args.deadlineHours);
  if (args.deadlineHours !== undefined) {
    if (DEADLINES.includes(deadline)) draft.deadlineHours = deadline;
    else skipped.push("deadline");
  }
  const summary = text(args.summary);
  if (summary !== undefined) {
    if (/^[^<>]{3,280}$/.test(summary)) draft.summary = summary;
    else skipped.push("summary");
  }
  return { ok: true, draft, skipped };
}
