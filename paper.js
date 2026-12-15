// A paper you can open in place: its card, abstract and links, and plain buttons to move it to another list.
// Shared by the Mac pages and the phone app, so both behave the same.
(() => {
  "use strict";
  const QUESTIONS = [["decision", "Decision", "Names a clinical decision or discovery it changes"],
                     ["baseline", "Baseline", "Compares against standard care or a strong simple baseline"],
                     ["external", "External", "Validated beyond its own data (external, prospective or randomised)"],
                     ["outcome", "Outcome", "Judged on an outcome that matters"],
                     ["code", "Code", "Code or weights shared"]];
  const MARK = {"yes": "✓", "no": "✗", "not stated": "?"};
  const LEVELS = [["read-1", "Read first"], ["read-2", "Read"], ["read-3", "Sometime"]];
  const OTHERS = [["later", "Later"], ["episode", "Episode"], ["skip", "Skip"], ["done", "Finished"]];

  function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  const doiUrl = p => p.doi ? "https://doi.org/" + encodeURIComponent(p.doi).replace(/%2F/g, "/") : null;
  function ext(href, text) { const a = el("a", null, text); a.href = href; a.target = "_blank"; a.rel = "noopener"; return a; }

  // The card: summary, why it matters, the five checks, then abstract and links.
  function details(p, aims, opts = {}) {
    const box = el("div", "pdetail");
    const c = p.card;
    if (c) {
      box.append(el("p", "summary", c.summary));
      if (c.why) {
        const w = el("p", "why");
        if (c.aim && c.aim !== "none") w.append(el("b", null, (aims || {})[c.aim] || c.aim));
        w.append(document.createTextNode(c.why)); box.append(w);
      }
      const ul = el("ul", "checks"); ul.setAttribute("aria-label", "What the abstract says");
      for (const [key, label, question] of QUESTIONS) {
        const a = (c.answers || {})[key] || {answer: "not stated", evidence: ""};
        const li = el("li", a.answer === "yes" ? "yes" : a.answer === "no" ? "no" : "", label);
        li.append(el("span", null, MARK[a.answer] || "?"));
        li.title = question + ": " + a.answer + (a.evidence ? ` (“${a.evidence}”)` : "");
        ul.append(li);
      }
      box.append(ul);
    } else {
      box.append(el("p", "nocard", "No card for this paper yet. The abstract is below."));
    }
    const abstract = el("p", "abstract", p.abstract || "No abstract available.");
    abstract.hidden = !!c && !opts.abstractOpen;
    const links = el("div", "links");
    if (c) {
      const ab = el("button", null, abstract.hidden ? "Show abstract" : "Hide abstract");
      ab.setAttribute("aria-expanded", String(!abstract.hidden));
      ab.onclick = () => { abstract.hidden = !abstract.hidden; ab.textContent = abstract.hidden ? "Show abstract" : "Hide abstract";
                           ab.setAttribute("aria-expanded", String(!abstract.hidden)); };
      links.append(ab);
    }
    const url = doiUrl(p); if (url) links.append(ext(url, "Open paper"));
    if (p.oa_pdf_url && /^https?:\/\//.test(p.oa_pdf_url)) links.append(ext(p.oa_pdf_url, "Open-access PDF"));
    box.append(links, abstract);
    return box;
  }

  // Plain buttons for every list; the one the paper is in now is marked.
  function placePicker(here, onPick) {
    const box = el("div", "pmove");
    const group = (items, label) => {
      const g = el("div", "pgroup"); g.setAttribute("role", "group"); g.setAttribute("aria-label", label);
      for (const [place, text] of items) {
        const b = el("button", "pbtn", text);
        b.setAttribute("aria-pressed", String(place === here));
        b.onclick = () => { if (place !== here) onPick(place); };
        g.append(b);
      }
      return g;
    };
    box.append(group(LEVELS, "Reading priority"), group(OTHERS, "Move to another list"));
    return box;
  }

  // A row that opens in place. `here` is the paper's list now ("read-2", "later", ...).
  function row(p, o) {
    const r = el("div", "prow" + (o.open ? " open" : "")); r.id = "paper-" + p.id;
    const head = el("button", "phead"); head.setAttribute("aria-expanded", String(!!o.open));
    head.append(el("span", "t", p.title || "(untitled)"));
    const aim = p.card && p.card.aim && p.card.aim !== "none" ? ((o.aims || {})[p.card.aim] || p.card.aim) : null;
    head.append(el("span", "m", [p.journal, p.pub_date, aim].filter(Boolean).join(", ")));
    if (!o.open && p.card && p.card.summary) head.append(el("span", "s", p.card.summary));
    head.onclick = () => o.onToggle(p.id);
    r.append(head);
    if (o.open) r.append(details(p, o.aims), placePicker(o.here, place => o.onPick(place)));
    return r;
  }

  // Suggested episodes: small groups of related papers from the reading list, each ready to send to the episode batch.
  // o: {byId: Map, inEpisode(id), onUse(ids), onOpen(id), making, error, onAgain (optional)}
  function groups(list, o) {
    const sec = el("section", "egroups"); sec.setAttribute("aria-label", "Suggested episodes");
    const head = el("div", "ehead");
    head.append(el("h2", null, "Suggested episodes"));
    if (o.onAgain && !o.making) { const b = el("button", "linkish", "Suggest again"); b.onclick = o.onAgain; head.append(b); }
    sec.append(head);
    const shown = list.map(g => ({...g, ids: g.ids.filter(id => o.byId.has(id))})).filter(g => g.ids.length >= 2);
    if (o.making) sec.append(el("p", "ehelp", "Grouping your reading list…"));
    else if (o.error && !shown.length) sec.append(el("p", "ehelp", o.error));
    else if (!shown.length) sec.append(el("p", "ehelp", "No groups yet. They appear when your reading list has related papers."));
    else sec.append(el("p", "ehelp", "Related papers from your reading list, about 10 minutes each."));
    const wrap = el("div", "elist");
    for (const g of shown) {
      const c = el("article", "sheet egroup");
      c.append(el("h3", null, g.theme), el("p", "emeta", `${g.ids.length} papers, about ${3 * g.ids.length} min`));
      if (g.why) c.append(el("p", "ewhy", g.why));
      const ul = el("ul", "etitles");
      for (const id of g.ids) {
        const li = el("li"); const b = el("button", null, o.byId.get(id).title || id);
        if (o.inEpisode(id)) li.className = "in";
        b.onclick = () => o.onOpen(id); li.append(b); ul.append(li);
      }
      c.append(ul);
      if (g.ids.every(id => o.inEpisode(id))) c.append(el("p", "edone", "In the episode batch"));
      else { const use = el("button", "btn lamp", "Use these"); use.onclick = () => o.onUse(g.ids); c.append(use); }
      wrap.append(c);
    }
    sec.append(wrap);
    return sec;
  }

  window.DeskPaper = {details, placePicker, row, groups, doiUrl};
})();
