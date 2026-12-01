// Host console. Reads the live show from relays like every other page, and sends
// commands to the show's bot (the only thing holding the show's key).

import * as nip19 from "nostr-tools/nip19";
import { blanksOf, fillCard, type Round, type ShowState } from "../shared/protocol.ts";
import { $, api, avatar, esc, fmtSats, isLive, PHASE_LABEL, secondsLeft, toast } from "./common.ts";
import { Live, loadConfig, type View } from "./live.ts";

const KEY = "whosezap.host";
let token = "";
try {
  token = localStorage.getItem(KEY) || "";
} catch {
  /* ignore */
}
let live: Live;
let view: View | null = null;
let info: { passwords?: Record<string, string>; prizeAddresses?: Record<string, string>; moderation: { hidden: string[]; ignored: string[] }; botsActive: boolean; bots: number; relays: string[] } | null = null;
let showNpub = "";

async function cmd(path: string, body: unknown = {}, confirmText?: string) {
  if (confirmText && !confirm(confirmText)) return;
  try {
    await api(`/api/host/${path}`, body, { "x-host-token": token });
    void refreshInfo();
  } catch (e) {
    toast((e as Error).message, "error");
    if ((e as { status?: number }).status === 401) document.body.dataset.auth = "no";
  }
}


async function refreshInfo() {
  try {
    info = await api("/api/host/info", undefined, { "x-host-token": token });
    render();
  } catch {
    /* shown on next command */
  }
}

async function unlock(t: string) {
  try {
    await api("/api/host/check", {}, { "x-host-token": t });
    token = t;
    try {
      localStorage.setItem(KEY, t);
    } catch {
      /* ignore */
    }
    document.body.dataset.auth = "yes";
    await refreshInfo();
  } catch {
    toast("Wrong host password", "error");
    document.body.dataset.auth = "no";
  }
}

async function main() {
  const cfg = await loadConfig();
  showNpub = cfg.showNpub;
  document.body.classList.toggle("demo", cfg.demo);
  live = new Live(cfg, (v) => {
    view = v;
    render();
  });
  $("#login-form").onsubmit = (e) => {
    e.preventDefault();
    void unlock(($("#host-pass") as HTMLInputElement).value.trim());
  };
  if (token) void unlock(token);
  else document.body.dataset.auth = "no";
  wire();
  setInterval(() => {
    const s = view?.state;
    if (s) $("#h-clock").textContent = isLive(s) ? `${secondsLeft(s)}s` : "";
  }, 250);
  setInterval(() => void refreshInfo(), 5000);
}

function render() {
  const s = view?.state;
  document.body.classList.toggle("offline", !!view && !view.connected);
  if (!s) return;
  const r = s.rounds[s.round] ?? null;
  $("#h-game").textContent = r && s.phase !== "lobby" ? `Game ${s.round + 1}: ${r.title}` : "No game yet";
  $("#h-phase").textContent = PHASE_LABEL[s.phase];
  ($("#c-skip") as HTMLButtonElement).hidden = !isLive(s);
  ($("#c-time") as HTMLButtonElement).hidden = !(s.phase === "submit" || s.phase === "vote");
  ($("#c-finish") as HTMLButtonElement).hidden = s.phase !== "results";
  ($("#c-new") as HTMLButtonElement).hidden = isLive(s);
  $("#links").innerHTML = `<a href="/board" target="_blank">Board (OBS) ↗</a> <a href="/board?bg=transparent" target="_blank">Transparent board ↗</a> <a href="/play" target="_blank">Play page ↗</a> <span class="muted">Share: <b>${esc(s.playUrl)}</b></span>`;
  if (!typing()) renderLineup(s);
  renderEntries(s);
  renderSettings(s);
  renderCast(s);
  ($("#bots-toggle") as HTMLButtonElement).textContent = info?.botsActive ? "Stop bots" : "Let bots play";
  $("#bots-count").textContent = info ? `${info.bots} bots aboard` : "";
  $("#setup").innerHTML = `<p>Show npub: <code>${esc(showNpub)}</code></p><p>Relays: ${esc((info?.relays ?? live.relays).join(", "))}</p>`;
}

/** True while the host is typing in a lineup field; redrawing then would eat their input. */
function typing() {
  const el = document.activeElement;
  return !!el && !!el.closest("#lineup") && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT");
}

function renderLineup(s: ShowState) {
  const next = s.phase === "lobby" ? 0 : s.phase === "results" ? s.round + 1 : s.round;
  $("#lineup").innerHTML = s.rounds.map((r, i) => roundCard(s, r, i, i === next)).join("");
}

function roundCard(s: ShowState, r: Round, i: number, isNext: boolean) {
  const current = i === s.round && s.phase !== "lobby";
  const done = !!r.anchorId && !(current && isLive(s));
  const settingUp = current && (s.phase === "suggest" || s.phase === "spin");
  const running = current && isLive(s);
  const labels = blanksOf(r.template);
  let body = "";
  if (r.game === "prop") {
    const who =
      s.phase === "spin" && current && s.spin?.by ? `<span class="small">Waiting for <b>${esc(live.profile(s.spin.by).name)}</b> to spin…</span>` : "";
    const prevWinner = i > 0 ? s.rounds[i - 1]?.winner?.pubkey : undefined;
    body = r.image
      ? `<div class="prop-pick"><img src="${esc(new URL(r.image).pathname)}" alt=""><span class="small">${esc(r.imageAlt)}</span></div>`
      : settingUp && s.spin
        ? `<div class="buttons"><button class="btn primary" data-act="spin" data-i="${i}">🎡 Spin now</button>${who}</div>`
        : `<div class="buttons">
            <button class="btn" data-act="wheel" data-i="${i}">🎡 Put the wheel on screen (I spin)</button>
            ${prevWinner ? `<button class="btn" data-act="wheel-winner" data-i="${i}" data-by="${prevWinner}">🎡 Let ${esc(live.profile(prevWinner).name)} spin</button>` : ""}
          </div>`;
  } else {
    const chips = settingUp
      ? labels
          .map((label, b) => {
            const words = view?.suggestions[b] ?? [];
            return `<div class="chips"><span class="chip-label">${esc(label)}:</span>${
              words.length
                ? words.map((w) => `<button class="chip ${r.fills[b] === w.word ? "on" : ""}" data-act="fill" data-i="${i}" data-b="${b}" data-word="${esc(w.word)}">${esc(w.word)}${w.count > 1 ? ` <small>×${w.count}</small>` : ""}</button>`).join("")
                : `<span class="muted small">waiting for suggestions…</span>`
            }<input class="own-fill" data-i="${i}" data-b="${b}" placeholder="or type one" maxlength="40"></div>`;
          })
          .join("")
      : "";
    // The card wheel: put it on screen, talk it up, spin (or let last round's winner spin).
    const prevW = i > 0 ? s.rounds[i - 1]?.winner?.pubkey : undefined;
    const spinning = settingUp && s.phase === "spin" && s.spin;
    const wheel = done || running
      ? ""
      : spinning
        ? s.spin!.target < 0
          ? `<div class="buttons"><button class="btn primary" data-act="spin" data-i="${i}">🎡 Spin now</button>${s.spin!.by ? `<span class="small">Waiting for <b>${esc(live.profile(s.spin!.by).name)}</b> to spin…</span>` : ""}</div>`
          : ""
        : `<div class="buttons"><button class="btn" data-act="wheel" data-i="${i}">🎡 Put the card wheel on screen</button>${prevW ? `<button class="btn" data-act="wheel-winner" data-i="${i}" data-by="${prevW}">🎡 Let ${esc(live.profile(prevW).name)} spin</button>` : ""}</div>`;
    body = `${wheel}
      <div class="row"><input class="tpl" data-k="template" data-i="${i}" value="${esc(r.template)}" ${running || done ? "disabled" : ""}><button class="btn small" data-act="draw" data-i="${i}" ${running || done ? "disabled" : ""}>🎩 Draw a card</button></div>
      <div class="card-preview">${esc(fillCard(r.template, r.fills))}</div>
      ${settingUp ? chips : !done && !running && labels.length ? `<button class="btn" data-act="suggest" data-i="${i}">📣 Ask the audience to fill it in</button>` : ""}`;
  }
  const ready = r.game === "prop" ? !!r.image : labels.every((_, b) => r.fills[b]);
  const canStart = !done && !running && ready && (s.phase === "lobby" || s.phase === "results" || settingUp);
  return `<div class="round-card ${current ? "current" : ""} ${done ? "done" : ""} ${isNext && !current ? "next" : ""}" data-i="${i}">
    <div class="round-top"><input class="r-title" data-k="title" data-i="${i}" value="${esc(r.title)}" ${running ? "disabled" : ""}>
      <span class="badge">${done ? (r.winner ? `won by ${esc(live.profile(r.winner.pubkey).name)}` : "done") : running ? PHASE_LABEL[s.phase] : settingUp ? "setting up" : isNext ? "up next" : r.game}</span></div>
    ${body}
    <div class="round-opts">
      <label>write <input type="number" data-k="submitSeconds" data-i="${i}" value="${r.submitSeconds}" min="10" max="600">s</label>
      <label>vote <input type="number" data-k="voteSeconds" data-i="${i}" value="${r.voteSeconds}" min="5" max="600">s</label>
      <button class="btn primary" data-act="start" data-i="${i}" ${canStart ? "" : "disabled"}>▶ Start game ${i + 1}</button>
      ${i > s.round && !settingUp ? `<button class="btn ghost small" data-act="remove" data-i="${i}">Remove</button>` : ""}
    </div>
  </div>`;
}

function renderEntries(s: ShowState) {
  const hidden = new Set(info?.moderation.hidden ?? []);
  const receipts = view?.receipts ?? [];
  const es = s.phase === "submit" ? (view?.entries ?? []) : (view?.ranked ?? []);
  $("#entries-count").textContent = es.length ? `${es.length} entries` : "";
  $("#entries").innerHTML = es.length
    ? es
        .map((e) => {
          const p = live.profile(e.pubkey);
          const zaps = receipts.filter((z) => z.entryId === e.id && z.zapper !== e.pubkey);
          return `<div class="h-entry">
          <div class="h-body">
            <p class="joke">${esc(e.text)}</p>
            <div class="small"><b>${esc(p.name)}</b> · <b>${e.points} pts</b> (❤️${e.hearts} 👍${e.thumbs} ⚡${e.zappers})${e.sats ? ` · ⚡ ${fmtSats(e.sats)} sats` : ""}</div>
            <div class="buttons"><button class="btn small danger" data-act="hide" data-id="${e.id}">Hide</button><button class="btn small ghost" data-act="ignore" data-pk="${e.pubkey}">Ignore this player</button></div>
            ${
              zaps.length
                ? `<details><summary class="small">${zaps.length} zap${zaps.length === 1 ? "" : "s"}</summary><ul class="zappers">${zaps
                    .map((z) => {
                      const zp = live.profile(z.zapper);
                      const newbie = !zp.named ? ` <span class="warn" title="No Nostr profile: could be a throwaway account">new?</span>` : "";
                      return `<li>${esc(zp.name)} ⚡${fmtSats(z.sats)}${newbie} <button class="link" data-act="ignore" data-pk="${z.zapper}">don't count</button></li>`;
                    })
                    .join("")}</ul></details>`
                : ""
            }
          </div></div>`;
        })
        .join("")
    : `<p class="muted">No entries in the current game.</p>`;
  const ignored = info?.moderation.ignored ?? [];
  $("#moderation").innerHTML =
    hidden.size || ignored.length
      ? `${hidden.size ? `<p class="small">${hidden.size} hidden entr${hidden.size === 1 ? "y" : "ies"}. <button class="link" data-act="unhide-all">Show them again</button></p>` : ""}${
          ignored.length
            ? `<p class="small">Ignored: ${ignored.map((pk) => `${esc(live.profile(pk).name)} <button class="link" data-act="unignore" data-pk="${pk}">undo</button>`).join(", ")}</p>`
            : ""
        }`
      : "";
}

function renderCast(s: ShowState) {
  $("#cast-count").textContent = `${s.cast.length} player${s.cast.length === 1 ? "" : "s"}${view?.poolSats ? ` · prize pool ⚡${fmtSats(view.poolSats)}` : ""}`;
  const pts = new Map(view!.standings.map((r) => [r.pubkey, r.points]));
  const players = [...s.cast].sort((a, b) => (pts.get(b.pubkey) ?? 0) - (pts.get(a.pubkey) ?? 0));
  $("#cast").innerHTML = players.length
    ? `<ol class="host-cast">${players
        .map((c) => `<li class="${s.champion?.pubkey === c.pubkey ? "champ-row" : ""}">${s.champion?.pubkey === c.pubkey ? "🏆 " : ""}${avatar(live.profile(c.pubkey), "avatar xs")} <b>${esc(c.name)}</b> · ${pts.get(c.pubkey) ?? 0} pts · 🔑 <code>${esc(info?.passwords?.[c.pubkey] ?? "…")}</code>${info?.prizeAddresses?.[c.pubkey] ? ` · 💰 <b>prize: ${esc(info.prizeAddresses[c.pubkey])}</b>` : ""} ${c.lud16 ? `<span class="muted small">⚡ ${esc(c.lud16)}</span>` : ""} <button class="link" data-act="uncast" data-pk="${c.pubkey}">remove</button> <button class="link" data-act="ignore" data-pk="${c.pubkey}">ignore</button></li>`)
        .join("")}</ol>`
    : `<p class="muted">Nobody has joined yet. Players just type a name on the play page.</p>`;
}

function renderSettings(s: ShowState) {
  const f = $("#settings") as HTMLFormElement;
  if (f.dataset.dirty === "1") return;
  const set = (n: string, v: string) => ((f.elements.namedItem(n) as HTMLInputElement).value = v);
  set("name", s.name);
  set("tagline", s.tagline);
  set("beltName", s.beltName);
  set("prize", s.prize ?? "");
  set("poolAddress", s.poolAddress ?? "");
  set("zapAmounts", s.zapAmounts.join(","));
}

function wire() {
  $("#c-skip").onclick = () => cmd("skip");
  $("#c-time").onclick = () => cmd("add-time", { seconds: 15 });
  $("#c-finish").onclick = () => cmd("finish", {}, "End the show and crown the champion?");
  $("#c-new").onclick = () => cmd("new", {}, "Start a brand new show?");
  $("#bots-add").onclick = () => cmd("bots/add", { count: 6 });
  $("#bots-toggle").onclick = () => cmd("bots/active", { on: !info?.botsActive });
  $("#add-hat").onclick = () => cmd("round/add", { game: "hat" });
  $("#add-prop").onclick = () => cmd("round/add", { game: "prop" });
  $("#add-worst").onclick = () => cmd("round/add", { game: "worst" });
  $("#add-say").onclick = () => cmd("round/add", { game: "say" });
  $("#logout-host").onclick = () => {
    try {
      localStorage.removeItem(KEY);
    } catch {
      /* ignore */
    }
    token = "";
    document.body.dataset.auth = "no";
  };
  document.addEventListener("click", async (ev) => {
    const b = (ev.target as HTMLElement).closest("[data-act]") as HTMLElement | null;
    if (!b) return;
    const i = Number(b.dataset.i);
    const a = b.dataset.act;
    if (a === "draw") await cmd("draw", { index: i });
    if (a === "suggest") await cmd("suggest", { index: i });
    if (a === "fill") await cmd("fill", { index: i, blank: Number(b.dataset.b), word: b.dataset.word });
    if (a === "wheel") await cmd("wheel", { index: i, by: null });
    if (a === "wheel-winner") await cmd("wheel", { index: i, by: b.dataset.by });
    if (a === "spin") await cmd("spin");
    if (a === "start") await cmd("start", { index: i });
    if (a === "remove") await cmd("round/remove", { index: i }, "Remove this game?");
    if (a === "hide") await cmd("hide", { entryId: b.dataset.id, hidden: true });
    if (a === "unhide-all") for (const id of info?.moderation.hidden ?? []) await cmd("hide", { entryId: id, hidden: false });
    if (a === "ignore") await cmd("ignore", { pubkey: b.dataset.pk, ignored: true }, "Ignore this npub's entries and zaps for the rest of the show?");
    if (a === "unignore") await cmd("ignore", { pubkey: b.dataset.pk, ignored: false });
    if (a === "uncast") await cmd("cast/remove", { pubkey: b.dataset.pk }, "Remove this player from the list? (Ignore also stops their answers and votes counting.)");
  });
  const lineup = $("#lineup");
  lineup.addEventListener("change", async (ev) => {
    const t = ev.target as HTMLInputElement;
    const i = Number(t.dataset.i);
    if (t.classList.contains("own-fill")) {
      if (t.value.trim()) await cmd("fill", { index: i, blank: Number(t.dataset.b), word: t.value.trim() });
      return;
    }
    const k = t.dataset.k;
    if (!k) return;
    await cmd("round", { index: i, patch: { [k]: t.type === "number" ? Number(t.value) : t.value } });
  });
  lineup.addEventListener("focusout", () => setTimeout(() => view?.state && !typing() && renderLineup(view.state), 200));
  const f = $("#settings") as HTMLFormElement;
  f.oninput = () => (f.dataset.dirty = "1");
  f.onsubmit = async (e) => {
    e.preventDefault();
    const v = (n: string) => (f.elements.namedItem(n) as HTMLInputElement).value;
    await cmd("show", { name: v("name"), tagline: v("tagline"), beltName: v("beltName"), prize: v("prize"), poolAddress: v("poolAddress"), zapAmounts: v("zapAmounts").split(/[,\s]+/).filter(Boolean).map(Number) });
    f.dataset.dirty = "";
    toast("Saved", "ok");
  };
}

void nip19;
main().catch((e) => toast((e as Error).message, "error"));
