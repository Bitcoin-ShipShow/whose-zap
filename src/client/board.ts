// The stream board (OBS browser source, 1920x1080). Reads everything from relays.
// ?bg=transparent drops the background. No sound.

import { SUGGESTIONS_SHOWN, pollOf, blanksOf, fillCard, type Round, type Scored, type ShowState } from "../shared/protocol.ts";
import { $, avatar, esc, fmtSats, isLive, PHASE_LABEL, pirateConfetti, roundLabel, secondsLeft } from "./common.ts";
import { Live, loadConfig, type View } from "./live.ts";
import { renderWheel } from "./wheel.ts";

if (new URLSearchParams(location.search).get("bg") === "transparent") document.documentElement.classList.add("transparent");

let live: Live;
let view: View | null = null;
const seen = new Set<string>();

async function main() {
  const cfg = await loadConfig();
  live = new Live(cfg, (v) => {
    view = v;
    render();
  });
  setInterval(() => view?.state && renderClock(view.state), 250);
}

function render() {
  const s = view?.state;
  document.body.classList.toggle("offline", !view?.connected);
  if (!s) return;
  document.body.dataset.phase = s.phase;
  renderScoreboard(s);
  const r = s.rounds[s.round] ?? null;
  $("#show-name").textContent = s.name;
  $("#tagline").textContent = `⚓ ${s.tagline}`;
  $("#game").textContent = r && s.phase !== "final" && s.phase !== "lobby" ? roundLabel(s) : s.phase === "final" ? "Final curtain" : "";
  $("#phase").textContent = r?.game === "poll" && s.phase === "submit" ? "Tap your answer!" : PHASE_LABEL[s.phase];
  $("#total").textContent = fmtSats(view!.poolSats); // the prize pool
  renderClock(s);
  $("#prompt").innerHTML = promptHtml(s, r);
  renderFoot(s);
  const stage = $("#stage");
  if (s.phase === "spin") return renderWheel(stage, s, (pk) => live.profile(pk).name);
  delete stage.dataset.wheel;
  stage.innerHTML =
    r?.game === "poll" && ["submit", "vote", "counting", "results"].includes(s.phase)
      ? pollBoardHtml(s)
      : s.phase === "lobby"
      ? lobbyHtml(s)
      : s.phase === "suggest"
        ? suggestHtml(r!)
        : s.phase === "final"
          ? finalHtml(s)
          : s.phase === "results"
            ? resultsHtml(r!)
            : wallHtml(r!, s.phase === "submit" ? view!.entries : view!.ranked, true);
  requestAnimationFrame(fitJokes);
}

function renderClock(s: ShowState) {
  const el = $("#clock");
  const secs = secondsLeft(s);
  el.textContent = isLive(s) ? `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}` : "";
  el.classList.toggle("urgent", isLive(s) && secs <= 10);
}

function promptHtml(s: ShowState, r: Round | null) {
  if (!r || ["lobby", "final", "spin", "suggest"].includes(s.phase)) return "";
  if (r.game === "prop") return `<small>🎡 Caption this cartoon · the captions are right below it</small>`; // the picture is the prompt: give it the room
  if (r.game === "poll") return `<small>🔥 Warm-up · tap an answer on your phone · no points</small><div>${esc(pollOf(r.template).question)}</div>`;
  const text = fillCard(r.template, r.fills);
  return `<small>${esc(r.blurb)}</small><div>“${esc(text)}”</div>`;
}

/** The warm-up poll: bars filling live as phones tap, then the final split. */
function pollBoardHtml(s: ShowState) {
  const r = s.rounds[s.round];
  const { options } = pollOf(r.template);
  const counts = view!.poll;
  const total = counts.reduce((a, b) => a + b, 0);
  const top = Math.max(1, ...counts);
  const done = s.phase === "results";
  return `<div class="poll-board">${options
    .map((o, i) => {
      const pct = total ? Math.round(((counts[i] ?? 0) / total) * 100) : 0;
      return `<div class="poll-bar big ${done && counts[i] === top && total ? "top" : ""}"><span class="fill" style="width:${pct}%"></span><span class="lbl">${esc(o)}</span><span class="pct">${pct}% <small>(${counts[i] ?? 0})</small></span></div>`;
    })
    .join("")}<p class="poll-count">${total} answered${done ? "" : " so far"}</p></div>`;
}

/** The card with its blanks, and the audience's words piling up in real time. */
function suggestHtml(r: Round) {
  const labels = blanksOf(r.template);
  let k = 0;
  const card = esc(r.template).replace(/\{([^}]+)\}/g, (_m, label) => {
    const f = r.fills[k++];
    return f ? `<span class="fill">${esc(f)}</span>` : `<span class="blank">${esc(label)}</span>`;
  });
  const clouds = labels
    .map((label, i) => {
      const words = view!.suggestions[i] ?? [];
      const max = Math.max(1, ...words.map((w) => w.count));
      return `<div class="cloud"><h3>${esc(label)}</h3><div class="words">${
        words.length
          ? words
              .slice(0, SUGGESTIONS_SHOWN)
              .map((w) => `<span class="word" style="font-size:${(0.9 + (w.count / max) * 1.1).toFixed(2)}em">${esc(w.word)}${w.count > 1 ? ` <small>×${w.count}</small>` : ""}</span>`)
              .join("")
          : `<span class="muted">Suggest yours on the play page!</span>`
      }</div></div>`;
    })
    .join("");
  return `<div class="suggest"><div class="hat-card">${card}</div><div class="clouds n${labels.length}">${clouds}</div></div>`;
}

/** Points as the room sees them: ❤️ and 👍 counts, the total, and any zap tips. */
function scoreLine(e: Scored, showPoints: boolean) {
  const tips = e.sats ? ` <span class="tips">⚡${fmtSats(e.sats)}</span>` : "";
  return showPoints ? `<span class="pts">❤️${e.hearts} 👍${e.thumbs}${e.zappers ? ` ⚡${e.zappers}` : ""} · <b>${e.points}</b></span>${tips}` : tips;
}

function entryCard(e: Scored, rank: number, big = false, showPoints = true) {
  const fresh = !seen.has(e.id);
  seen.add(e.id);
  const p = live.profile(e.pubkey);
  const len = e.text.length;
  const size = len < 60 ? "t-xl" : len < 120 ? "t-lg" : len < 220 ? "t-md" : "t-sm";
  const lead = showPoints && rank === 0 && e.points > 0;
  return `<article class="card ${lead ? "lead" : ""} ${fresh ? "fresh" : ""} ${big ? "big" : ""}">
    ${lead ? `<span class="crown">👑</span>` : ""}
    <p class="joke ${size}">${esc(e.text)}</p>
    <footer><span class="who">${avatar(p, "avatar sm")} ${esc(p.name)}</span><span class="sats">${scoreLine(e, showPoints)}</span></footer>
  </article>`;
}

function wallHtml(r: Round, entries: Scored[], showPoints: boolean) {
  const prop = r.game === "prop" && r.image ? `<div class="prop-frame"><img src="${esc(localUrl(r.image))}" alt=""></div>` : "";
  const waiting = `<div class="waiting"><div class="big-emoji">✍️⚓</div><p>Waiting for the first answer…</p><p class="muted">Type yours on your phone</p></div>`;
  // Prop game: the cartoon on top and every caption directly beneath it, like a caption contest.
  if (prop) {
    const caps = entries.length
      ? `<div class="caption-list n${entries.length}">${entries.map((e, i) => captionLine(e, i, showPoints)).join("")}</div>`
      : `<div class="caption-list waiting-caps"><p>Waiting for the first caption…</p></div>`;
    return `<div class="prop-stack">${prop}${caps}</div>`;
  }
  // Six big, readable cards at most: the newest while people write, the top six once voting starts.
  const max = 6;
  const writing = view?.state?.phase === "submit";
  const shown = writing ? entries.slice(-max) : entries.slice(0, max);
  return entries.length
    ? `<div class="wall b${shown.length}">${shown.map((e, i) => entryCard(e, writing ? -1 : i, false, showPoints)).join("")}</div>${
        entries.length > max ? `<div class="more">+${entries.length - max} more answers on your phone</div>` : ""
      }`
    : waiting;
}

/** One caption, printed under the cartoon the way a magazine would, with who wrote it and its zaps. */
function captionLine(e: Scored, rank: number, showPoints = true) {
  const fresh = !seen.has(e.id);
  seen.add(e.id);
  const p = live.profile(e.pubkey);
  const size = e.text.length < 70 ? "" : e.text.length < 130 ? "sm" : "xs";
  return `<div class="caption ${size} ${showPoints && rank === 0 && e.points > 0 ? "lead" : ""} ${fresh ? "fresh" : ""}">
    <p class="cap-text">“${esc(e.text.replace(/^["“”']+|["“”']+$/g, ""))}”</p>
    <span class="cap-meta">${avatar(p, "avatar xs")} ${esc(p.name)} ${scoreLine(e, showPoints)}</span>
  </div>`;
}

function resultsHtml(r: Round) {
  const w = r.winner ? view!.ranked.find((e) => e.id === r.winner!.entryId) : null;
  if (!w || !r.winner) return `<div class="waiting"><div class="big-emoji">🦗</div><p>No votes this round. Tough crowd on deck tonight!</p></div>`;
  const runners = view!.ranked.filter((e) => e.id !== w.id).slice(0, 4);
  const label = `<div class="winner-label">🏆 ${esc(live.profile(r.winner.pubkey).name)} wins!</div>`;
  // Caption contest: the cartoon with the winning caption printed right under it.
  if (r.game === "prop" && r.image) {
    const all = view!.ranked.filter((e) => e.id !== w.id).slice(0, 8);
    return `<div class="results prop-results">
      <div class="winner winner-burst">${pirateConfetti(40)}${label}<div class="prop-frame"><img src="${esc(localUrl(r.image))}" alt=""></div>
        <div class="caption-list n1 win-cap">${captionLine(w, 0)}</div></div>
      <div class="runners"><h3>Runners-up</h3>${all.length ? `<div class="caption-list n${all.length} runner-caps">${all.map((e, i) => captionLine(e, i + 1)).join("")}</div>` : `<p class="muted">Nobody else got votes.</p>`}</div>
    </div>`;
  }
  return `<div class="results">
    <div class="winner winner-burst">${pirateConfetti(40)}${label}${entryCard(w, 0, true)}</div>
    <div class="runners"><h3>Runners-up</h3>${runners.map((e, i) => entryCard(e, i + 1)).join("") || `<p class="muted">Nobody else got votes.</p>`}</div>
  </div>`;
}

function lobbyHtml(s: ShowState) {
  const url = s.playUrl || `${location.origin}/play`;
  const lineup = s.rounds.map((r) => `<li><b>${esc(r.title)}</b> <span>${esc(r.blurb)}</span></li>`).join("");
  const champ = s.belt ? live.profile(s.belt.pubkey) : null;
  return `<div class="lobby">
    <div class="lobby-left">
      <p class="how">Everyone plays. Type a short, funny answer to each prompt, then vote ❤️ <b>+3</b> or 👍 <b>+1</b> on the others, or ⚡ zap one for <b>+5</b>. Most points over three rounds wins.</p>
      <h3>Tonight's games</h3><ol class="lineup">${lineup}</ol>
      ${champ ? `<div class="belt-line"><img src="/badges/belt.svg" alt=""> Defending champion: <b>${esc(champ.name)}</b></div>` : ""}
    </div>
    <div class="lobby-right">
      <img class="qr-big" src="/api/qr.svg?text=${encodeURIComponent(url)}" alt="">
      <div class="url">${esc(url.replace(/^https?:\/\//, ""))}</div>
      <a class="btn primary big join-link" href="${esc(url)}" target="_blank" rel="noopener">▶ Join the game</a>
    </div>
  </div>`;
}

function finalHtml(s: ShowState) {
  const c = s.champion;
  // Every round's question and the answer that won it.
  const winners = s.rounds
    .filter((r) => r.game !== "poll")
    .map((r) => {
      const q = r.game === "prop" ? "Caption this cartoon" : fillCard(r.template, r.fills, () => "___");
      return r.winner
        ? `<li><span class="q">${esc(q)}</span><span class="a">“${esc(r.winner.text ?? "")}”</span><span class="by">${avatar(live.profile(r.winner.pubkey), "avatar xs")} ${esc(live.profile(r.winner.pubkey).name)} · ${r.winner.points} pts</span></li>`
        : `<li><span class="q">${esc(q)}</span><span class="a muted">No votes</span></li>`;
    })
    .join("");
  const patron = s.patron
    ? `<div class="patron"><img src="/badges/eyepatch.svg" alt=""><span><b>${esc(live.profile(s.patron.pubkey).name)}</b> wears the ${esc(s.patchName)} for zapping ⚡${fmtSats(s.patron.sats)} tonight</span></div>`
    : "";
  if (!c) return `<div class="waiting"><p>Thanks for playing!</p>${patron}<ol class="standings">${winners}</ol></div>`;
  const p = live.profile(c.pubkey);
  return `<div class="final">
    <div class="champ winner-burst">${pirateConfetti(50)}
      <img class="belt" src="/badges/belt.svg" alt="">
      <div class="champ-label">Captain of the night</div>
      <div class="champ-name">${avatar(p, "avatar lg")} ${esc(p.name)}</div>
      <div class="champ-sats">${c.points} points · ${c.wins} round win${c.wins === 1 ? "" : "s"}${s.poolSats ? ` · prize pool ⚡${fmtSats(s.poolSats)}` : ""}</div>
      <p>takes ${s.prize ? `<b>${esc(s.prize)}</b> and ` : ""}the <b>${esc(s.beltName)}</b></p>
      ${patron}
    </div>
    <ol class="standings">${winners}</ol>
  </div>`;
}

function renderFoot(s: ShowState) {
  const url = s.playUrl || `${location.origin}/play`;
  const qr = $("#qr") as HTMLImageElement;
  const want = `/api/qr.svg?text=${encodeURIComponent(url)}`;
  if (qr.getAttribute("src") !== want) qr.src = want;
  $("#url").textContent = url.replace(/^https?:\/\//, "");
  ($("#join-foot") as HTMLAnchorElement).href = url;
  const wins = s.rounds.filter((r) => r.winner);
  const top = view!.patrons[0];
  $("#top-zapper").innerHTML = top ? `<img src="/badges/eyepatch.svg" alt=""> <span>Eye patch race: <b>${esc(live.profile(top.pubkey).name)}</b> ⚡${fmtSats(top.sats)}</span>` : "";
  // Who's playing: everyone who typed a name, newest last; answers keep the stage.
  void wins;
  const players = s.cast;
  const shown = players.slice(-24);
  $("#standings").innerHTML = players.length
    ? `<b>👥 ${players.length} playing</b> <span class="players">${shown.map((c) => `<span class="pl">${avatar(live.profile(c.pubkey), "avatar xs")}${esc(c.name)}</span>`).join("")}${players.length > shown.length ? `<span class="pl more">+${players.length - shown.length} more</span>` : ""}</span>`
    : `<b>👥 Nobody playing yet</b> <span class="muted">scan the code to join</span>`;
}

function renderScoreboard(s: ShowState) {
  const box = $("#scoreboard");
  const rows = view!.standings.slice(0, 5); // one line: the top five
  box.hidden = !rows.length || s.phase === "lobby";
  if (box.hidden) return;
  box.innerHTML = `<span class="sb-title">🏆 Scoreboard</span>${rows
    .map((row, i) => `<span class="sb-row ${i === 0 ? "lead" : ""}"><b>${i + 1}</b> ${avatar(live.profile(row.pubkey), "avatar xs")} ${esc(live.profile(row.pubkey).name)} <span class="sats">${row.points} pts</span>${row.wins ? ` <span class="wins">${"🏆".repeat(row.wins)}</span>` : ""}</span>`)
    .join("")}`;
}

/** Our own images load by path, whatever address the browser used. */
function localUrl(url: string) {
  try {
    const u = new URL(url);
    return u.pathname.startsWith("/props/") ? u.pathname : url;
  } catch {
    return url;
  }
}

/** Every caption must show in full under the cartoon: shrink the list's text until it fits. */
function fitCaptions() {
  document.querySelectorAll<HTMLElement>(".caption-list:not(.waiting-caps):not(.win-cap)").forEach((list) => {
    let size = 1;
    list.style.fontSize = "";
    while (list.scrollHeight > list.clientHeight + 1 && size > 0.4) {
      size -= 0.05;
      list.style.fontSize = `${size}em`;
    }
  });
}

function fitJokes() {
  fitCaptions();
  document.querySelectorAll<HTMLElement>(".wall .card .joke, .winner .card .joke").forEach((el) => {
    el.style.fontSize = "";
    // Centred text spills off the top as well as the bottom, and the top doesn't count toward
    // scrollHeight: measure top-aligned, then put the centring back.
    el.style.alignItems = "flex-start";
    let size = parseFloat(getComputedStyle(el).fontSize);
    const min = size * 0.3;
    while (el.scrollHeight > el.clientHeight + 1 && size > min) {
      size *= 0.92;
      el.style.fontSize = `${size}px`;
    }
    el.style.alignItems = "";
  });
}

main().catch((e) => (document.body.innerHTML = `<p style="padding:40px">Couldn't start: ${esc((e as Error).message)}</p>`));
