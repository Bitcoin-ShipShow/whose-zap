// The wheel that opens each round: a slot-machine reel that lands on the card (or, for the
// Wheel of Props, the picture) the show picked. Shown on the board and on every player's
// screen, so nobody misses the spin.

import { PROPS, deckFor } from "../shared/decks.ts";
import { fillCard, pollOf, type ShowState } from "../shared/protocol.ts";
import { esc } from "./common.ts";
import { serverNow } from "./live.ts";

/** Draws the wheel into `el`. Call again whenever the state changes; it only redraws when it has to. */
export function renderWheel(el: HTMLElement, s: ShowState, whoName: (pubkey: string) => string, extra = "") {
  const spin = s.spin;
  const r = s.rounds[s.round];
  const cards = r && r.game !== "prop" ? deckFor(r.game) : [];
  const items = cards.length
    ? cards.map((t) => `<div class="reel-card"><span>${esc(r.game === "poll" ? pollOf(t).question : fillCard(t, [], () => "___"))}</span></div>`)
    : PROPS.map((p) => `<img src="/props/${esc(p.file)}" alt="">`);
  const name = r?.title ?? "the wheel";
  const key = `${s.showId}:${s.round}:${spin?.target ?? -1}:${spin?.by ?? ""}:${extra}:${cards.length}`;
  if (el.dataset.wheel === key) return;
  el.dataset.wheel = key;
  const kind = cards.length ? "cards" : "props";
  if (!spin || spin.target < 0) {
    const who = spin?.by ? whoName(spin.by) : "";
    // Drift past at about one card a second, however big the deck.
    const drift = cards.length ? ` style="animation-duration:${items.length}s"` : "";
    el.innerHTML = `<div class="wheel idle ${kind}"><div class="reel-window"><div class="reel drift"${drift}>${items.join("")}${items.join("")}</div></div><p class="wheel-cta">${
      who ? `🎡 <b>${esc(who)}</b> is about to spin for ${esc(name)}!` : `🎡 Spinning for ${esc(name)}…`
    }</p>${extra}</div>`;
    return;
  }
  // Land on the target after a few laps; timing follows when the spin happened, so every screen agrees.
  const n = items.length;
  // About ten cards go by, one a second, whether the deck has 2 cards or 15.
  const laps = cards.length ? Math.max(1, Math.round(10 / n)) : 4;
  const stop = laps * n + spin.target;
  const total = cards.length ? stop * 1000 : 10400;
  const long = Array.from({ length: stop + 2 }, (_, k) => items[k % n]);
  el.innerHTML = `<div class="wheel ${kind}"><div class="reel-window"><div class="reel">${long.join("")}</div></div><p class="wheel-cta landed" hidden>🎯 ${cards.length ? "Here's your prompt!" : "Caption this one!"}</p></div>`;
  const reelEl = el.querySelector(".reel") as HTMLElement;
  const first = el.querySelector(".reel > *") as HTMLElement;
  const go = () => {
    const item = first.getBoundingClientRect().height || 1;
    const duration = Math.max(0, total - Math.max(0, serverNow() - spin.at)); // a slow, dramatic spin
    // Gentle ease-out: steady near the start, slowing into the landing.
    reelEl.style.transition = duration ? `transform ${duration}ms cubic-bezier(.3,.55,.4,1)` : "none";
    reelEl.style.transform = `translateY(-${stop * item}px)`;
    setTimeout(() => {
      el.querySelector(".wheel")?.classList.add("done");
      const l = el.querySelector(".landed") as HTMLElement | null;
      if (l) l.hidden = false;
    }, duration + 100);
  };
  if (first instanceof HTMLImageElement && !first.complete) first.onload = () => requestAnimationFrame(go);
  else requestAnimationFrame(go);
}
