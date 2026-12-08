import { createEffect, createMemo, createSignal, For, on, Show } from "solid-js";
import { createVirtualizer } from "@tanstack/solid-virtual";
import { state } from "../lib/registry";
import { BlockView } from "./BlockView";

export function SessionView() {
  const sid = createMemo(() => state().selected);
  const stream = createMemo(() => (sid() ? state().streams[sid()!] : undefined));
  const meta = createMemo(() => state().sessions.find((s) => s.sessionId === sid()));

  const blocks = createMemo(() => stream()?.blocks ?? []);

  const [scrollEl, setScrollEl] = createSignal<HTMLElement>();
  // Solid assigns refs before insertion; defer so observers see a connected element.
  const onScrollRef = (el: HTMLElement) => {
    queueMicrotask(() => setScrollEl(el));
  };
  const [pinned, setPinned] = createSignal(true);

  const virt = createVirtualizer({
    get count() {
      return blocks().length;
    },
    getScrollElement: () => scrollEl() ?? null,
    estimateSize: () => 80,
    overscan: 8,
    getItemKey: (i) => blocks()[i]?.id ?? i,
  });

  // Keep pinned view glued to the tail as blocks stream in.
  createEffect(
    on(
      () => blocks().length,
      () => {
        if (pinned() && scrollEl()) {
          requestAnimationFrame(() => {
            const el = scrollEl();
            if (el && pinned()) el.scrollTop = el.scrollHeight;
          });
        }
      },
    ),
  );

  return (
    <main class="main">
      <Show when={stream()} fallback={<EmptyState listing={state().listing} />}>
        <div class="session-header">
          <div class="title">{meta()?.title || "(untitled session)"}</div>
          <div class="chips">
            <span class="chip">{meta()?.cwd}</span>
            <Show when={stream()?.model}>
              <span class="chip">{stream()!.model}</span>
            </Show>
            <Show when={stream()?.mode}>
              <span class="chip">{stream()!.mode}</span>
            </Show>
            <Show when={stream()?.usage}>
              <span class="chip usage" title={`context window ${stream()!.usage!.size}`}>
                {fmtTokens(stream()!.usage!.used)}
                <Show when={stream()!.usage!.cost}>
                  {" "}
                  · ${stream()!.usage!.cost!.amount.toFixed(4)}{" "}
                  {stream()!.usage!.cost!.currency}
                </Show>
              </span>
            </Show>
          </div>
        </div>
        <Show when={stream()?.status === "loading"}>
          <div class="banner">Replaying session history...</div>
        </Show>
        <Show when={stream()?.status === "error"}>
          <div class="banner error">{stream()?.error}</div>
        </Show>
        <Show when={(stream()?.trimmed ?? 0) > 0}>
          <div class="banner">
            {stream()!.trimmed} earlier entr{stream()!.trimmed === 1 ? "y" : "ies"} trimmed from memory
          </div>
        </Show>
        <div class="timeline-wrap">
          <div
            class="timeline-scroll"
            ref={onScrollRef}
            onScroll={(e) => {
              const el = e.currentTarget;
              const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
              setPinned(distance < 48);
            }}
          >
            <div
              style={{
                height: `${virt.getTotalSize()}px`,
                position: "relative",
                width: "100%",
              }}
            >
              <For each={virt.getVirtualItems()}>
                {(vi) => (
                  <div
                    data-index={vi.index}
                    ref={virt.measureElement}
                    class="block-row"
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      transform: `translateY(${vi.start}px)`,
                    }}
                  >
                    <BlockView block={blocks()[vi.index]} />
                  </div>
                )}
              </For>
            </div>
          </div>
        </div>
        <div class="footer">
          <button
            class="autoscroll"
            classList={{ on: pinned() }}
            onClick={() => {
              setPinned(true);
              const el = scrollEl();
              if (el) el.scrollTop = el.scrollHeight;
            }}
          >
            follow tail
          </button>
          <span>
            {blocks().length} block{blocks().length === 1 ? "" : "s"} · {stream()!.eventCount} events
          </span>
          <div class="spacer" />
          <span>{state().connStatus === "open" ? "connected" : state().connStatus}</span>
        </div>
      </Show>
    </main>
  );
}

function EmptyState(props: { listing: boolean }) {
  return (
    <div class="empty-state">
      <h2>{props.listing ? "Loading sessions..." : "Select a session"}</h2>
      <p>
        Pick a session from the sidebar to replay its history and (if the agent
        is idle) follow it live.
      </p>
    </div>
  );
}

function fmtTokens(n?: number) {
  if (n == null) return "";
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k tok` : `${n} tok`;
}
