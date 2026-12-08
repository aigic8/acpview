import { createEffect, createSignal, onMount } from "solid-js";
import { init, refreshSessions, setSource, state } from "../lib/registry";
import { Sidebar } from "./Sidebar";
import { SessionView } from "./SessionView";

const STATUS_TEXT: Record<string, string> = {
  idle: "idle",
  connecting: "connecting...",
  reconnecting: "reconnecting...",
  open: "connected",
  closed: "disconnected",
  exit: "agent exited",
  error: "connection error",
};

export function App() {
  const [theme, setTheme] = createSignal<"dark" | "light">(
    (localStorage.getItem("acpview.theme") as "dark" | "light") ?? "dark",
  );
  createEffect(() => {
    document.documentElement.dataset.theme = theme();
    localStorage.setItem("acpview.theme", theme());
  });

  onMount(() => {
    init();
  });

  return (
    <div class="app">
      <header class="topbar">
        <div class="logo">
          acp<span>view</span>
        </div>
        <div class="seg">
          <button
            classList={{ active: state().source === "local" }}
            onClick={() => setSource("local")}
          >
            Local maki
          </button>
          <button
            classList={{ active: state().source === "remote" }}
            onClick={() => setSource("remote")}
          >
            Remote open-terminal
          </button>
        </div>
        <button onClick={() => refreshSessions()} disabled={state().listing}>
          {state().listing ? "Loading..." : "Refresh"}
        </button>
        <div class="spacer" />
        <span class="status" title={state().connDetail}>
          <span class={`status-dot ${state().connStatus}`} />
          {STATUS_TEXT[state().connStatus] ?? state().connStatus}
        </span>
        <button
          class="theme-btn"
          title="Toggle theme"
          onClick={() => setTheme(theme() === "dark" ? "light" : "dark")}
        >
          {theme() === "dark" ? "☾" : "☀"}
        </button>
      </header>
      <div class="body">
        <Sidebar />
        <SessionView />
      </div>
    </div>
  );
}
