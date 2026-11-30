/* AI tone (tankgtone fork of UltraRig).
 *
 * Describe a tone in words; the tankgtone AI tone generator builds an UltraRig chain from the effects, captures and cab IRs that are
 * on THIS pedal and returns it as a standard "ultrarig-preset" document. The page loads it straight away with its own importer
 * (pioImport: every value clamped to the pedal's ranges, blocks that don't fit in CPU stay off), so the new sound plays at once. It
 * stays unsaved until you save it to a slot, like an imported preset: your saved presets are never touched.
 *
 * Runs after the main script and uses its globals: S, DEMO, T, toast, lookOf, plabel, pioImport, pioLib, PIO_LIBEND, PIO_DEMO_LIBS,
 * pioSendLive, pioSaveFile, pioFileName, edCount, bleRo, BLE_RO_NOTE, APP.
 *
 * The AI runs in tankgtone (it holds the API key; the page never sees it):
 *   python -m tankgtone ui          then open http://127.0.0.1:8765/ultrarig/
 * Opened from disk (web/tankg.html) the page calls http://127.0.0.1:8765 instead (changeable under "AI server").
 */
(function () {
  "use strict";
  if (typeof S === "undefined" || typeof pioImport !== "function") return;   /* (a page without the preset importer: nothing to hook into) */

  const SRV_KEY = "ultrarig.aiServer", OPT_KEY = "ultrarig.aiOpts", DEF_SRV = "http://127.0.0.1:8765", TIMEOUT_MS = 480000;   /* (free models think slowly and may be retried one after another) */
  const sameOrigin = /^https?:$/.test(location.protocol) && /^\/ultrarig(\/|$)/.test(location.pathname);
  const store = { get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* private window: only for this visit */ } } };
  const server = () => sameOrigin ? "" : (store.get(SRV_KEY, DEF_SRV) || DEF_SRV).replace(/\/+$/, "");
  const opts = (() => { try { return Object.assign({ auto: true, cur: false, fit: true }, JSON.parse(store.get(OPT_KEY, "{}"))); } catch (e) { return { auto: true, cur: false }; } })();
  const saveOpts = () => store.set(OPT_KEY, JSON.stringify(opts));
  const tr = (s, v) => (typeof T === "function" ? T(s, v) : s);
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const $id = id => document.getElementById(id);

  const EXAMPLES = ["Warm 70s blues lead, light spring reverb", "Tight modern metal rhythm, no effects", "Edge of breakup with a slapback delay",
    "Shimmery ambient clean pad", "Fuzzy stoner doom", "Funky clean with auto-wah"];
  const ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8L12 3Zm6.5 10l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9.9-2.1ZM6 15l.7 1.6 1.6.7-1.6.7L6 19.6l-.7-1.6-1.6-.7 1.6-.7L6 15Z" fill="currentColor"/></svg>';

  /* ---------- fit heavy presets to the pedal's CPU, on every import (tankgtone presetfit.py, same rules) ----------
   * The effects' room wanders (a Tank-G v2 on alpha 13.1: ~31-43 k ticks, usually 34-39 k) and a heavy scene that needs ~39 k then
   * loads with blocks left off, drops to mono or stutters. Before the preset loads: estimate each scene (catalogue cost x 1.40 mono /
   * 1.55 stereo, measured on the pedal) against 85 % of the room; where it's over, oversampling off on the drives, biggest saving first
   * (what "Ease it" does, for every scene, before the stutter); if a scene is still too heavy in mono, a costly effect at <= 10 % mix
   * goes off. Never an audible effect. Returns { text, notes }. Off with the panel's "Fit heavy presets" switch. */
  const FIT = { mono: 1.40, stereo: 1.55, target: 0.85, practice: 33500, quietMix: 10,
    quiet: new Set(["cloud", "shimmer", "reverb2", "hybrid", "plate", "spring", "spectral", "reverb", "delay", "chorus", "flanger", "doubler", "pitchpro"]) };
  function urFitPreset(text) {
    let doc; try { doc = JSON.parse(text); } catch (e) { return { text, notes: [] }; }
    if (!doc || doc.format !== "ultrarig-preset" || !Array.isArray(doc.presets) || !S.types) return { text, notes: [] };
    /* a fixed budget, not the live reading: the room swings by thousands of ticks from one second to the next (and dips while a
     * preset loads), so the same preset must always be fitted the same way. 33,500 = the low end measured while practising */
    const budget = FIT.practice;
    const osDef = t => { const q = (t.params || []).find(x => x.name === "os_n"); return q ? q.def : undefined; };
    const cost = (t, p) => {
      if (!t) return 0;
      if (t.os && Array.isArray(t.os.cost) && Array.isArray(t.os.tiers)) {
        const v = p && p.os_n != null ? p.os_n : osDef(t), k = t.os.tiers.indexOf(v);
        return t.os.cost[k >= 0 ? k : Math.max(0, t.os.tiers.findIndex(x => x >= (v || 0)))] || t.cost || 0;
      }
      return t.cost || 0;
    };
    const notes = [];
    for (const pre of doc.presets) {
      const snd = pre && pre.sound; if (!snd || !Array.isArray(snd.chain)) continue;
      const blocks = snd.chain.filter(b => b && b.type), byId = new Map(blocks.map(b => [b.id, b]));
      const factor = snd.stereo === false ? FIT.mono : FIT.stereo;
      const baseOn = new Map(blocks.map(b => [b.id, b.on !== false])), baseP = new Map(blocks.map(b => [b.id, (b.params = b.params || {})]));
      const states = [];
      for (const sc of Array.isArray(snd.scenes) ? snd.scenes : []) {          /* every scene gets its own copy of the ORIGINAL settings first */
        const sb = sc.blocks = sc.blocks || {}, on = new Map(), p = new Map();
        for (const b of blocks) { const e = sb[b.id] = sb[b.id] || {}; if (e.on === undefined) e.on = baseOn.get(b.id); on.set(b.id, e.on !== false); p.set(b.id, (e.params = e.params || { ...baseP.get(b.id) })); }
        states.push({ label: sc.name || "Scene " + ((sc.index || 0) + 1), on, p, off: id => { sb[id].on = false; } });
      }
      states.unshift({ label: "", on: new Map(baseOn), p: baseP, off: id => { byId.get(id).on = false; } });
      for (const st of states) {
        const est = () => factor * blocks.reduce((a, b) => a + (st.on.get(b.id) ? cost(S.types[b.type], st.p.get(b.id)) : 0), 0);
        const eased = [], quiet = [];
        while (est() > budget * FIT.target) {
          let best = null;
          for (const b of blocks) {
            const t = S.types[b.type], p = st.p.get(b.id);
            if (!st.on.get(b.id) || !t || !t.os || !Array.isArray(t.os.cost)) continue;
            const offV = t.os.tiers[0], cur = p.os_n != null ? p.os_n : osDef(t); if (cur === offV) continue;
            const s = cost(t, p) - t.os.cost[0]; if (s > 0 && (!best || s > best.s)) best = { s, b, offV };
          }
          if (!best) break;
          st.p.get(best.b.id).os_n = best.offV; eased.push(lookOf(best.b.type).name);
        }
        while (est() / factor * FIT.mono > budget) {
          let best = null;
          for (const b of blocks) {
            const p = st.p.get(b.id), mix = p.mezcla_pct, c = cost(S.types[b.type], p);
            if (st.on.get(b.id) && FIT.quiet.has(b.type) && mix != null && mix <= FIT.quietMix && (!best || c > best.c)) best = { c, b, mix };
          }
          if (!best) break;
          st.on.set(best.b.id, false); st.off(best.b.id); quiet.push(`${lookOf(best.b.type).name} (${best.mix}% mix)`);
        }
        const where = st.label ? st.label + ": " : "";
        if (eased.length) notes.push(where + T("oversampling off on {list}", { list: eased.join(", ") }));
        if (quiet.length) notes.push(where + T("switched off {list}: barely audible", { list: quiet.join(", ") }));
        if (est() / factor * FIT.mono > budget) notes.push(where + T("still too heavy for this pedal: turn off one effect in this scene"));
      }
    }
    return notes.length ? { text: JSON.stringify(doc), notes: [...new Set(notes)] } : { text, notes };
  }
  window.urFitPreset = text => opts.fit === false ? { text, notes: [] } : urFitPreset(text);

  /* ---------- the tuner: say how to fix "no memory" (alpha 13.1's tuNoMem only says it happened) ----------
   * The tuner needs ~7 KB in one piece from the memory the preset's delays and reverbs use. Measured on a Tank-G v2 (M5.96): a preset
   * with a delay, a Shimmer, a Cloud and a Pitch Pro left 5.5 KB and the tuner stayed silent; with Bluetooth music's memory given to
   * the effects (+21 KB) every preset left >= 10 KB and the tuner always started. */
  if (typeof tuNoMem === "function" && typeof TU_NOMEM === "string") {
    const tuNoMem0 = tuNoMem;
    tuNoMem = on => {
      tuNoMem0(on);
      const st = document.getElementById("tuStat");
      if (on && st && !(S.btm && S.btm.fboot)) st.textContent = tr(TU_NOMEM) + " " + tr("To fix it for every preset: Settings › Connections › Bluetooth music › tick \"Give its memory to effects\", then switch the pedal off and on.");
    };
  }

  /* ---------- the button and the panel ---------- */
  const btn = document.createElement("button");
  btn.type = "button"; btn.className = "aiBtn"; btn.id = "aiBtn"; btn.title = tr("Describe a tone and let AI build it"); btn.setAttribute("aria-haspopup", "dialog");
  btn.innerHTML = ICON + '<span class="tx">AI TONE</span>';
  const anchor = $id("fswBtn") || $id("tunerBtn");
  if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(btn, anchor); else return;

  const m = document.createElement("div");
  m.className = "modal"; m.id = "aim"; m.setAttribute("role", "dialog"); m.setAttribute("aria-modal", "true"); m.setAttribute("aria-labelledby", "aiT");
  m.innerHTML = `<div class="box">
  <div class="aihd"><div><h2 id="aiT">AI Tone <span class="tag">Beta</span></h2><div class="sub">Describe a sound. AI builds it from the effects, captures and IRs on your pedal, and it plays straight away. Save it to a slot to keep it.</div></div>
    <span class="grow"></span><button class="btn ico" id="aiX" title="Close (Esc)" aria-label="Close"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></button></div>
  <label class="sr-only" for="aiPrompt">Describe the tone</label>
  <textarea id="aiPrompt" maxlength="2000" placeholder="e.g. Early Van Halen brown sound, a touch of plate reverb"></textarea>
  <div class="aiex" id="aiEx" role="group" aria-label="Examples"></div>
  <div class="aisrc">
    <div class="aisrch">From a recording <span>optional · tankgtone listens to it and measures the tone</span></div>
    <div class="srow">
      <input type="text" id="aiLink" spellcheck="false" placeholder="Paste a YouTube link" aria-label="YouTube link or audio file path">
      <input type="text" id="aiStart" spellcheck="false" placeholder="Start 1:32" aria-label="Start time (optional)" title="Analyse only this part, e.g. the solo. Faster and more accurate than a whole song.">
      <input type="text" id="aiEnd" spellcheck="false" placeholder="End 1:48" aria-label="End time (optional)">
    </div>
    <label class="sep" title="Isolates the guitar from vocals, bass and drums first. Takes longer, but measures the guitar instead of the whole mix."><input type="checkbox" id="aiSep" checked> Separate the guitar from the mix (slower, more accurate)</label>
  </div>
  <div class="aiopts">
    <label title="Off: show the result first and load it with a click"><input type="checkbox" id="aiAuto"> Load it on the pedal right away</label>
    <label title="The AI changes the chain that is playing instead of starting from scratch (e.g. &quot;less gain, more delay&quot;)"><input type="checkbox" id="aiCur"> Adjust what's playing</label>
    <label title="Every preset you import or generate: where a scene is too heavy for the pedal's CPU, oversampling goes off on its drives (like Ease it), so every effect keeps playing. Never removes an audible effect."><input type="checkbox" id="aiFit"> Fit heavy presets to my pedal</label>
  </div>
  <div class="aiwork" id="aiWork" role="status" aria-live="polite"><span id="aiWorkTx">Building your tone…</span><span class="bar"><i></i></span></div>
  <div class="aierr" id="aiErr" role="alert"></div>
  <div class="aires" id="aiRes" aria-live="polite"></div>
  <div class="ait3k"><div><b>Need a better amp capture?</b><span id="aiT3kTx">Pick a NAM capture on TONE3000 with your account. It goes straight into a free capture slot.</span></div><button class="btn" id="aiT3k" type="button">Find a capture on TONE3000</button></div>
  <div class="aifoot"><span class="ainote" id="aiNote"></span><span class="grow"></span><button class="btn" id="aiCancel">Close</button><button class="btn primary" id="aiGo">Generate</button></div>
  <details class="aisrv" id="aiSrv"><summary>AI server</summary><div id="aiSrvBody"></div></details>
</div>`;
  document.body.appendChild(m);
  if (typeof i18nApply === "function") { try { i18nApply(m); i18nApply(btn); } catch (e) { /* English stays */ } }

  const ex = $id("aiEx");
  for (const s of EXAMPLES) { const b = document.createElement("button"); b.type = "button"; b.textContent = s; b.onclick = () => { $id("aiPrompt").value = s; $id("aiPrompt").focus(); }; ex.appendChild(b); }
  $id("aiAuto").checked = !!opts.auto; $id("aiCur").checked = !!opts.cur;
  $id("aiAuto").onchange = e => { opts.auto = e.target.checked; saveOpts(); };
  $id("aiCur").onchange = e => { opts.cur = e.target.checked; saveOpts(); };
  $id("aiFit").checked = opts.fit !== false;
  $id("aiFit").onchange = e => { opts.fit = e.target.checked; saveOpts(); };

  let open = false, busyNow = false, ctl = null, last = null, back = null;
  function openPanel() {
    if (open) return;
    open = true; back = document.activeElement; m.classList.add("on");
    renderSrv(); setTimeout(() => $id("aiPrompt").focus(), 0);
  }
  function closePanel() {
    if (!open) return;
    if (ctl) { ctl.abort(); ctl = null; }
    open = false; m.classList.remove("on");
    if (back && back.focus) back.focus();
  }
  btn.onclick = openPanel;
  $id("aiX").onclick = closePanel; $id("aiCancel").onclick = closePanel;
  m.addEventListener("click", e => { if (e.target === m && !busyNow) closePanel(); });
  document.addEventListener("keydown", e => {
    if (!open) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); closePanel(); return; }
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); generate(); }
    if (e.key === "Tab") {                                                         /* keep the focus inside the panel */
      const f = [...m.querySelectorAll("button, textarea, input, summary, [tabindex]:not([tabindex='-1'])")].filter(x => !x.disabled && x.offsetParent);
      if (!f.length) return;
      if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
      else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
    }
  }, true);
  $id("aiGo").onclick = () => generate();

  /* ---------- the server ---------- */
  function renderSrv() {
    const body = $id("aiSrvBody");
    if (sameOrigin) {
      body.innerHTML = `<p>${esc(tr("This page is served by tankgtone, which runs the AI. Nothing to set."))}</p><div class="row"><span id="aiPing"></span></div>`;
    } else {
      body.innerHTML = `<div class="row"><input type="text" id="aiUrl" spellcheck="false" aria-label="AI server address"><button class="btn mini" id="aiTest">Test</button></div><span id="aiPing"></span>
        <p>${esc(tr("Start it on this computer:"))} <code>python -m tankgtone ui</code>. ${esc(tr("It needs OPENROUTER_API_KEY (free models) or ANTHROPIC_API_KEY."))}</p>`;
      $id("aiUrl").value = server();
      $id("aiUrl").onchange = e => { store.set(SRV_KEY, e.target.value.trim() || DEF_SRV); ping(); };
      $id("aiTest").onclick = () => { store.set(SRV_KEY, $id("aiUrl").value.trim() || DEF_SRV); ping(); };
    }
    ping();
  }
  /* the editor (desktop) starts tankgtone by itself when it opens (desktop/aitone-launcher.js): right after, it may still be starting */
  const noServer = () => location.protocol === "ultrarig:"
    ? tr("tankgtone isn't answering yet. If you just opened the editor, it's still starting: try again in a few seconds.")
    : tr("Can't reach tankgtone at {url}. Start it with: python -m tankgtone ui", { url: server() || location.origin });
  async function ping() {
    const p = $id("aiPing"); if (!p) return;
    p.className = ""; p.textContent = tr("Checking…");
    try {
      const r = await fetch(server() + "/api/status", { cache: "no-store" });
      const d = await r.json();
      const who = d.ultrarig_ai !== undefined ? d.ultrarig_ai : (d.ai ? "anthropic" : null);
      if (!who) { p.className = "no"; p.textContent = tr("tankgtone is running, but has no AI key: set OPENROUTER_API_KEY (free) or ANTHROPIC_API_KEY and restart it."); return; }
      p.className = "ok"; p.textContent = tr(who === "openrouter" ? "Connected to tankgtone. AI ready (OpenRouter free model)." : "Connected to tankgtone. AI ready (Claude).");
    } catch (e) { p.className = "no"; p.textContent = noServer(); }
  }

  /* ---------- what this pedal has ---------- */
  async function libs() {
    if (DEMO) return { caps: { list: PIO_DEMO_LIBS.caps, cur: 2 }, irs: { list: PIO_DEMO_LIBS.irs, cur: 0 } };
    const caps = pioLib(await pioSendLive("CLIST", PIO_LIBEND("CLIST"), 3000), true);
    const irs = pioLib(await pioSendLive("ILIST", PIO_LIBEND("ILIST"), 3000), false);
    return { caps, irs };
  }
  const nameAt = (lib, slot) => { const x = lib && slot >= 0 ? lib.list.find(e => e.slot === slot) : null; return x ? x.name : ""; };
  function catalogue() {
    const out = {};
    for (const [name, t] of Object.entries(S.types || {})) {
      if (!t || !Array.isArray(t.params)) continue;
      out[name] = { label: lookOf(name).name, cost: t.cost || 0,
        ...(t.os && Array.isArray(t.os.tiers) && Array.isArray(t.os.cost) ? { os: { tiers: t.os.tiers, cost: t.os.cost } } : {}),   /* oversampling tiers and their CPU cost */
        params: t.params.filter(q => q.name).map(q => ({ name: q.name, label: plabel(q.name).lab, min: q.min, max: q.max, def: q.def })) };
    }
    return out;
  }
  const AEQ = ["volume", "bass", "mid", "treble", "presence", "drive"];
  function current(L) {                                         /* the chain that is playing, by name (parallel branches flattened, in order) */
    const blk = it => { const t = S.types[it.type], p = {}; if (t) for (const q of t.params) if (q.name && q.name !== "ir_slot" && q.name !== "os_n" && it.p && it.p[q.idx] != null) p[q.name] = it.p[q.idx];
      return { type: it.type, on: !!it.on, params: p }; };
    const tone = {}; (S.aeq || []).forEach((v, i) => { if (i < AEQ.length) tone[AEQ[i]] = v; });
    return { pre_amp: (S.chain.P || []).map(blk), amp: { on: !!S.amp, present: !!S.ampPresent, capture: nameAt(L.caps, L.caps.cur), tone }, cab_ir: nameAt(L.irs, L.irs.cur), post_amp: (S.chain.Q || []).map(blk) };
  }

  /* ---------- generate ---------- */
  function setBusy(on, txt) {
    busyNow = on; btn.classList.toggle("busy", on);
    $id("aiWork").classList.toggle("on", on); if (txt) $id("aiWorkTx").textContent = tr(txt);
    for (const id of ["aiGo", "aiPrompt", "aiLink", "aiStart", "aiEnd", "aiSep"]) $id(id).disabled = on;
  }

  /* ---------- TONE3000: pick a capture there (TONE3000's own picker, your account), it lands in a free capture slot ----------
   * TONE3000's free API tier allows exactly this: the user picks, only that capture is downloaded. No automatic search. */
  /* In the UltraRig Editor desktop app (the page is ultrarig://app) every new window goes to the system's web browser: there is no popup to
   * watch, so the sign-in happens in the browser and the page waits for the pick (tankgtone gets it from TONE3000's callback either way). */
  const DESKTOP = location.protocol === "ultrarig:";
  let t3kBusy = false, t3kStop = false;
  const T3K_IDLE = "Pick a NAM capture on TONE3000 with your account. It goes straight into a free capture slot.";
  async function findCapture(hint) {
    if (t3kBusy) { t3kStop = true; return; }                          /* (a second click while waiting: stop waiting) */
    if (busyNow) return;
    if (!DEMO && !S.connected) { showErr(tr("Connect the pedal first.")); return; }
    const win = DESKTOP ? null : window.open("", "tone3000", "width=1180,height=860");   /* (browser: opened now, inside the click, or it gets blocked) */
    const fail = msg => { if (win && !win.closed) win.close(); showErr(msg); };
    let st;
    try { st = await (await fetch(server() + "/api/tone3000/status")).json(); }
    catch (e) { fail(noServer()); return; }
    if (!st.configured) { fail(tr("TONE3000 isn't set up yet: generate a publishable key at tone3000.com/settings, set TONE3000_CLIENT_ID on this computer, and restart tankgtone.")); return; }
    const r = await fetch(server() + "/api/tone3000/start"), d = await r.json().catch(() => ({}));
    if (!r.ok) { fail(typeof d.detail === "string" ? d.detail : tr("Couldn't open TONE3000.")); return; }
    if (DESKTOP) window.open(d.url);                                     /* (the app hands it to the web browser) */
    else if (!win) { showErr(tr("The browser blocked the TONE3000 window. Allow pop-ups for this page and try again.")); return; }
    else win.location = d.url;
    showErr(""); t3kBusy = true; t3kStop = false; btn.classList.add("busy"); $id("aiT3k").textContent = tr("Stop waiting");
    const where = DESKTOP ? tr("in your web browser") : tr("in the TONE3000 window");
    $id("aiT3kTx").textContent = hint ? tr("Sign in and pick a capture {where}. Look for: {hint} (A2 only).", { where, hint })
      : tr("Sign in and pick a capture {where} (A2 / Slimmable only). Then come back here.", { where });
    try {
      const t0 = Date.now() / 1000; let sel = null;
      while (!sel) {
        await sleep(1500);
        if (t3kStop) return;
        if (Date.now() / 1000 - t0 > 900) throw new Error(tr("No capture picked on TONE3000."));
        const s = await (await fetch(server() + "/api/tone3000/status")).json();
        if (s.selection && s.selection.at >= t0 - 1) sel = s.selection;
        else if (win && win.closed && Date.now() / 1000 - t0 > 3) {          /* (closed without a pick: one last look, then stop) */
          const s2 = await (await fetch(server() + "/api/tone3000/status")).json();
          if (s2.selection && s2.selection.at >= t0 - 1) sel = s2.selection; else throw new Error(tr("No capture picked on TONE3000."));
        }
      }
      if (sel.error) throw new Error(sel.error);
      const model = sel.models.length > 1 ? await pickModel(sel) : sel.models[0];
      if (!model) return;
      $id("aiT3kTx").textContent = tr("Downloading “{title}”…", { title: sel.title });
      const fr = await fetch(server() + "/api/tone3000/model/" + encodeURIComponent(model.id));
      if (!fr.ok) { const e = await fr.json().catch(() => ({})); throw new Error(typeof e.detail === "string" ? e.detail : tr("Couldn't download it.")); }
      const name = decodeURIComponent(fr.headers.get("X-File-Name") || "TONE3000 capture.nam");
      const file = new File([await fr.blob()], name, { type: "application/octet-stream" });
      closePanel();
      if (typeof openLib === "function") await openLib("cap");                /* UltraRig's own library: the upload shows its usual progress */
      await uploadCaptures([file], null);
      toast(tr("“{title}” by {who} ({lic}) is on your pedal. Open AI TONE again to build a tone around it.", { title: sel.title, who: sel.creator || "TONE3000", lic: (sel.license || "see TONE3000").toUpperCase() }), "ok");
    } catch (e) { showErr(String(e.message || e)); }
    finally { t3kBusy = false; btn.classList.remove("busy"); $id("aiT3kTx").textContent = tr(T3K_IDLE); $id("aiT3k").textContent = tr("Find a capture on TONE3000"); }
  }
  function pickModel(sel) {                                        /* a tone with several A2 models: which one (UltraRig's own form) */
    if (typeof uiForm !== "function") return Promise.resolve(sel.models[0]);
    let s = null;
    return uiForm({ title: sel.title, body: tr("This capture has {n} versions. Pick one.", { n: sel.models.length }), okLabel: "Load",
      build: box => { const w = document.createElement("label"); w.className = "mdlg-fld"; s = document.createElement("select"); s.className = "mdlg-sel";
        sel.models.forEach((mm, i) => { const o = document.createElement("option"); o.value = String(i); o.textContent = mm.name || ("Model " + (i + 1)); s.append(o); });
        w.append(s); box.append(w); return { first: s }; },
      submit: async () => sel.models[+s.value] || null });
  }
  $id("aiT3k").onclick = () => findCapture(last && last.capture_hint);

  /* ---------- a recording: tankgtone downloads it, separates the guitar and measures the tone (its /api/analyse pipeline) ---------- */
  let lastJob = null;                                            /* { key, id }: the same link and times again reuse the analysis */
  const STAGES = { queued: "Waiting", input: "Downloading", fetch: "Downloading", decode: "Decoding", trim: "Trimming", separate: "Separating the guitar",
    features: "Measuring the tone", analyse: "Measuring the tone", map: "Measuring the tone", done: "Done" };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  async function analyse(link, start, end, sep) {
    const key = JSON.stringify([link, start, end, sep]);
    if (lastJob && lastJob.key === key) {
      try { const r = await fetch(server() + "/api/jobs/" + lastJob.id); if (r.ok && (await r.json()).state === "done") return lastJob.id; } catch (e) { /* run it again */ }
    }
    setBusy(true, "Getting the recording…");
    const r = await fetch(server() + "/api/analyse", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: link, start: start || null, end: end || null, separate: sep }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(typeof d.detail === "string" ? d.detail : tr("Couldn't start the analysis ({n}).", { n: r.status }));
    const id = d.id, t0 = Date.now();
    while (true) {
      await sleep(1500);
      if (!open) throw Object.assign(new Error("closed"), { name: "AbortError" });
      if (Date.now() - t0 > 30 * 60000) throw new Error(tr("The analysis is taking too long. Try a shorter part (Start / End)."));
      const s = await (await fetch(server() + "/api/jobs/" + id)).json();
      if (s.state === "error") throw new Error(tr("Couldn't analyse the recording: {why}", { why: s.error || "unknown error" }));
      if (s.state === "done") { lastJob = { key, id }; return id; }
      const secs = Math.round((Date.now() - t0) / 1000);
      $id("aiWorkTx").textContent = `${tr(STAGES[s.stage] || "Analysing")}… ${s.message ? "(" + s.message + ") " : ""}${secs}s`;
    }
  }
  function showErr(msg) { const e = $id("aiErr"); e.textContent = msg || ""; e.classList.toggle("on", !!msg); }

  async function generate() {
    if (busyNow) return;
    const prompt = $id("aiPrompt").value.trim(), link = $id("aiLink").value.trim();
    if (!prompt && !link) { showErr(tr("Describe the tone you want, or paste a link to a recording.")); $id("aiPrompt").focus(); return; }
    if (!DEMO && !S.connected) { showErr(tr("Connect the pedal first.")); return; }
    if (typeof bleRo === "function" && bleRo()) { showErr(tr(typeof BLE_RO_NOTE === "string" ? BLE_RO_NOTE : "The pedal is read-only over this Bluetooth link.")); return; }
    if (!S.types || !Object.keys(S.types).length) { showErr(tr("The pedal hasn't sent its effect list yet. Try again in a moment.")); return; }
    showErr(""); setBusy(true, "Reading your pedal…");
    let L;
    try { L = await libs(); } catch (e) { setBusy(false); showErr(tr("Pedal not connected.")); return; }
    const rig = { types: catalogue(), captures: L.caps.list.map(x => x.name), irs: L.irs.list.map(x => x.name),
      capture_now: nameAt(L.caps, L.caps.cur), ir_now: nameAt(L.irs, L.irs.cur), amp_tone_bands: S.aeqOk || DEMO ? (S.aeqDrv || DEMO ? 6 : 5) : 0,
      /* the pedal's CPU room for effects, with 25 % kept free: the room swings by about that much from second to second (measured 31-43 k
       * ticks on a Tank-G v2, alpha 13.1). Unknown in the demo */
      budget: !DEMO && S.cpu && S.cpu[1] > 0 ? Math.round(S.cpu[1] * 0.75) : 0 };
    const body = { prompt, rig, current: opts.cur ? current(L) : null };
    if (link) {
      try { body.job = await analyse(link, $id("aiStart").value.trim(), $id("aiEnd").value.trim(), $id("aiSep").checked); }
      catch (e) {
        setBusy(false);
        if (e && e.name === "AbortError") return;
        const net = e instanceof TypeError;
        showErr(net ? noServer() : String(e.message || e));
        if (net) $id("aiSrv").open = true;
        return;
      }
    }
    setBusy(true, (opts.cur ? "Adjusting your tone…" : "Building your tone…") + " " + tr("Free AI models can take a minute or two."));
    ctl = new AbortController();
    const timer = setTimeout(() => ctl && ctl.abort(), TIMEOUT_MS);
    let res;
    try {
      const r = await fetch(server() + "/api/ultrarig/tone", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: ctl.signal });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(typeof d.detail === "string" ? d.detail : tr("The AI server answered with an error ({n}).", { n: r.status }));
      res = d;
    } catch (e) {
      clearTimeout(timer); ctl = null; setBusy(false);
      if (e && e.name === "AbortError") { if (open) showErr(tr("It took too long. Try again.")); return; }
      const net = e instanceof TypeError;
      showErr(net ? noServer() : String(e.message || e));
      if (net) $id("aiSrv").open = true;
      return;
    }
    clearTimeout(timer); ctl = null; setBusy(false);
    last = res;
    renderResult(res, false);
    if (opts.auto) await load(res);
  }

  async function load(res) {
    setBusy(true, "Loading it on the pedal…");
    let ok = false;
    try { ok = await pioImport(JSON.stringify(res.doc), { auto: true }); } finally { setBusy(false); }
    renderResult(res, ok);                                                   /* (pioImport already says "loaded. Save it to a slot.") */
  }

  /* ---------- the result ---------- */
  function renderResult(res, loaded) {
    const box = $id("aiRes"), blocks = res.blocks || [], amp = res.amp || {};
    const pd = b => `<span class="pd${b.on ? "" : " off"}" style="--c:${esc(lookOf(b.type).c)}" title="${esc(b.label)}"><b>${esc(b.label)}</b></span>`;
    const ampTitle = amp.capture || tr("Capture loaded now");
    const chain = [...blocks.filter(b => b.where === "pre").map(pd), `<span class="pd aiamp${amp.on ? "" : " off"}" title="${esc(ampTitle)}"><b>AMP</b></span>`, ...blocks.filter(b => b.where === "post").map(pd)]
      .join('<span class="w" aria-hidden="true"></span>');
    const kv = b => Object.entries(b.params || {}).map(([k, v]) => `${esc(plabel(k).lab)} ${esc(v)}`).join(" · ");
    const toneTxt = Object.entries(amp.tone || {}).filter(([, v]) => v).map(([k, v]) => `${esc(k)} ${v > 0 ? "+" : ""}${(v / 10).toFixed(1)} dB`).join(" · ");
    const why = [`<li><i style="--c:var(--gold)"></i><div><b>AMP</b><span>${esc(amp.reason || "")}</span><span class="kv">${esc(ampTitle)}${amp.cab_ir ? " · " + esc(tr("Cab IR")) + ": " + esc(amp.cab_ir) : ""}${toneTxt ? " · " + toneTxt : ""}</span></div></li>`,
      ...blocks.map(b => `<li><i style="--c:${esc(lookOf(b.type).c)}"></i><div><b>${esc(b.label)}</b><span>${esc(b.reason)}</span>${kv(b) ? `<span class="kv">${kv(b)}</span>` : ""}</div></li>`)].join("");
    const warns = (res.anchors || []).map(a => `<li class="anchor">${esc(tr(a))}</li>`).join("")   /* matched to the recording by tankgtone */
      + (res.warnings || []).map(w => `<li>${esc(tr(w))}</li>`).join("")
      + (res.capture_hint ? `<li class="hint">${esc(tr("None of your captures is a close match. Worth finding on TONE3000: {hint}", { hint: res.capture_hint }))}</li>` : "");
    const state = loaded ? `<span class="rstate">${esc(tr("Playing · not saved yet"))}</span>` : `<span class="rstate warn">${esc(tr("Not loaded"))}</span>`;
    box.innerHTML = `<div class="rhd"><span class="rname">${esc(res.name)}</span>${state}</div>
      ${res.summary ? `<div class="rsum">${esc(res.summary)}</div>` : ""}
      <div class="aichain" role="img" aria-label="${esc(tr("The chain"))}">${chain}</div>
      ${warns ? `<ul class="aiwarn">${warns}</ul>` : ""}
      <ul class="aiwhy">${why}</ul>
      <div class="aiacts">${loaded ? "" : `<button class="btn primary" id="aiLoad">${esc(tr("Load on the pedal"))}</button>`}<button class="btn" id="aiFile">${esc(tr("Download preset file"))}</button><button class="btn" id="aiAgain">${esc(tr("Try another"))}</button></div>`;
    box.classList.add("on");
    $id("aiNote").textContent = loaded ? tr("Values were checked against your pedal's ranges.") : "";
    const lb = $id("aiLoad"); if (lb) lb.onclick = () => load(res);
    $id("aiFile").onclick = () => pioSaveFile(pioFileName(res.name), JSON.stringify(res.doc, null, 1));
    $id("aiAgain").onclick = () => generate();
  }
})();
