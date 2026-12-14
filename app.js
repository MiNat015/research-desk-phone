// Research Desk on the phone. It reads the snapshot your Mac writes to a hidden folder in your Google Drive, and writes
// its own decisions there as change records. It keeps working offline and catches up the next time it syncs.
(() => {
  "use strict";
  const CFG = window.DESK_CONFIG || {};
  const SCOPE = "https://www.googleapis.com/auth/drive.appdata";
  const API = "https://www.googleapis.com/drive/v3/files";
  const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
  const SNAPSHOT = "snapshot/triage.json";
  const EPISODE_MAX = 5;

  // ---- storage -------------------------------------------------------------------------------------
  const LS = {
    get(k, d = null) { try { const v = localStorage.getItem("desk." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { localStorage.setItem("desk." + k, JSON.stringify(v)); },
  };
  const hex = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => b.toString(16).padStart(2, "0")).join("");
  let device = LS.get("device");
  if (!device) { device = "phone-" + hex(6); LS.set("device", device); }
  let records = LS.get("records", []);         // every change this phone has made
  let snap = LS.get("snapshot");                // the last snapshot from the Mac
  let uploadedUpTo = LS.get("uploaded_upto", "");

  // ---- small helpers -------------------------------------------------------------------------------
  function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  let toastTimer;
  function toast(text, action) {
    document.querySelectorAll(".toast").forEach(t => t.remove());
    const t = el("div", "toast"); t.setAttribute("role", "status"); t.append(el("span", null, text));
    if (action) { const b = el("button", null, action.label); b.onclick = () => { t.remove(); action.run(); }; t.append(b); }
    document.body.append(t); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.remove(), action ? 9000 : 2600);
  }
  function ago(iso) {
    if (!iso) return "never";
    const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
    if (mins < 1) return "just now";
    if (mins < 60) return `${mins} min ago`;
    const h = Math.round(mins / 60); if (h < 24) return `${h} h ago`;
    const d = Math.round(h / 24); return d === 1 ? "yesterday" : `${d} days ago`;
  }
  const doiUrl = p => p.doi ? "https://doi.org/" + encodeURIComponent(p.doi).replace(/%2F/g, "/") : null;

  // Same time format as the Mac ("2026-12-14T10:19:54.335000+00:00"), always later than this phone's last change.
  function stamp() {
    let t = new Date().toISOString().replace("Z", "000+00:00");
    const last = records.length ? records[records.length - 1].at : "";
    if (t <= last) {
      const us = Date.parse(last.slice(0, 23) + "Z") * 1000 + Number(last.slice(23, 26)) + 1;
      t = new Date(Math.floor(us / 1000)).toISOString().slice(0, 23) + String(us % 1000).padStart(3, "0") + "+00:00";
    }
    return t;
  }

  // ---- state: the snapshot plus this phone's changes the Mac hasn't taken in yet ---------------------
  function state() {
    const papers = new Map(), dec = new Map(), pri = new Map();
    if (snap) {
      for (const list of [snap.batch.papers, snap.next, snap.read, snap.later]) for (const p of list || []) {
        if (!papers.has(p.id)) { papers.set(p.id, p); dec.set(p.id, p.decision || ""); if (p.priority) pri.set(p.id, p.priority); }
      }
    }
    const seen = (snap && snap.seen && snap.seen[device]) || "";
    for (const r of records) {
      if (r.at <= seen) continue;
      if (r.kind === "decision") dec.set(r.paper, r.value); else pri.set(r.paper, Number(r.value));
    }
    return {papers, dec, pri};
  }
  function placeOf(st, id) {
    const d = st.dec.get(id) || "";
    return d === "read" ? "read-" + (st.pri.get(id) || 2) : d || "triage";
  }

  function record(kind, paper, value) {
    records.push({id: hex(16), device, at: stamp(), kind, paper, value: String(value)});
    LS.set("records", records);
  }
  const PLACE_NAME = {"read-1": "Read first", "read-2": "Read", "read-3": "Read sometime", later: "Saved for later",
                      episode: "Episode batch", done: "Finished", skip: "Skipped", triage: "Back to triage"};
  function goTo(id, place) {
    if (place.startsWith("read-")) { record("decision", id, "read"); record("priority", id, place.slice(5)); }
    else record("decision", id, place === "triage" ? "" : place);
  }
  function move(id, place, said) {
    const st = state(), from = placeOf(st, id);
    if (place === from) return;
    if (place === "episode" && [...st.dec.values()].filter(v => v === "episode").length >= EPISODE_MAX) {
      toast(`The episode batch is full (${EPISODE_MAX}).`); return;
    }
    goTo(id, place);
    toast(said || `Moved to ${PLACE_NAME[place]}`, {label: "Undo", run: () => { goTo(id, from); toast("Undone"); render(); soon(); }});
    render(); soon();
  }

  // ---- Google sign-in and Drive ----------------------------------------------------------------------
  let token = null, tokenUntil = 0, tokenClient = null, syncing = false, lastError = null;
  const signedInBefore = () => LS.get("signed_in", false);

  function tokenClientReady() {
    if (tokenClient || !(window.google && google.accounts && google.accounts.oauth2) || !CFG.clientId) return !!tokenClient;
    tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: CFG.clientId, scope: SCOPE,
      callback: resp => {
        if (resp.error) { lastError = "Google sign-in didn't finish."; renderSync(); return; }
        token = resp.access_token; tokenUntil = Date.now() + (Number(resp.expires_in) || 3600) * 1000 - 60000;
        LS.set("signed_in", true); lastError = null; sync();
      },
    });
    return true;
  }
  function signIn() {
    if (!tokenClientReady()) { lastError = CFG.clientId ? "Google sign-in is still loading. Try again in a moment." : "This copy of the app has no Google client set."; renderSync(); return; }
    tokenClient.requestAccessToken({prompt: signedInBefore() ? "" : "consent"});
  }
  const haveToken = () => token && Date.now() < tokenUntil;

  async function drive(method, url, params, headers, body) {
    const u = new URL(url); for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, v);
    const res = await fetch(u, {method, headers: {...(headers || {}), Authorization: "Bearer " + token}, body});
    if (res.status === 401) { token = null; throw new Error("signin"); }
    if (!res.ok) throw new Error(`Google Drive answered ${res.status}.`);
    return res;
  }
  async function listFiles() {
    const newest = new Map(); let pageToken = "";
    do {
      const params = {spaces: "appDataFolder", pageSize: "1000", fields: "nextPageToken,files(id,name,modifiedTime)"};
      if (pageToken) params.pageToken = pageToken;
      const page = await (await drive("GET", API, params)).json();
      for (const f of page.files || []) if (!newest.has(f.name) || f.modifiedTime > newest.get(f.name).modifiedTime) newest.set(f.name, f);
      pageToken = page.nextPageToken || "";
    } while (pageToken);
    return newest;
  }
  async function writeFile(files, name, text) {
    const f = files.get(name);
    if (f) { await drive("PATCH", `${UPLOAD}/${f.id}`, {uploadType: "media"}, {"Content-Type": "application/octet-stream"}, text); return; }
    const b = hex(12);
    const body = `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({name, parents: ["appDataFolder"]})}` +
                 `\r\n--${b}\r\nContent-Type: application/octet-stream\r\n\r\n${text}\r\n--${b}--\r\n`;
    await drive("POST", UPLOAD, {uploadType: "multipart", fields: "id"}, {"Content-Type": `multipart/related; boundary=${b}`}, body);
  }

  async function sync() {
    if (syncing) return;
    if (!haveToken()) { renderSync(); return; }
    syncing = true; renderSync();
    try {
      const files = await listFiles();
      const newer = records.filter(r => r.at > uploadedUpTo);
      for (const month of [...new Set(newer.map(r => r.at.slice(0, 7)))]) {
        const lines = records.filter(r => r.at.startsWith(month)).map(r => JSON.stringify(r)).join("\n") + "\n";
        await writeFile(files, `changes/${device}/${month}.jsonl`, lines);
      }
      if (newer.length) { uploadedUpTo = newer[newer.length - 1].at; LS.set("uploaded_upto", uploadedUpTo); }
      if (files.has(SNAPSHOT)) {
        const got = await (await drive("GET", `${API}/${files.get(SNAPSHOT).id}`, {alt: "media"})).json();
        if (got && got.version === 1 && got.batch) { snap = got; LS.set("snapshot", snap); }
      }
      LS.set("synced_at", new Date().toISOString()); lastError = null;
    } catch (e) {
      lastError = e.message === "signin" ? null : (e.message || "Sync failed.");
    } finally {
      syncing = false; render();
    }
  }
  let soonTimer;
  function soon() { clearTimeout(soonTimer); soonTimer = setTimeout(sync, 1500); }

  // ---- views ---------------------------------------------------------------------------------------
  let view = location.hash === "#reading" ? "reading" : "triage", openAbstract = false;
  const QUESTIONS = [["decision", "Decision"], ["baseline", "Baseline"], ["external", "External"], ["outcome", "Outcome"], ["code", "Code"]];
  const MARK = {"yes": "✓", "no": "✗", "not stated": "?"};

  function renderSync() {
    const box = document.getElementById("syncline"); box.replaceChildren();
    const waiting = records.filter(r => r.at > uploadedUpTo).length;
    if (syncing) { box.append(el("span", null, "Syncing…")); return; }
    const said = waiting === 1 ? "1 change waiting to sync." : waiting ? `${waiting} changes waiting to sync.` : `Synced ${ago(LS.get("synced_at"))}.`;
    if (lastError) box.append(el("span", null, lastError));
    else if (signedInBefore()) box.append(el("span", null, said));
    if (!haveToken() && snap) { const b = el("button", null, "Sync now"); b.onclick = signIn; box.append(b); }
    if (snap && snap.made_at) box.append(el("span", null, `Lists from your Mac, ${ago(snap.made_at)}.`));
  }

  function welcome(v) {
    const w = el("section", "sheet welcome");
    w.append(el("h2", null, "Connect to your desk"),
             el("p", null, "Sign in with the Google account your Mac syncs to. The app only sees its own hidden folder in your Drive, nothing else."));
    const b = el("button", "btn lamp", "Sign in with Google"); b.onclick = signIn; w.append(b);
    v.append(w);
  }

  function card(p, st) {
    const c = el("article", "sheet card"); c.setAttribute("aria-label", p.title);
    const src = el("div", "src"); src.append(el("span", null, p.journal || ""), el("span", null, p.pub_date || "")); c.append(src);
    c.append(el("h2", null, p.title || "(untitled)"));
    const k = p.card;
    if (k) {
      c.append(el("p", "summary", k.summary));
      if (k.why) { const w = el("p", "why"); if (k.aim && k.aim !== "none") w.append(el("b", null, (snap.aims || {})[k.aim] || k.aim)); w.append(document.createTextNode(k.why)); c.append(w); }
      const ul = el("ul", "checks");
      for (const [key, label] of QUESTIONS) {
        const a = (k.answers || {})[key] || {answer: "not stated"};
        const li = el("li", a.answer === "yes" ? "yes" : a.answer === "no" ? "no" : "", label); li.append(el("span", null, MARK[a.answer] || "?")); ul.append(li);
      }
      c.append(ul);
    } else c.append(el("p", "nocard", "No card for this paper yet. The abstract is below."));
    const links = el("div", "links");
    const ab = el("button", null, openAbstract || !k ? "Hide abstract" : "Show abstract");
    ab.onclick = () => { openAbstract = !(openAbstract || !k); render(); }; links.append(ab);
    const url = doiUrl(p); if (url) { const a = el("a", null, "Open paper"); a.href = url; a.target = "_blank"; a.rel = "noopener"; links.append(a); }
    c.append(links);
    if (openAbstract || !k) c.append(el("p", "abstract", p.abstract || "No abstract available."));
    // swipe right to read, left to skip
    let x0 = null, dx = 0;
    c.addEventListener("pointerdown", e => { if (e.pointerType !== "touch") return; x0 = e.clientX; dx = 0; c.classList.add("dragging"); });
    c.addEventListener("pointermove", e => { if (x0 == null) return; dx = e.clientX - x0; c.style.transform = `translateX(${dx}px) rotate(${dx / 60}deg)`; });
    const end = () => { if (x0 == null) return; c.classList.remove("dragging"); c.style.transform = ""; x0 = null;
                        if (dx > 110) decide(p.id, "read-2"); else if (dx < -110) decide(p.id, "skip"); };
    c.addEventListener("pointerup", end); c.addEventListener("pointercancel", end);
    return c;
  }
  function decide(id, place) {
    const said = {"read-1": "Marked read first", "read-2": "Marked read", later: "Saved for later", skip: "Skipped", episode: "Added to the episode batch"}[place];
    openAbstract = false; move(id, place, said);
  }

  function triage(v, st) {
    const left = snap.batch.papers.filter(p => !st.dec.get(p.id));
    const ahead = left.length ? [] : (snap.next || []).filter(p => !st.dec.get(p.id));
    const p = left[0] || ahead[0];
    document.getElementById("aside").textContent = snap.batch.id ? `Batch ${snap.batch.id}` : "";
    if (!p) {
      const w = el("section", "sheet welcome");
      w.append(el("h2", null, "All clear"), el("p", null, "Nothing left to triage. New papers arrive after your Mac's next weekly update."));
      v.append(w); return;
    }
    v.append(el("p", "progress", left.length ? `${left.length} of ${snap.batch.size || snap.batch.papers.length} left in this batch`
                                             : `Batch cleared. These are next; your Mac makes them the next batch when it syncs.`));
    v.append(card(p, st));
    const acts = el("div", "actions");
    for (const [label, place, cls] of [["Read first", "read-1", "teal"], ["Read", "read-2", ""], ["Later", "later", ""],
                                       ["Skip", "skip", ""], ["Episode", "episode", ""]]) {
      const b = el("button", "btn " + cls, label); b.onclick = () => decide(p.id, place); acts.append(b);
    }
    v.append(acts);
  }

  function moveMenu(id, st) {
    const sel = el("select", "move"); sel.setAttribute("aria-label", "Move to another list");
    const head = el("option", null, "Move to…"); head.value = ""; head.disabled = true; head.selected = true; sel.append(head);
    const here = placeOf(st, id);
    for (const [v, label] of Object.entries(PLACE_NAME)) { const o = el("option", null, v === here ? `${label} (now)` : label); o.value = v; o.disabled = v === here; sel.append(o); }
    sel.onchange = () => { const v = sel.value; sel.value = ""; move(id, v); };
    return sel;
  }
  function reading(v, st) {
    document.getElementById("aside").textContent = "";
    const groups = [["Read first", id => placeOf(st, id) === "read-1"], ["Read", id => placeOf(st, id) === "read-2" || st.dec.get(id) === "episode"],
                    ["Read sometime", id => placeOf(st, id) === "read-3"], ["Saved for later", id => st.dec.get(id) === "later"]];
    for (const [title, test] of groups) {
      const ps = [...st.papers.values()].filter(p => test(p.id));
      if (!ps.length && title !== "Read first") continue;
      const g = el("section", "group"); const h = el("h2", null, title); h.append(el("span", "c", String(ps.length))); g.append(h);
      const sheet = el("div", "sheet");
      if (!ps.length) sheet.append(el("p", "empty", "Nothing here yet."));
      for (const p of ps) {
        const r = el("div", "paper-row"); const t = el("div", "t"); const url = doiUrl(p);
        if (url) { const a = el("a", null, p.title); a.href = url; a.target = "_blank"; a.rel = "noopener"; t.append(a); } else t.textContent = p.title;
        r.append(t, el("div", "m", [p.journal, p.pub_date].filter(Boolean).join(", ")));
        if (p.card && p.card.summary) r.append(el("div", "why", p.card.summary));
        const acts = el("div", "acts"); const done = el("button", "btn", "Finished"); done.onclick = () => move(p.id, "done", "Marked finished");
        acts.append(moveMenu(p.id, st), done); r.append(acts); sheet.append(r);
      }
      g.append(sheet); v.append(g);
    }
  }

  const ICONS = {triage: ["M6 10.5h12v9H6z", "M7.5 7.5h9", "M9 4.5h6"], reading: ["M7 4h10v16l-5-3.5L7 20z"]};
  function icon(name) {
    const NS = "http://www.w3.org/2000/svg", s = document.createElementNS(NS, "svg");
    for (const [k, v] of Object.entries({viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "1.7",
                                         "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true"})) s.setAttribute(k, v);
    for (const d of ICONS[name]) { const p = document.createElementNS(NS, "path"); p.setAttribute("d", d); s.append(p); }
    return s;
  }
  function tabs(st) {
    const nav = document.getElementById("tabs"); nav.replaceChildren();
    const left = snap ? snap.batch.papers.filter(p => !st.dec.get(p.id)).length : 0;
    const toRead = snap ? [...st.papers.keys()].filter(id => ["read", "episode"].includes(st.dec.get(id))).length : 0;
    for (const [k, label, n] of [["triage", "Triage", left], ["reading", "Reading", toRead]]) {
      const a = el("a"); a.href = "#" + k; if (k === view) a.setAttribute("aria-current", "page");
      a.append(icon(k), el("span", null, label));
      if (n) a.append(el("span", "count", String(n)));
      nav.append(a);
    }
  }

  function render() {
    const v = document.getElementById("view"); v.replaceChildren();
    document.getElementById("title").textContent = view === "reading" ? "Reading list" : "Triage";
    renderSync();
    if (!snap) { tabs({dec: new Map(), papers: new Map()}); if (!signedInBefore() || !haveToken()) welcome(v); else v.append(el("p", "empty", "Waiting for your Mac to share its lists.")); return; }
    const st = state(); tabs(st);
    (view === "reading" ? reading : triage)(v, st);
  }

  window.addEventListener("hashchange", () => { view = location.hash === "#reading" ? "reading" : "triage"; render(); window.scrollTo(0, 0); });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") sync(); });
  setInterval(() => { if (document.visibilityState === "visible") sync(); }, 60000);
  render();
  window.DeskPhone = {state: () => state(), records: () => records, device: () => device};
})();
