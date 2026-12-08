import { createMemo, For, Show, type Component } from "solid-js";
import type { Block } from "../lib/timeline";
import type { ContentBlock, DiffBlock } from "../lib/types";
import { renderMarkdown } from "../lib/markdown";

export const BlockView: Component<{ block: Block }> = (props) => {
  return (
    <Show
      when={props.block.kind !== "user"}
      fallback={<div class="msg user">{join(props.block)}</div>}
    >
      <Switch1 block={props.block} />
    </Show>
  );
};

function Switch1(props: { block: Block }) {
  const b = () => props.block;
  return (
    <Show
      when={b().kind === "agent"}
      fallback={
        <Show
          when={b().kind === "thought"}
          fallback={
            <Show when={b().kind === "tool"} fallback={<PlanBlock block={b()} />}>
              <ToolBlock block={b()} />
            </Show>
          }
        >
          <ThoughtBlock block={b()} />
        </Show>
      }
    >
      <div class="md" innerHTML={mdHtml(b())} />
    </Show>
  );
}

function join(block: Block) {
  return block.parts.join("");
}

function mdHtml(block: Block) {
  return renderMarkdown(join(block));
}

const ThoughtBlock: Component<{ block: Block }> = (props) => (
  <details class="thought" open={props.block.done ? undefined : true}>
    <summary>Thinking</summary>
    <div class="body" innerHTML={mdHtml(props.block)} />
  </details>
);

const PlanBlock: Component<{ block: Block }> = (props) => (
  <div class="plan">
    <div>
      <span class="pill plan">Plan</span>
    </div>
    <For each={props.block.entries ?? []}>
      {(entry) => (
        <div class={`entry ${entry.status}`}>
          <span class="mark">
            {entry.status === "completed" ? "●" : entry.status === "in_progress" ? "◐" : "○"}
          </span>
          <span>{entry.content}</span>
        </div>
      )}
    </For>
  </div>
);

const ToolBlock: Component<{ block: Block }> = (props) => {
  const input = createMemo(() => {
    const raw = props.block.rawInput;
    if (raw == null) return "";
    try {
      return JSON.stringify(raw, null, 2);
    } catch {
      return String(raw);
    }
  });
  return (
    <details class="tool">
      <summary>
        <span class="pill tool">{props.block.toolKind ?? "tool"}</span>
        <span class="tool-title">{props.block.title ?? props.block.toolCallId}</span>
        <span class={`status ${props.block.status ?? "pending"}`}>{props.block.status ?? "pending"}</span>
      </summary>
      <div class="tool-body">
        <Show when={input()}>
          <div class="kv">Input</div>
          <pre>{input()}</pre>
        </Show>
        <For each={props.block.content ?? []}>
          {(item) => <ContentItem content={item} />}
        </For>
        <Show when={props.block.rawOutput}>
          <div class="kv">Output</div>
          <pre>{props.block.rawOutput}</pre>
        </Show>
      </div>
    </details>
  );
};

const ContentItem: Component<{ content: ContentBlock }> = (props) => {
  const c = props.content;
  return (
    <Show
      when={c.type === "diff"}
      fallback={
        <Show
          when={c.type === "text"}
          fallback={<div class="kv">[{c.type}]</div>}
        >
          <div class="md" innerHTML={renderMarkdown((c as { text?: string }).text ?? "")} />
        </Show>
      }
    >
      <DiffView diff={c as unknown as DiffBlock} />
    </Show>
  );
};

const DiffView: Component<{ diff: DiffBlock }> = (props) => {
  const rows = createMemo(() => {
    const d = props.diff;
    const oldLines = (d.oldText ?? "").length ? (d.oldText ?? "").split("\n") : [];
    const newLines = (d.newText ?? "").length ? (d.newText ?? "").split("\n") : [];
    const out: { no: number | null; text: string; cls: "add" | "del" | "ctx" }[] = [];
    let i = 0;
    let j = 0;
    let no = 0;
    while (i < oldLines.length || j < newLines.length) {
      const o = oldLines[i];
      const n = newLines[j];
      if (o !== undefined && n !== undefined && o === n) {
        out.push({ no: ++no, text: o, cls: "ctx" });
        i++;
        j++;
      } else {
        if (o !== undefined) {
          out.push({ no: null, text: o, cls: "del" });
          i++;
        }
        if (n !== undefined) {
          out.push({ no: ++no, text: n, cls: "add" });
          j++;
        }
      }
      if (out.length > 2000) break;
    }
    return out;
  });
  return (
    <div class="diff">
      <div class="diff-path">{props.diff.path}</div>
      <table>
        <tbody>
          <For each={rows()}>
            {(r) => (
              <tr class={r.cls}>
                <td class="line-no">{r.no ?? ""}</td>
                <td class="line-code">{r.text}</td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </div>
  );
};
