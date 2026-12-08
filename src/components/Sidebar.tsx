import { createMemo, createSignal, For } from "solid-js";
import { createVirtualizer } from "@tanstack/solid-virtual";
import { state, refreshSessions, selectSession } from "../lib/registry";

export function Sidebar() {
  const [query, setQuery] = createSignal("");
  const [listEl, setListEl] = createSignal<HTMLElement>();
  // Solid assigns refs before the node is inserted into the live document;
  // defer so observers see a connected element.
  const onListRef = (el: HTMLElement) => {
    queueMicrotask(() => setListEl(el));
  };

  const sessions = createMemo(() => {
    const q = query().trim().toLowerCase();
    const all = state().sessions;
    if (!q) return all;
    return all.filter(
      (s) => (s.title ?? "").toLowerCase().includes(q) || (s.cwd ?? "").toLowerCase().includes(q),
    );
  });

  const virt = createVirtualizer({
    get count() {
      return sessions().length;
    },
    getScrollElement: () => listEl() ?? null,
    estimateSize: () => 50,
    overscan: 10,
    getItemKey: (i) => sessions()[i]?.sessionId ?? i,
  });

  return (
    <aside class="sidebar">
      <div class="search">
        <input
          type="search"
          placeholder="Filter sessions..."
          value={query()}
          onInput={(e) => {
            setQuery(e.currentTarget.value);
            virt.scrollToOffset(0);
          }}
        />
      </div>
      <div class="list" ref={onListRef}>
        <div
          style={{
            height: `${virt.getTotalSize()}px`,
            position: "relative",
            width: "100%",
          }}
        >
          <For each={virt.getVirtualItems()}>
            {(vi) => {
              const s = () => sessions()[vi.index];
              return (
                <div
                  data-index={vi.index}
                  ref={virt.measureElement}
                  class="session-item"
                  classList={{ selected: state().selected === s().sessionId }}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${vi.start}px)`,
                  }}
                  onClick={() => selectSession(s().sessionId)}
                >
                  <div class="title">{s().title || "(untitled)"}</div>
                  <div class="meta">
                    <span>{baseName(s().cwd)}</span>
                    <span>{fmtDate(s().updatedAt)}</span>
                    <span>{s().sessionId}</span>
                  </div>
                </div>
              );
            }}
          </For>
        </div>
      </div>
      <div class="foot">
        <span>{sessions().length} session{sessions().length === 1 ? "" : "s"}</span>
        <button
          onClick={() => refreshSessions()}
          disabled={state().listing}
          style="padding:2px 8px;font-size:11px"
        >
          {state().listing ? "loading..." : "refresh"}
        </button>
      </div>
    </aside>
  );
}

function baseName(cwd?: string) {
  if (!cwd) return "";
  const parts = cwd.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || cwd;
}

function fmtDate(iso?: string) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const diff = Date.now() - d.getTime();
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
