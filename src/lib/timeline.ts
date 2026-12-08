// Converts ACP session/update notifications into display blocks.
// Blocks are bounded (ring) so a very long session cannot grow memory forever.

import type { AgentUpdate, ContentBlock, PlanEntry, ToolCallContentItem, UsageUpdate } from "./types";

export type BlockKind = "user" | "agent" | "thought" | "tool" | "plan" | "notice";

export interface Block {
  id: number;
  kind: BlockKind;
  parts: string[];
  // tool blocks
  toolCallId?: string;
  title?: string;
  toolKind?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: string;
  content?: ContentBlock[];
  // plan blocks
  entries?: PlanEntry[];
  // thought blocks: sealed once the agent starts answering
  done?: boolean;
}

export const MAX_BLOCKS = 2500;
export const MAX_PARTS = 512;
const MAX_TEXT_FIELD = 64 * 1024;

export interface StreamDraft {
  blocks: Block[];
  trimmed: number;
  usage?: UsageUpdate;
  model?: string;
  mode?: string;
  eventCount: number;
}

function capText(s: string): string {
  return s.length > MAX_TEXT_FIELD ? s.slice(0, MAX_TEXT_FIELD) + " …[truncated]" : s;
}

export function applyUpdateToDraft(draft: StreamDraft, update: AgentUpdate) {
  draft.eventCount++;
  switch (update.sessionUpdate) {
    case "user_message_chunk": {
      // A new user turn seals any still-open agent/thought blocks so the next
      // answer starts a fresh block instead of merging into an old turn.
      const blocks = draft.blocks;
      for (let i = blocks.length - 1; i >= 0 && i >= blocks.length - 12; i--) {
        if (blocks[i].kind === "agent" || blocks[i].kind === "thought") blocks[i].done = true;
      }
      appendChunkBlock(draft, "user", contentText(update.content));
      break;
    }
    case "agent_message_chunk": {
      appendChunkBlock(draft, "agent", contentText(update.content));
      break;
    }
    case "agent_thought_chunk": {
      appendChunkBlock(draft, "thought", contentText(update.content));
      break;
    }
    case "tool_call":
    case "tool_call_update": {
      applyTool(draft, update as AgentUpdate & { toolCallId: string });
      break;
    }
    case "plan": {
      applyPlan(draft, update.entries ?? []);
      break;
    }
    case "usage_update": {
      draft.usage = { used: update.used ?? 0, size: update.size ?? 0, cost: update.cost };
      break;
    }
    case "config_option_update": {
      const model = (update.configOptions ?? []).find(
        (o) => (o.category ?? o.id) === "model" || o.id === "model",
      );
      if (model?.currentValue) draft.model = model.currentValue;
      break;
    }
    case "current_mode_update": {
      draft.mode = update.currentModeId;
      break;
    }
    default:
      break;
  }
}

function contentText(c: ContentBlock | undefined): string {
  if (!c) return "";
  if (c.type === "text") return (c as { text?: string }).text ?? "";
  if (c.type === "image") {
    const img = c as { uri?: string; data?: string; mimeType?: string };
    return img.uri ? `[image ${img.uri}]` : "[image]";
  }
  if (c.type === "audio") return "[audio]";
  if (c.type === "resource_link") return `[link: ${(c as { name?: string }).name ?? ""}]`;
  return `[${c.type}]`;
}

function newBlock(draft: StreamDraft, kind: BlockKind): Block {
  const block: Block = { id: idCounter++, kind, parts: [] };
  draft.blocks.push(block);
  if (draft.blocks.length > MAX_BLOCKS) {
    draft.blocks.shift();
    draft.trimmed++;
  }
  return block;
}

let idCounter = 1;

/**
 * Merge a chunk into the matching trailing block. A user chunk always opens a
 * new user block and unseals thought/agent blocks; agent chunks merge into the
 * last agent block unless a user block came after it.
 */
function appendChunkBlock(draft: StreamDraft, kind: "user" | "agent" | "thought", text: string) {
  if (!text) return;
  const blocks = draft.blocks;
  const last = blocks[blocks.length - 1];
  const usable =
    last && last.kind === kind && (kind === "user" || !last.done)
      ? last
      : kind === "user"
        ? undefined
        : findTailBlock(blocks, kind);
  if (usable) {
    pushPart(usable, text);
    return;
  }
  const block = newBlock(draft, kind);
  pushPart(block, text);
  if (kind === "agent" && last?.kind === "thought") last.done = true;
}

function findTailBlock(blocks: Block[], kind: BlockKind): Block | undefined {
  for (let i = blocks.length - 1; i >= Math.max(0, blocks.length - 6); i--) {
    if (blocks[i].kind === kind) return blocks[i];
  }
  return undefined;
}

function pushPart(block: Block, text: string) {
  block.parts.push(text);
  if (block.parts.length > MAX_PARTS) {
    const merged = capText(block.parts.join(""));
    block.parts = [merged];
  }
}

function applyTool(draft: StreamDraft, update: AgentUpdate & { toolCallId: string }) {
  const blocks = draft.blocks;
  let block = blocks.find((b) => b.kind === "tool" && b.toolCallId === update.toolCallId);
  if (!block) {
    block = newBlock(draft, "tool");
    block.toolCallId = update.toolCallId;
  }
  if (update.sessionUpdate === "tool_call") {
    block.title = (update as { title?: string }).title ?? block.title;
    block.toolKind = (update as { kind?: string }).kind ?? block.toolKind;
    if ((update as { rawInput?: unknown }).rawInput !== undefined) {
      block.rawInput = safeCopy((update as { rawInput?: unknown }).rawInput);
    }
  } else {
    const u = update as {
      title?: string;
      status?: string;
      rawInput?: unknown;
      rawOutput?: unknown;
      content?: ToolCallContentItem[];
    };
    if (u.title) block.title = u.title;
    if (u.status) block.status = u.status;
    if (u.rawInput !== undefined) block.rawInput = safeCopy(u.rawInput);
    if (u.rawOutput !== undefined) block.rawOutput = capText(stringifyOutput(u.rawOutput));
    if (u.content?.length) {
      block.content ??= [];
      for (const item of u.content) {
        const cb = item.type === "content" ? (item as { content: ContentBlock }).content : asDiff(item);
        if (cb) block.content.push(cb);
      }
    }
  }
  if (!block.status) block.status = update.sessionUpdate === "tool_call" ? "pending" : "in_progress";
}

function asDiff(item: ToolCallContentItem): ContentBlock | null {
  if (item && (item as { type: string }).type === "diff") {
    const d = item as unknown as { path: string; oldText?: string | null; newText?: string | null };
    return { type: "diff", path: d.path, oldText: d.oldText, newText: d.newText };
  }
  if (item && (item as { type: string }).type === "text") return item as ContentBlock;
  return null;
}

function applyPlan(draft: StreamDraft, entries: PlanEntry[]) {
  const blocks = draft.blocks;
  const block =
    blocks.find((b) => b.kind === "plan") ?? newBlock(draft, "plan");
  block.entries = entries;
}

function stringifyOutput(v: unknown): string {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v, null, 2) ?? "";
  } catch {
    return String(v);
  }
}

function safeCopy(v: unknown): unknown {
  try {
    const s = JSON.stringify(v);
    return s && s.length <= 16 * 1024 ? JSON.parse(s) : { truncated: s?.slice(0, 16 * 1024) };
  } catch {
    return { value: String(v).slice(0, 1024) };
  }
}
