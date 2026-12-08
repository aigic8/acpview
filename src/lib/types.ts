// ACP (Agent Client Protocol) wire types, trimmed to what the viewer consumes.
// Spec: https://agentclientprotocol.com

export interface JsonRpcMessage {
  jsonrpc?: "2.0";
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface ContentBlockBase {
  type: string;
}

export interface TextBlock extends ContentBlockBase {
  type: "text";
  text: string;
}

export interface ImageBlock extends ContentBlockBase {
  type: "image";
  mimeType?: string;
  uri?: string;
  data?: string;
}

export interface AudioBlock extends ContentBlockBase {
  type: "audio";
  mimeType?: string;
  data?: string;
}

export interface ResourceLinkBlock extends ContentBlockBase {
  type: "resource_link";
  name: string;
  uri: string;
  description?: string;
}

export interface DiffBlock extends ContentBlockBase {
  type: "diff";
  path: string;
  oldText?: string | null;
  newText?: string | null;
  kind?: "edit" | "move" | "delete" | "create";
}

export type ContentBlock =
  | TextBlock
  | ImageBlock
  | AudioBlock
  | ResourceLinkBlock
  | DiffBlock
  | ContentBlockBase;

export type ToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "other";

export type ToolStatus = "pending" | "in_progress" | "completed" | "failed" | "rejected";

export interface PlanEntry {
  content: string;
  priority: "high" | "medium" | "low";
  status: "pending" | "in_progress" | "completed";
}

export type ToolCallContentItem =
  | { type: "content"; content: ContentBlock }
  | { type: "diff"; path: string; oldText?: string | null; newText?: string | null }
  | { type: "terminal"; terminalId: string }
  | ContentBlockBase;

export interface ToolCallUpdate {
  sessionId?: string;
  toolCallId: string;
  title?: string;
  kind?: ToolKind;
  status?: ToolStatus;
  content?: ToolCallContentItem[];
  locations?: { path: string; line?: number }[];
  rawInput?: unknown;
  rawOutput?: unknown;
}

export interface UsageUpdate {
  used: number;
  size: number;
  cost?: { amount: number; currency: string };
}

export interface ConfigOption {
  id: string;
  name: string;
  category?: string;
  type?: string;
  currentValue?: string;
}

// Loose shape for agent notifications; handlers cast to what they need.
export interface AgentUpdate {
  sessionUpdate: string;
  content?: ContentBlock;
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  entries?: PlanEntry[];
  used?: number;
  size?: number;
  cost?: { amount: number; currency: string };
  configOptions?: ConfigOption[];
  currentModeId?: string;
  availableCommands?: { name: string; description: string }[];
}

export interface SessionInfo {
  sessionId: string;
  cwd: string;
  title: string;
  updatedAt: string;
}

export interface InitializeResult {
  protocolVersion: number;
  agentCapabilities?: Record<string, unknown>;
  agentInfo?: { name?: string; version?: string };
}

export interface SessionNewResult {
  sessionId: string;
  modes?: { currentModeId?: string; availableModes?: { id: string; name: string }[] };
  configOptions?: ConfigOption[];
}
