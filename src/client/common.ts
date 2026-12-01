// Small shared browser helpers.

import type { ShowState } from "../shared/protocol.ts";
import { serverNow } from "./live.ts";

export async function api<T = any>(path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const res = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status });
  return data as T;
}

export function secondsLeft(s: ShowState): number {
  return s.deadline ? Math.max(0, Math.ceil((s.deadline - serverNow()) / 1000)) : 0;
}

export const isLive = (s: ShowState | null) => !!s && ["submit", "vote", "counting"].includes(s.phase);

export function fmtSats(n: number) {
  return n.toLocaleString("en-US");
}

export function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function $(sel: string, root: ParentNode = document) {
  return root.querySelector(sel) as HTMLElement;
}

export const PHASE_LABEL: Record<string, string> = {
  lobby: "Now boarding",
  suggest: "Fill in the blank!",
  spin: "Spinning for a card…",
  submit: "Write and vote!",
  vote: "Vote now! ❤️ +3 · 👍 +1 · ⚡ zap +5",
  counting: "Counting the votes…",
  results: "Land ho! Results",
  final: "Show's over: drop anchor",
};

export function avatar(p: { name: string; picture?: string }, cls = "avatar") {
  if (p.picture) return `<img class="${cls}" src="${esc(p.picture)}" alt="" loading="lazy" referrerpolicy="no-referrer">`;
  const letter = (p.name.replace(/[^\p{L}\p{N}]/gu, "")[0] || "?").toUpperCase();
  return `<span class="${cls} letter">${esc(letter)}</span>`;
}

export function toast(msg: string, kind: "info" | "error" | "ok" = "info") {
  let box = document.getElementById("toasts");
  if (!box) {
    box = document.createElement("div");
    box.id = "toasts";
    document.body.appendChild(box);
  }
  const t = document.createElement("div");
  t.className = `toast ${kind}`;
  t.textContent = msg;
  box.appendChild(t);
  setTimeout(() => t.classList.add("out"), 3500);
  setTimeout(() => t.remove(), 4000);
}

/** Pirate confetti: doubloons, skulls, parrots and anchors raining down on a winner. */
export function pirateConfetti(n = 30) {
  const bits = ["🪙", "🏴‍☠️", "⚓", "🦜", "💰", "☠️", "⚔️", "🪙", "🗺️", "🍺", "🪙", "⚡"];
  return `<div class="confetti" aria-hidden="true">${Array.from(
    { length: n },
    (_, i) => `<i style="left:${(i * 37) % 100}%;animation-delay:${((i * 0.17) % 1.6).toFixed(2)}s;font-size:${1 + ((i * 7) % 5) / 6}em">${bits[i % bits.length]}</i>`,
  ).join("")}</div>`;
}

/** "Warm-up", or "Round 2 of 3 · Things You Can Say…" (the warm-up doesn't count as a round). */
export function roundLabel(s: ShowState): string {
  const r = s.rounds[s.round];
  if (!r) return "";
  if (r.game === "poll") return `🔥 ${r.title}`;
  const real = s.rounds.filter((x) => x.game !== "poll");
  return `Round ${real.indexOf(r) + 1} of ${real.length} · ${r.title}`;
}
