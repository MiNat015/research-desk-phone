// Episodes on the phone. Your Mac publishes finished episodes (audio, transcript, questions) to the app's hidden Drive
// folder; this tab plays them, keeps your place in step with the Mac, and sends questions you add back to the Mac.
// app.js hands over its Drive helpers as window.DeskDrive.
(() => {
  "use strict";
  const INDEX = "episodes/index.json";
  const CACHE = "desk-audio";
  const CACHE_CAP = 200 * 1024 * 1024;        // audio kept on the phone, oldest-used dropped first
  const SAVE_EVERY = 10000;                    // ms between saves of your place while playing
  const RATES = [0.8, 1, 1.2, 1.4, 1.6, 1.8, 2];

  const LS = {
    get(k, d = null) { try { const v = localStorage.getItem("desk." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem("desk." + k, JSON.stringify(v)); } catch {} },
  };
  const D = () => window.DeskDrive;
  const hex = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => b.toString(16).padStart(2, "0")).join("");
  function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function button(cls, text, onclick, label) {
    const b = el("button", cls, text); b.type = "button"; b.onclick = onclick; if (label) b.setAttribute("aria-label", label); return b;
  }
  const fmt = s => { s = Math.max(0, Math.round(s || 0)); const m = Math.floor(s / 60); return `${m}:${String(s % 60).padStart(2, "0")}`; };
  const minutes = s => `${Math.max(1, Math.round((s || 0) / 60))} min`;
  const lengthOf = ep => ep.sections.reduce((a, s) => a + (s.duration || 0), 0);
  const sectionName = (ep, i) => i === 0 ? "Introduction" : ep.sections[i].title;

  // Same time format as the Mac ("2026-12-15T01:00:00.000000+00:00"), always later than `last`.
  function stamp(last) {
    let t = new Date().toISOString().replace("Z", "000+00:00");
    if (last && t <= last) {
      const us = Date.parse(last.slice(0, 23) + "Z") * 1000 + Number(last.slice(23, 26)) + 1;
      t = new Date(Math.floor(us / 1000)).toISOString().slice(0, 23) + String(us % 1000).padStart(3, "0") + "+00:00";
    }
    return t;
  }

  // ---- what this phone knows -----------------------------------------------------------------------
  let index = LS.get("ep_index");                  // episodes/index.json from the Mac
  let ids = LS.get("ep_ids", {});                  // Drive file name -> file id, for the audio
  let places = LS.get("ep_places", {});            // this phone's place in each episode
  let others = LS.get("ep_places_others", {});     // other devices' places: {device: {episode: place}}
  let qrecs = LS.get("ep_questions", []);          // every question change made on this phone
  let cached = LS.get("ep_cached", {});            // cache url -> {size, ep, used}
  const episodes = () => (index && index.episodes) || [];
  const byId = id => episodes().find(e => e.id === id);

  function placeOf(epId) {
    let best = places[epId] || null;
    for (const dev of Object.values(others)) {
      const p = dev && dev[epId];
      if (p && (!best || p.at > best.at)) best = p;
    }
    return best;
  }
  function progress(ep) {
    const p = placeOf(ep.id), len = lengthOf(ep);
    if (!p) return {started: false, done: false, left: len};
    if (p.done) return {started: true, done: true, left: 0};
    let at = p.t;
    for (let i = 0; i < p.section && i < ep.sections.length; i++) at += ep.sections[i].duration || 0;
    return {started: true, done: false, left: Math.max(0, len - at)};
  }

  // Questions shown for an episode: the Mac's list, with this phone's changes the Mac hasn't taken in yet on top.
  function questionsFor(ep) {
    const seen = ((index && index.questions_seen) || {})[D() ? D().device() : ""] || "";
    const list = new Map((ep.questions || []).map(c => [c.id, c]));
    for (const r of qrecs.filter(r => r.episode === ep.id && r.at > seen).sort((a, b) => a.at < b.at ? -1 : 1)) {
      if (r.deleted) list.delete(r.id);
      else list.set(r.id, {id: r.id, section: r.section, para: r.para, start: r.start, end: r.end, quote: r.quote, text: r.text, answer: r.answer});
    }
    return [...list.values()].sort((a, b) => a.section - b.section || (a.para || 0) - (b.para || 0) || (a.start || 0) - (b.start || 0));
  }
  function recordQuestion(ep, q, deleted = false) {
    const last = qrecs.length ? qrecs[qrecs.length - 1].at : "";
    const rec = {id: q.id, device: D().device(), at: stamp(last), episode: ep.id, section: q.section, para: q.para ?? null,
                 start: q.start ?? null, end: q.end ?? null, quote: q.quote || "", text: q.text || "", answer: q.answer || "", deleted};
    qrecs.push(rec); LS.set("ep_questions", qrecs);
    D().soon();
    return rec;
  }

  // ---- sync (called by app.js after the snapshot, with the Drive file list) ---------------------------
  async function sync(files) {
    const drive = D(), dev = drive.device();
    // 1. this phone's question changes, one file per month
    const upto = LS.get("ep_questions_upto", "");
    const newer = qrecs.filter(r => r.at > upto);
    for (const month of [...new Set(newer.map(r => r.at.slice(0, 7)))]) {
      const lines = qrecs.filter(r => r.at.startsWith(month)).map(r => JSON.stringify(r)).join("\n") + "\n";
      await drive.writeFile(files, `questions/${dev}/${month}.jsonl`, lines);
    }
    if (newer.length) LS.set("ep_questions_upto", newer[newer.length - 1].at);
    // 2. this phone's places, only when they changed
    const mine = JSON.stringify(places);
    if (Object.keys(places).length && mine !== LS.get("ep_places_sent", "")) {
      await drive.writeFile(files, `positions/${dev}.json`, mine);
      LS.set("ep_places_sent", mine);
    }
    // 3. every other device's places, when their file changed
    const seenMt = LS.get("ep_places_mt", {});
    for (const [name, f] of files) {
      const m = /^positions\/([^/]+)\.json$/.exec(name);
      if (!m || m[1] === dev || seenMt[name] === f.modifiedTime) continue;
      try { const got = JSON.parse(await drive.readText(f.id)); if (got && typeof got === "object") others[m[1]] = got; } catch { continue; }
      seenMt[name] = f.modifiedTime;
    }
    LS.set("ep_places_mt", seenMt); LS.set("ep_places_others", others);
    // 4. the episode list, when the Mac rewrote it
    const f = files.get(INDEX);
    if (f && f.modifiedTime !== LS.get("ep_index_mt")) {
      const got = JSON.parse(await drive.readText(f.id));
      if (got && got.version === 1 && Array.isArray(got.episodes)) { index = got; LS.set("ep_index", index); LS.set("ep_index_mt", f.modifiedTime); }
    }
    ids = {};
    for (const [name, file] of files) if (name.startsWith("episodes/") && name.endsWith(".m4a")) ids[name] = file.id;
    LS.set("ep_ids", ids);
    await prune();
  }

  // ---- audio kept on the phone ----------------------------------------------------------------------
  const hasCache = typeof caches !== "undefined";
  const memory = new Map();                         // fallback when Cache Storage isn't available
  const cacheUrl = s => new URL(`audio-cache/${encodeURIComponent(s.file)}?k=${encodeURIComponent(s.key)}`, location.href).href;
  function saveCached() { LS.set("ep_cached", cached); }

  async function stored(s) {
    const key = cacheUrl(s);
    if (memory.has(key)) return memory.get(key);
    if (!hasCache) return null;
    const res = await (await caches.open(CACHE)).match(key);
    return res ? res.blob() : null;
  }
  // The section's audio, from the phone if it's there, else from Drive (then kept).
  async function fetchSection(ep, s) {
    const key = cacheUrl(s);
    let blob = await stored(s);
    if (!blob) {
      const id = ids[s.file];
      if (!id) throw new Error("This section isn't in Drive yet. Your Mac shares new episodes within a minute or two.");
      if (!D().haveToken()) throw new Error("signin");
      blob = await D().readBlob(id);
      if (hasCache) await (await caches.open(CACHE)).put(key, new Response(blob, {headers: {"Content-Type": "audio/mp4"}}));
      else memory.set(key, blob);
    }
    cached[key] = {size: blob.size, ep: ep.id, used: Date.now()}; saveCached();
    await enforceCap(ep.id);
    return blob;
  }
  async function enforceCap(keepEp) {
    let total = Object.values(cached).reduce((a, c) => a + (c.size || 0), 0);
    if (total <= CACHE_CAP) return;
    const c = hasCache ? await caches.open(CACHE) : null;
    for (const [key, info] of Object.entries(cached).sort((a, b) => a[1].used - b[1].used)) {
      if (total <= CACHE_CAP) break;
      if (info.ep === keepEp) continue;
      if (c) await c.delete(key); memory.delete(key);
      total -= info.size || 0; delete cached[key];
    }
    saveCached();
  }
  // Drop audio the Mac has replaced (a re-made episode has new keys) or removed.
  async function prune() {
    const live = new Set();
    for (const ep of episodes()) for (const s of ep.sections) live.add(cacheUrl(s));
    const c = hasCache ? await caches.open(CACHE) : null;
    for (const key of Object.keys(cached)) {
      if (live.has(key)) continue;
      if (c) await c.delete(key); memory.delete(key); delete cached[key];
    }
    if (c) for (const req of await c.keys()) if (!live.has(req.url)) await c.delete(req);
    saveCached();
  }
  const savedCount = ep => ep.sections.filter(s => cached[cacheUrl(s)]).length;
  const isSaved = ep => ep.sections.length > 0 && savedCount(ep) === ep.sections.length;
  async function forget(ep) {
    const c = hasCache ? await caches.open(CACHE) : null;
    for (const s of ep.sections) { const key = cacheUrl(s); if (c) await c.delete(key); memory.delete(key); delete cached[key]; }
    saveCached();
  }

  // ---- the player -----------------------------------------------------------------------------------
  const audio = document.createElement("audio");
  audio.preload = "auto"; audio.setAttribute("playsinline", "");
  document.body.append(audio);
  let ep = null, idx = 0, urls = [], loadToken = 0, lastSaved = 0, status = "", busy = "";
  let rate = LS.get("ep_rate", 1);
  let node = null, nodeFor = "";                     // the player's DOM, kept between renders so playback isn't disturbed

  // Object URLs for each section, made ahead so a section can start without waiting (needed for the lock screen).
  async function prepare(i) {
    if (!ep || i < 0 || i >= ep.sections.length || urls[i]) return urls[i];
    const which = ep;
    const blob = await fetchSection(which, which.sections[i]);
    if (which !== ep) return null;
    urls[i] = URL.createObjectURL(new Blob([blob], {type: "audio/mp4"}));
    return urls[i];
  }
  const keysOf = e => e.sections.map(s => s.key).join("|");
  function openEpisode(next) {
    if (ep && ep.id === next.id && keysOf(ep) === keysOf(next)) { ep = next; return; }
    if (ep && ep.id === next.id) {             // the Mac re-made this episode: start again from the new audio
      const at = {section: idx, t: audio.currentTime || 0};
      audio.pause(); urls.forEach(u => u && URL.revokeObjectURL(u));
      ep = next; urls = []; loadSection(at.section, at.t, false);
      return;
    }
    urls.forEach(u => u && URL.revokeObjectURL(u));
    ep = next; urls = []; status = ""; busy = "";
    const p = placeOf(ep.id);
    const start = p && !p.done ? p : {section: 0, t: 0};
    loadSection(start.section, start.t, false);
  }
  async function loadSection(i, t = 0, play = false) {
    if (!ep) return;
    idx = Math.min(Math.max(i, 0), ep.sections.length - 1);
    const token = ++loadToken;
    if (!urls[idx]) {
      status = "Loading this section…"; paint();
      try { await prepare(idx); } catch (e) { if (token === loadToken) { status = e.message === "signin" ? "Sign in (Sync now, above) to download this episode." : (e.message || "Couldn't load this section."); paint(); } return; }
      if (token !== loadToken) return;
    }
    status = "";
    audio.src = urls[idx];
    audio.playbackRate = rate;
    const seek = () => { try { audio.currentTime = Math.min(t, Math.max(0, (audio.duration || t + 1) - 0.25)); } catch {} };
    if (audio.readyState >= 1) seek(); else audio.addEventListener("loadedmetadata", seek, {once: true});
    if (play) audio.play().catch(() => paint());
    mediaSession();
    paint();
    prepare(idx + 1).catch(() => {});
  }
  function playPause() {
    if (!ep) return;
    if (audio.paused) { if (audio.src) audio.play().catch(() => {}); else loadSection(idx, 0, true); }
    else audio.pause();
  }
  function skip(sec) {
    if (!ep) return;
    const t = audio.currentTime + sec, len = audio.duration || 0;
    if (t < 0 && idx > 0) return loadSection(idx - 1, Math.max(0, (ep.sections[idx - 1].duration || 0) + t), !audio.paused);
    if (len && t > len && idx < ep.sections.length - 1) return loadSection(idx + 1, t - len, !audio.paused);
    audio.currentTime = Math.max(0, Math.min(t, len || t));
  }
  function paper(step) { if (ep) loadSection(idx + step, 0, !audio.paused); }
  function globalTime() {
    let g = audio.currentTime || 0;
    for (let i = 0; i < idx; i++) g += ep.sections[i].duration || 0;
    return g;
  }
  function seekGlobal(g) {
    let acc = 0;
    for (let i = 0; i < ep.sections.length; i++) {
      const d = ep.sections[i].duration || 0;
      if (g < acc + d || i === ep.sections.length - 1) {
        if (i === idx && audio.src) audio.currentTime = Math.max(0, g - acc); else loadSection(i, Math.max(0, g - acc), !audio.paused);
        return;
      }
      acc += d;
    }
  }
  function savePlace(done = false) {
    if (!ep) return;
    const last = places[ep.id] ? places[ep.id].at : "";
    places[ep.id] = done ? {section: 0, t: 0, at: stamp(last), done: true}
                         : {section: idx, t: Math.round((audio.currentTime || 0) * 100) / 100, at: stamp(last), done: false};
    LS.set("ep_places", places);
  }
  function mediaSession() {
    if (!("mediaSession" in navigator) || !ep) return;
    navigator.mediaSession.metadata = new MediaMetadata({title: sectionName(ep, idx), artist: ep.title, album: "Research Desk"});
    const h = {play: () => audio.play(), pause: () => audio.pause(), seekbackward: () => skip(-15), seekforward: () => skip(30),
               previoustrack: () => paper(-1), nexttrack: () => paper(1),
               seekto: d => { if (d && isFinite(d.seekTime)) audio.currentTime = d.seekTime; }};
    for (const [k, f] of Object.entries(h)) { try { navigator.mediaSession.setActionHandler(k, f); } catch {} }
  }
  function positionState() {
    if (!("mediaSession" in navigator) || !navigator.mediaSession.setPositionState || !isFinite(audio.duration)) return;
    try { navigator.mediaSession.setPositionState({duration: audio.duration, playbackRate: audio.playbackRate, position: Math.min(audio.currentTime, audio.duration)}); } catch {}
  }

  audio.addEventListener("timeupdate", () => {
    if (!ep) return;
    if (!audio.paused && Date.now() - lastSaved > SAVE_EVERY) { lastSaved = Date.now(); savePlace(); }
    tick();
  });
  audio.addEventListener("play", () => { if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing"; paint(); });
  audio.addEventListener("pause", () => {
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
    if (ep && !audio.ended) { savePlace(); D() && D().soon(); }
    paint();
  });
  audio.addEventListener("loadedmetadata", () => {
    const s = ep && ep.sections[idx];
    if (s && !s.duration && isFinite(audio.duration)) s.duration = audio.duration;
    positionState(); paint();
  });
  audio.addEventListener("ratechange", positionState);
  audio.addEventListener("seeked", positionState);
  audio.addEventListener("ended", () => {
    if (!ep) return;
    if (idx < ep.sections.length - 1) {
      const next = idx + 1;
      if (urls[next]) {                         // start the next section straight away, so it carries on when locked
        idx = next; audio.src = urls[next]; audio.playbackRate = rate; audio.play().catch(() => paint());
        mediaSession(); paint(); prepare(next + 1).catch(() => {});
      } else loadSection(next, 0, true);
      return;
    }
    savePlace(true); D() && D().soon(); paint();
  });

  // ---- transcript text: the same paragraphs and character offsets as the Mac player -------------------
  const paragraphs = text => (text || "").split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
  function inlineNodes(text) {
    const plain = text.replace(/\[\[[^\]|]*\|([^\]]*)\]\]/g, "$1").replace(/\[\[([^\]]*)\]\]/g, "$1");
    const out = [], re = /\*\*([^*]+)\*\*|\*([^*]+)\*/g;
    let at = 0, m;
    while ((m = re.exec(plain))) {
      if (m.index > at) out.push(document.createTextNode(plain.slice(at, m.index)));
      out.push(m[1] != null ? el("strong", null, m[1]) : el("em", null, m[2]));
      at = m.index + m[0].length;
    }
    if (at < plain.length) out.push(document.createTextNode(plain.slice(at)));
    return out;
  }

  // ---- views ----------------------------------------------------------------------------------------
  function list(v) {
    if (!episodes().length) {
      v.append(el("p", "empty", "No episodes yet. Episodes you make on your Mac show up here a minute or two later."));
      return;
    }
    if (ep && audio.src) {
      const now = el("a", "sheet eplaying"); now.href = "#episode/" + encodeURIComponent(ep.id);
      now.append(el("span", "k", audio.paused ? "Paused" : "Playing"), el("strong", null, sectionName(ep, idx)), el("span", null, ep.title));
      v.append(now);
    }
    const box = el("div", "eplist");
    for (const e of episodes()) {
      const a = el("a", "sheet eprow"); a.href = "#episode/" + encodeURIComponent(e.id);
      const pr = progress(e);
      a.append(el("h2", null, e.title));
      const meta = el("p", "epmeta");
      meta.append(el("span", null, e.date || ""), el("span", null, minutes(lengthOf(e))),
                  el("span", pr.done ? "done" : null, pr.done ? "Finished" : pr.started ? `${minutes(pr.left)} left` : "Not started"));
      if (isSaved(e)) meta.append(el("span", "saved", "Saved on this phone"));
      const qs = questionsFor(e).length;
      if (qs) meta.append(el("span", null, qs === 1 ? "1 question" : `${qs} questions`));
      a.append(meta);
      box.append(a);
    }
    v.append(box);
  }

  // Parts of the player that change while it plays; filled by build(), updated by paint() and tick().
  let ui = {};
  function build() {
    node = el("div", "player"); nodeFor = ep.id + "|" + (index.made_at || ""); ui = {};
    const back = el("a", "epback", "All episodes"); back.href = "#episodes";
    const head = el("div", "ephead");
    head.append(back, el("h2", null, ep.title));
    ui.saveRow = el("div", "epsave"); head.append(ui.saveRow);

    const deck = el("div", "sheet epdeck");
    ui.now = el("p", "epnow");
    ui.range = el("input"); ui.range.type = "range"; ui.range.min = "0"; ui.range.step = "1"; ui.range.setAttribute("aria-label", "Place in the episode");
    ui.range.oninput = () => { ui.at.textContent = fmt(Number(ui.range.value)); ui.dragging = true; };
    ui.range.onchange = () => { ui.dragging = false; seekGlobal(Number(ui.range.value)); };
    const times = el("div", "eptimes"); ui.at = el("span", null, "0:00"); ui.total = el("span", null, ""); times.append(ui.at, ui.total);
    const controls = el("div", "epcontrols");
    ui.play = button("epplay", "Play", playPause);
    controls.append(button("epbtn", "−15 s", () => skip(-15), "Back 15 seconds"), ui.play,
                    button("epbtn", "+30 s", () => skip(30), "Forward 30 seconds"));
    const row2 = el("div", "eprow2");
    const speed = el("label", "epspeed"); speed.append(el("span", null, "Speed"));
    const sel = el("select"); for (const r of RATES) { const o = el("option", null, `${r}×`); o.value = String(r); sel.append(o); }
    sel.value = String(rate); sel.onchange = () => { rate = Number(sel.value); audio.playbackRate = rate; LS.set("ep_rate", rate); };
    speed.append(sel);
    row2.append(button("linkish", "Previous paper", () => paper(-1)), speed, button("linkish", "Next paper", () => paper(1)));
    ui.status = el("p", "epstatus"); ui.status.setAttribute("role", "status");
    deck.append(ui.now, ui.range, times, controls, row2, ui.status);

    const text = el("div", "eptext");
    ui.paras = []; ui.qboxes = new Map(); ui.secs = [];
    ep.sections.forEach((s, i) => {
      const sec = el("section", "epsec"); sec.dataset.s = String(i);
      const h = el("h3", null, sectionName(ep, i));
      const from = button("linkish", "Play from here", () => loadSection(i, 0, true));
      const hd = el("div", "epsechead"); hd.append(h, from, el("span", "muted", fmt(s.duration)));
      sec.append(hd);
      const ps = paragraphs(s.text);
      if (!ps.length) sec.append(el("p", "muted", "No transcript for this section."));
      ps.forEach((p, j) => {
        const para = el("p", "tp"); para.dataset.s = String(i); para.dataset.p = String(j); para.append(...inlineNodes(p));
        para.onclick = () => { if (window.getSelection().isCollapsed) playFromPara(i, j); };
        const qb = el("div", "epqs"); ui.qboxes.set(`${i}:${j}`, qb);
        sec.append(para, qb); ui.paras.push(para);
      });
      text.append(sec); ui.secs.push(sec);
    });
    ui.lost = el("div", "epqs"); text.append(ui.lost);
    text.append(el("p", "muted small", "Tap a paragraph to play from there. Select words to add a question; your Mac copies questions to the episode's Questions note."));
    node.append(head, deck, text);
  }
  function weights(i) {
    const ps = ui.paras.filter(p => p.dataset.s === String(i));
    const lens = ps.map(p => p.textContent.length), sum = lens.reduce((a, b) => a + b, 0) || 1;
    let acc = 0;
    return ps.map((p, j) => { const start = acc / sum; acc += lens[j]; return {p, start, end: acc / sum}; });
  }
  function playFromPara(i, j) {
    const w = weights(i)[j], d = ep.sections[i].duration || 0;
    if (i === idx && audio.src) { audio.currentTime = w.start * (audio.duration || d); if (audio.paused) audio.play().catch(() => {}); }
    else loadSection(i, w.start * d, true);
  }
  let marked = null, userScrolled = 0;
  window.addEventListener("touchmove", () => { userScrolled = Date.now(); }, {passive: true});
  function tick() {
    if (!node || !ep || !node.isConnected) return;
    const total = lengthOf(ep), g = globalTime();
    ui.range.max = String(Math.max(1, Math.round(total)));
    if (!ui.dragging) { ui.range.value = String(Math.round(g)); ui.at.textContent = fmt(g); }
    ui.total.textContent = `-${fmt(Math.max(0, total - g))}`;
    const len = audio.duration || ep.sections[idx].duration || 0;
    const frac = len ? audio.currentTime / len : 0;
    const w = weights(idx), hit = w.find(x => frac < x.end) || w[w.length - 1];
    const p = hit ? hit.p : null;
    if (p !== marked) {
      if (marked) marked.classList.remove("now");
      marked = p;
      if (p) {
        p.classList.add("now");
        if (!audio.paused && Date.now() - userScrolled > 8000) {
          const r = p.getBoundingClientRect();
          if (r.top < 80 || r.bottom > window.innerHeight - 160) window.scrollBy({top: r.top - window.innerHeight * 0.3, behavior: "smooth"});
        }
      }
    }
  }
  function paint() {
    if (!node || !ep) return;
    ui.now.replaceChildren(el("span", "k", `${idx + 1} of ${ep.sections.length}`), el("strong", null, sectionName(ep, idx)));
    ui.play.textContent = audio.paused ? "Play" : "Pause";
    ui.play.setAttribute("aria-pressed", audio.paused ? "false" : "true");
    ui.status.textContent = busy || status;
    ui.secs.forEach((s, i) => s.classList.toggle("playing", i === idx));
    ui.saveRow.replaceChildren();
    const n = savedCount(ep);
    if (n === ep.sections.length && n) {
      ui.saveRow.append(el("span", "saved", "Saved on this phone"),
                        button("linkish", "Remove from this phone", async () => { await forget(ep); urlsKeepCurrent(); paint(); }));
    } else if (!busy) {
      ui.saveRow.append(button("linkish", n ? `Save on this phone (${n} of ${ep.sections.length} saved)` : "Save on this phone", saveAll));
    }
    paintQuestions();
    tick();
  }
  function urlsKeepCurrent() {
    urls.forEach((u, i) => { if (u && i !== idx) URL.revokeObjectURL(u); });
    urls = urls.map((u, i) => i === idx ? u : undefined);
  }
  async function saveAll() {
    const which = ep;
    try {
      for (let i = 0; i < which.sections.length; i++) {
        if (which !== ep) return;
        busy = `Saving ${i + 1} of ${which.sections.length}…`; paint();
        await fetchSection(which, which.sections[i]);
      }
      busy = ""; status = ""; D().toast("Saved on this phone. It plays without a connection.");
    } catch (e) {
      busy = ""; status = e.message === "signin" ? "Sign in (Sync now, above) to save this episode." : (e.message || "Couldn't save the episode.");
    }
    paint();
  }

  // ---- questions ------------------------------------------------------------------------------------
  let editing = null;            // {q, isNew}
  function paintQuestions() {
    if (!node) return;
    for (const box of ui.qboxes.values()) box.replaceChildren();
    ui.lost.replaceChildren();
    for (const q of questionsFor(ep)) {
      const box = ui.qboxes.get(`${q.section}:${q.para}`) || ui.lost;
      const card = el("div", "epq");
      if (q.quote) card.append(el("p", "quote", `“${q.quote}”`));
      card.append(el("p", null, q.text));
      if (q.answer) card.append(el("p", "answer", q.answer));
      const acts = el("div", "epqacts");
      acts.append(button("linkish", "Edit", () => openSheet(q, false)), button("linkish", "Delete", () => removeQuestion(q)));
      card.append(acts);
      box.append(card);
    }
  }
  function removeQuestion(q) {
    recordQuestion(ep, q, true); paint();
    const which = ep;
    D().toast("Question deleted.", {label: "Undo", run: () => { recordQuestion(which, q, false); if (ep === which) paint(); }});
  }
  // Character offsets of the selection inside one paragraph's text (the Mac player's rule).
  function selection() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount || !node || !node.isConnected) return null;
    const r = sel.getRangeAt(0), c = r.commonAncestorContainer;
    const p = (c.nodeType === 1 ? c : c.parentElement).closest(".tp");
    if (!p || !node.contains(p)) return null;
    const pre = document.createRange(); pre.selectNodeContents(p); pre.setEnd(r.startContainer, r.startOffset);
    const start = pre.toString().length, quote = r.toString();
    if (!quote.trim()) return null;
    return {section: Number(p.dataset.s), para: Number(p.dataset.p), start, end: start + quote.length, quote: quote.trim()};
  }
  const bar = el("div", "epaddq"); bar.hidden = true;
  const barBtn = button("btn lamp", "Add question", () => { const s = pending; hideBar(); if (s) openSheet(s, true); });
  bar.append(barBtn); document.body.append(bar);
  let pending = null, selTimer;
  function hideBar() { bar.hidden = true; pending = null; }
  document.addEventListener("selectionchange", () => {
    clearTimeout(selTimer);
    selTimer = setTimeout(() => { pending = selection(); bar.hidden = !pending || !!editing; }, 250);
  });

  const sheet = el("div", "epsheet"); sheet.hidden = true; sheet.setAttribute("role", "dialog"); sheet.setAttribute("aria-label", "Question");
  const sQuote = el("p", "quote"), sText = el("textarea"); sText.rows = 4; sText.placeholder = "Your question or note";
  const sSave = button("btn lamp", "Save question", saveSheet), sCancel = button("btn ghost", "Cancel", closeSheet);
  const sActs = el("div", "epsheetacts"); sActs.append(sSave, sCancel);
  sheet.append(sQuote, sText, sActs); document.body.append(sheet);
  function openSheet(q, isNew) {
    editing = {q, isNew, ep};
    sQuote.textContent = q.quote ? `“${q.quote}”` : ""; sText.value = isNew ? "" : (q.text || "");
    sSave.textContent = isNew ? "Save question" : "Save changes";
    sheet.hidden = false; bar.hidden = true; sText.focus();
  }
  function closeSheet() { sheet.hidden = true; editing = null; }
  function saveSheet() {
    const text = sText.value.trim();
    if (!text || !editing) { sText.focus(); return; }
    const {q, isNew, ep: which} = editing;
    recordQuestion(which, isNew ? {...q, id: hex(6), text, answer: ""} : {...q, text}, false);
    closeSheet(); window.getSelection().removeAllRanges();
    D().toast(isNew ? "Question saved. Your Mac adds it to the episode's Questions note." : "Question changed.");
    if (ep === which) paint();
  }

  // ---- entry points used by app.js ------------------------------------------------------------------
  function render(v, id) {
    if (!id) { list(v); return; }
    const e = byId(id);
    if (!e) { v.append(el("p", "empty", "That episode isn't on this phone yet.")); const a = el("a", "linkish", "All episodes"); a.href = "#episodes"; v.append(a); return; }
    const opening = !ep || ep.id !== e.id || !node || !node.isConnected;
    openEpisode(e);
    if (!node || nodeFor !== ep.id + "|" + (index.made_at || "")) build();
    v.append(node);
    paint();
    if (opening && idx > 0) requestAnimationFrame(() => {      // start where you left off, with its text in view
      const sec = ui.secs[idx], deck = node.querySelector(".epdeck");
      if (sec) window.scrollTo(0, sec.getBoundingClientRect().top + window.scrollY - (deck ? deck.offsetHeight : 0) - 12);
    });
  }
  window.DeskEpisodes = {
    sync, render, has: () => episodes().length > 0,
    title: id => (id && byId(id) ? "Episode" : "Episodes"),
  };
})();
