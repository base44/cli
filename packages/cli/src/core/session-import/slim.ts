type Entry = Record<string, unknown>;

// What Base Code's parser reads from a session (apper session_import/parsers.py); the rest is dropped.
const CLAUDE_ENTRY_KEYS = [
  "type",
  "sessionId",
  "gitBranch",
  "cwd",
  "isMeta",
  "isSidechain",
  "isApiErrorMessage",
];
// Edit tools give the edited paths; Artifact publishes give the artifacts.
const TOOL_INPUT_KEYS = [
  "file_path",
  "notebook_path",
  "action",
  "asset",
  "type_url",
];
const PATCH_FILE_LINE = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): /;

const asRecord = (value: unknown): Entry =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Entry)
    : {};

const pick = (record: Entry, keys: string[]): Entry =>
  Object.fromEntries(
    keys.filter((k) => k in record).map((k) => [k, record[k]]),
  );

function slimClaudeBlock(value: unknown): Entry | undefined {
  const block = asRecord(value);
  if (block.type === "text" || block.type === "image") return block;
  if (block.type === "tool_use") {
    return {
      type: "tool_use",
      id: block.id,
      name: block.name,
      input: pick(asRecord(block.input), TOOL_INPUT_KEYS),
    };
  }
  return undefined; // tool_result, thinking: never imported
}

function slimClaude(entry: Entry): Entry {
  const message = asRecord(entry.message);
  const content = Array.isArray(message.content)
    ? message.content.flatMap((block) => slimClaudeBlock(block) ?? [])
    : message.content;
  return {
    ...pick(entry, CLAUDE_ENTRY_KEYS),
    message: { role: message.role, content },
  };
}

function patchText(payload: Entry): string {
  if (typeof payload.input === "string") return payload.input;
  try {
    const input = asRecord(JSON.parse(String(payload.arguments ?? "{}"))).input;
    return typeof input === "string" ? input : "";
  } catch {
    return "";
  }
}

function slimCodexItem(entry: Entry): Entry | undefined {
  const payload = asRecord(entry.payload);
  if (payload.type === "message") {
    return payload.role === "user" || payload.role === "assistant"
      ? entry
      : undefined;
  }
  if (payload.type !== "function_call" && payload.type !== "custom_tool_call")
    return undefined; // reasoning, tool output
  const call: Entry = {
    type: payload.type,
    name: payload.name,
    call_id: payload.call_id,
  };
  if (payload.name === "apply_patch") {
    call.input = patchText(payload)
      .split("\n")
      .filter((line) => PATCH_FILE_LINE.test(line))
      .join("\n");
  } else if (
    typeof payload.input === "string" &&
    payload.input.includes("open_in_codex")
  ) {
    call.input = payload.input;
  }
  return { type: entry.type, payload: call };
}

function slimEntry(entry: Entry): Entry | undefined {
  const { message } = entry;
  if (
    (entry.type === "user" || entry.type === "assistant") &&
    message &&
    typeof message === "object" &&
    !Array.isArray(message)
  ) {
    return slimClaude(entry);
  }
  if (entry.type === "session_meta") return entry;
  if (entry.type === "response_item") return slimCodexItem(entry);
  // Base Code reads the session id from any line.
  return typeof entry.sessionId === "string"
    ? { type: entry.type, sessionId: entry.sessionId }
    : undefined;
}

/**
 * The session with only what Base Code imports. Tool output, tool arguments
 * and thinking are most of a long session's size, and the import drops them.
 */
export function slimSession(session: Uint8Array): Uint8Array {
  const lines: string[] = [];
  for (const line of Buffer.from(session).toString("utf8").split("\n")) {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const slim = slimEntry(entry as Entry);
    if (slim) lines.push(JSON.stringify(slim));
  }
  return Buffer.from(lines.length ? `${lines.join("\n")}\n` : "");
}
