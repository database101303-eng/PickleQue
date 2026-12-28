/* PickleQue — existing UI and queue logic with optional Supabase shared state, Auth, Storage and Realtime. */
(() => {
  // Each account has its own queue ("venue"). Admin pages use the signed-in
  // account's venue; player pages take it from ?v= in the link.
  const VENUE = document.documentElement.hasAttribute("data-admin")
    ? Number(localStorage.getItem("pq_admin_venue")) || 0
    : Number(new URLSearchParams(location.search).get("v")) || 1;
  // Venue 1 keeps the old storage names so existing devices carry on.
  const vkey = (k) => (VENUE === 1 ? k : `${k}_${VENUE}`);
  const publicUrl = (hash) =>
    location.origin + location.pathname.replace(/admin\.html$/, "") + `?v=${VENUE}` + hash;
  let signupMode = false;
  let inventory = null; // null until loaded
  let sales = [];
  const peso = (n) => "₱" + Number(n || 0).toLocaleString("en-PH", { maximumFractionDigits: 2 });
  const KEY = vkey("pickleque_data_v1"),
    SESSION = "pickleque_admin_session";
  const COURTS = ["Court 1", "Court 2", "Court 3"];
  const $ = (s, r = document) => r.querySelector(s),
    $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) =>
    String(s ?? "").replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );
  const uid = () =>
    Math.random().toString(36).slice(2, 8).toUpperCase() +
    Date.now().toString(36).slice(-4).toUpperCase();
  const initials = (n) =>
    String(n || "?")
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((x) => x[0])
      .join("")
      .toUpperCase();
  const avatar = (p, cls = "avatar") =>
    `<div class="${cls}">${p.photo ? `<img src="${esc(p.photo)}" alt="${esc(p.name)}">` : esc(initials(p.name))}</div>`;
  const defaultData = () => ({
    players: [],
    matches: [],
    active: {},
    paused: false,
    history: [],
    createdAt: new Date().toISOString(),
    stack: { Novice: defaultSlots(), Beginner: defaultSlots() },
  });
  const defaultSlots = () => [
    { id: "q1", label: "Queue 1", playerIds: [] },
    { id: "q2", label: "Queue 2", playerIds: [] },
  ];
  // Queue numbers always follow board order: delete Queue 2 and Queue 3 becomes Queue 2.
  function renumberQueues(slots) {
    slots.forEach((s, i) => { s.label = "Queue " + (i + 1); s.protected = i === 0; });
  }
  function link(d) {
    d.players = (d.players || []).map(p => ({ gamesPlayed: 0, ...p, gamesPlayed: Number(p.gamesPlayed || 0) }));
    d.stack ||= {};
    for (const lv of ["Novice", "Beginner"]) {
      if (!d.stack[lv]?.length) d.stack[lv] = defaultSlots();
      renumberQueues(d.stack[lv]);
      for (const slot of d.stack[lv]) {
        slot.playerIds = (slot.playerIds || []).filter((id) => d.players.some((p) => p.id === id && p.status === "waiting")).slice(0, 4);
      }
    }
    for (const m of Object.values(d.active || {})) {
      const i = d.matches.findIndex((x) => x.id === m.id);
      if (i >= 0) d.matches[i] = m; else d.matches.unshift(m);
    }
    for (const h of d.history || [])
      h.names ||= (h.playerIds || []).map((id) => d.players.find((p) => p.id === id)?.name || "Player");
    return d;
  }
  function load() {
    try {
      const d = {
        ...defaultData(),
        ...JSON.parse(localStorage.getItem(KEY) || "{}"),
      };
      if (!d.stack)
        d.stack = { Novice: defaultSlots(), Beginner: defaultSlots() };
      for (const lv of ["Novice", "Beginner"]) {
        if (!Array.isArray(d.stack[lv]) || !d.stack[lv].length)
          d.stack[lv] = defaultSlots();
        d.stack[lv].forEach((s, i) => {
          if (!s.id) s.id = uid();
          if (!s.label) s.label = "Queue " + (i + 1);
          if (!Array.isArray(s.playerIds)) s.playerIds = [];
        });
      }
      return link(d);
    } catch {
      return defaultData();
    }
  }
  let data = load();
  let selectedPhoto = "";
  let selectedPhotoFile = null;
  const pqConfig = window.PQ_SUPABASE_CONFIG || {};
  const cloudConfigured = !!(pqConfig.url && pqConfig.anonKey &&
    !pqConfig.url.includes("YOUR_PROJECT_REF") && !pqConfig.anonKey.includes("YOUR_SUPABASE"));
  const supabaseClient = cloudConfigured && window.supabase?.createClient
    ? window.supabase.createClient(pqConfig.url, pqConfig.anonKey, { auth: { persistSession: true, autoRefreshToken: true } })
    : null;
  let cloudChannel = null;
  let cloudReady = false;
  let serverTimeOffsetMs = 0;
  let cloudSig = "", drawnSig = "", drawnRoute = "", statusCode = "";
  const serverNow = () => Date.now() + serverTimeOffsetMs;
  async function refreshCloudState(shouldRender = true) {
    if (!supabaseClient) return;
    const { data: row, error } = await supabaseClient.from("pickleque_state").select("data").eq("id", VENUE).maybeSingle();
    if (error) { console.error("PickleQue cloud read:", error); return; }
    if (row?.data) {
      
      const { serverNow: _ignored, ...stable } = row.data;
      cloudSig = JSON.stringify(stable);
      data = link({ ...defaultData(), ...row.data }); localStorage.setItem(KEY, JSON.stringify(data));
    }
    cloudReady = true;
    const busy = /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName || "") && document.activeElement.id !== "admin-player-search";
    if (shouldRender && cloudSig !== drawnSig && (route() !== "register" || !$("#player-name")?.value) && !busy) render();
  }
  let saveChain = Promise.resolve();
  const savedRevs = new Map();
  function save() {
    try {
      localStorage.setItem(KEY, JSON.stringify(data));
      window.dispatchEvent(new Event("pq-change"));
      if (supabaseClient && cloudReady) {
        const snapshot = JSON.parse(JSON.stringify(data));
        saveChain = saveChain.then(async () => {
          let rev = snapshot.rev || 0;
          while (savedRevs.has(rev)) rev = savedRevs.get(rev);
          const { data: res, error } = await supabaseClient.rpc("pq_save_state", { p_venue: VENUE, p_data: { ...snapshot, rev } });
          if (!error && res.rev !== rev) savedRevs.set(rev, res.rev);
          if (error) {
            console.error("PickleQue cloud save:", error);
            toast(error.message?.includes("STALE") ? "The queue just changed. Please do that again." : "Cloud save failed. Check admin access and Supabase setup.");
          }
          drawnSig = "";
          await refreshCloudState(true);
        }).catch(console.error);
      }
      return true;
    } catch (err) {
      console.error(err);
      toast("Storage is full. Try using a smaller photo or remove old registrations.");
      return false;
    }
  }
  async function initSupabase() {
    if (!supabaseClient) { toast("Supabase is not configured yet. See supabase-config.js and README."); return; }
    const { data: authData } = await supabaseClient.auth.getSession();
    if (authData?.session) sessionStorage.setItem(SESSION, "yes");
    else sessionStorage.removeItem(SESSION);
    if (authData?.session && isAdminFile && await switchVenue()) return;
    const localSnapshot = load();
    const { data: existingRow, error: initialReadError } = await supabaseClient.from("pickleque_state").select("data").eq("id", VENUE).maybeSingle();
    if (!initialReadError && existingRow?.data && !(existingRow.data.players || []).length && (localSnapshot.players || []).length && authData?.session) {
      const { error: importError } = await supabaseClient.rpc("pq_save_state", { p_venue: VENUE, p_data: localSnapshot });
      if (importError) console.error("Legacy local PickleQue import:", importError);
    }
    await refreshCloudState(false);
    if (authData?.session && isAdminFile) await loadAccountData(authData.session);
    cloudChannel = supabaseClient.channel("pickleque-live-state")
      .on("postgres_changes", { event: "*", schema: "public", table: "pickleque_state", filter: `id=eq.${VENUE}` }, async () => {
        await refreshCloudState(true);
      }).subscribe();
    if (route() !== "register" || !$("#player-name")?.value) render();
  }
  function toast(msg) {
    let t = $(".toast");
    if (t) t.remove();
    t = document.createElement("div");
    t.className = "toast";
    t.textContent = msg;
    document.body.append(t);
    setTimeout(() => t.remove(), 2600);
  }

  /* ---------- PickleQue logo ---------- */
  function logoMark(size = 38) {
    return `<span class="pq-logo" style="width:${size}px;height:${size}px" aria-hidden="true">
      <svg viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg">
        <defs><linearGradient id="pqg" x1="0" y1="0" x2="64" y2="64"><stop offset="0" stop-color="#d6ff7a"/><stop offset="1" stop-color="#8fd52e"/></linearGradient></defs>
        <rect x="6" y="14" width="34" height="42" rx="16" transform="rotate(-18 6 14)" fill="url(#pqg)"/>
        <rect x="14" y="18" width="30" height="38" rx="14" transform="rotate(-18 14 18)" fill="#0c120f" opacity=".28"/>
        <path d="M38 22 L58 10" stroke="url(#pqg)" stroke-width="5" stroke-linecap="round"/>
        <g class="pq-ball"><circle cx="48" cy="44" r="8" fill="#f4f7f2"/><circle cx="45.5" cy="41.5" r="1.4" fill="#0c120f"/><circle cx="50.5" cy="41.5" r="1.4" fill="#0c120f"/><circle cx="45.5" cy="46.5" r="1.4" fill="#0c120f"/><circle cx="50.5" cy="46.5" r="1.4" fill="#0c120f"/></g>
      </svg>
    </span>`;
  }

  const isAdminFile = document.documentElement.hasAttribute("data-admin");
  function route() {
    if (isAdminFile && !location.hash.startsWith("#/")) return "admin";
    const raw = location.hash.startsWith("#/")
      ? location.hash.slice(1)
      : location.pathname;
    let p = raw.split("?")[0].replace(/\/$/, "");
    if (p.endsWith("/index.html") || p === "" || p === "/") p = "/live";
    if (p.endsWith("/admin/queue")) return "queue";
    return p.endsWith("/admin/login")
      ? "login"
      : p.endsWith("/admin")
        ? "admin"
        : p.endsWith("/register")
          ? "register"
          : p.endsWith("/live") || p.endsWith("/queue")
            ? "live"
            : p.endsWith("/status")
            ? "status"
            : "live";
  }
  function go(path) {
    try {
      history.pushState({}, "", `#${path}`);
    } catch {
      location.hash = path;
    }
    render();
  }
  function currentQuery() {
    const raw = location.hash.includes("?")
      ? location.hash.split("?").slice(1).join("?")
      : location.search.slice(1);
    return new URLSearchParams(raw);
  }

  /* ---------- Public navigation ---------- */
  function nav(active) {
    return `<aside class="sidebar">
      <a class="brand" href="#/live" data-go="/live"><img class="lv-logo" src="logo.png" alt="PickleQue"></a>
      <div class="side-label">OPERATIONS</div>
      <nav class="side-nav">
        <a href="#/live" data-go="/live" class="${active === "live" ? "active" : ""}"><span>☷</span>Live Queue</a>
        <a href="#/register" data-go="/register" class="${active === "register" ? "active" : ""}"><span>＋</span>Player check-in</a>
        <a href="#/status" data-go="/status" class="${active === "status" ? "active" : ""}"><span>▣</span>Player status</a>
        ${isAdminFile ? `<a href="#/admin/queue" data-go="/admin/queue" class="${active === "queue" ? "active" : ""}"><span>▤</span>Queue operations</a><a href="#/admin" data-go="/admin" class="${active === "admin" ? "active" : ""}"><span>▦</span>Admin dashboard</a>` : ""}
      </nav>
      <div class="sidebar-bottom">
        <div class="side-avatar">${isAdminFile ? "A" : "P"}</div>
        <div><b>${isAdminFile ? "Administrator" : "Player portal"}</b><small>PickleQue venue</small></div>
        ${isAdminFile && sessionStorage.getItem(SESSION) === "yes" ? `<button class="side-logout" data-action="logout" title="Sign out">⏻</button>` : ""}
      </div>
    </aside>`;
  }

  function shell(active, content, cls = "") {
    return `${nav(active)}
    <div class="main-shell">
      <header class="appbar">
        <div class="appbar-title">☰ <span>${active === "queue" ? "Queue operations" : active === "live" ? "Live queue" : active === "register" ? "Player registration" : "Player portal"}</span></div>
        <div class="appbar-right"><span class="online-dot"></span><span>Live system</span></div>
      </header>
      <main class="wrap ${cls} pq-page">${content}</main>
      <div class="footer">© ${new Date().getFullYear()} PickleQue · Scan. Register. Queue. Play.</div>
    </div>`;
  }

  /* ---------- Queue helpers ---------- */
  const waiting = (level) =>
    data.players
      .filter((p) => p.level === level && p.status === "waiting")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const activeMatches = () => Object.values(data.active).filter(Boolean);
  const stackedIds = () => {
    const s = new Set();
    for (const lv of ["Novice", "Beginner"])
      for (const slot of data.stack[lv])
        for (const id of slot.playerIds) s.add(id);
    return s;
  };
  const unstackedWaiting = (level) => {
    const st = stackedIds();
    return waiting(level).filter((p) => !st.has(p.id));
  };
  const waited = (p) =>
    p.status === "waiting" ? `<span data-since="${esc(p.joinedAt || p.createdAt)}"></span>` : "";
  const LOCK_MS = 4 * 60 * 60 * 1000;
  function tickWaits() {
    $$("[data-until]").forEach((el) => {
      const min = Math.ceil((Number(el.dataset.until) - Date.now()) / 60000);
      const text = min > 0 ? `You can check in again in ${Math.floor(min / 60)} h ${min % 60} min.` : "You can check in again when your match ends.";
      if (el.textContent !== text) el.textContent = text;
      if (min <= 0 && el.dataset.until !== "0") { el.dataset.until = "0"; render(); }
    });
    $$("[data-clock]").forEach((el) => {
      const sec = Math.max(0, Math.floor((serverNow() - Date.parse(el.dataset.clock)) / 1000));
      const text = "Waiting " + [sec / 3600, (sec % 3600) / 60, sec % 60].map((n) => String(Math.floor(n)).padStart(2, "0")).join(":");
      if (el.textContent !== text) el.textContent = text;
    });
    $$("[data-since]").forEach((el) => {
      const min = Math.max(0, Math.floor((serverNow() - Date.parse(el.dataset.since)) / 60000));
      const text = "Waiting " + (min < 1 ? "under 1 min" : min < 60 ? min + " min" : Math.floor(min / 60) + " h " + (min % 60) + " min");
      if (el.textContent !== text) el.textContent = text;
    });
  }
  setInterval(tickWaits, 1000);
  function playerById(id) {
    return data.players.find((p) => p.id === id);
  }
  function statusLabel(p) {
    return (
      {
        waiting: "In queue",
        playing: "Playing now",
        done: "Played",
        skipped: "Skipped",
      }[p.status] || p.status
    );
  }
  function queueInfo(p) {
    if (p.status !== "waiting") return "";
    for (const level of ["Novice", "Beginner"]) {
      const slot = data.stack[level].find((s) => s.playerIds.includes(p.id));
      if (!slot) continue;
      const names = slot.playerIds.map(playerById).filter(Boolean)
        .map((x) => `<div class="match-player">${avatar(x)}<strong>${esc(x.name)}${x.id === p.id ? " (you)" : ""}</strong></div>`).join("");
      return `<div class="ticket"><b>You are in ${level} ${esc(slot.label)} · ${slot.playerIds.length}/4</b><div class="match-players" style="margin-top:12px">${names}</div></div>`;
    }
    return '<div class="notice">You are not in a queue group yet.</div>';
  }
  function queuePosition(p) {
    return p.status === "waiting"
      ? waiting(p.level).findIndex((x) => x.id === p.id) + 1
      : null;
  }

  function makeMatch(level, players, forcedCourt) {
    let court = forcedCourt || COURTS.find((c) => !data.active[c]);
    if (!court || players.length !== 4) return false;
    if (players.some((p) => p.status !== "waiting")) return false;
    const m = {
      id: uid(),
      level,
      court,
      playerIds: players.map((p) => p.id),
      startedAt: new Date(serverNow()).toISOString(),
      endsAt: new Date(serverNow() + 20 * 60 * 1000).toISOString(),
      durationSeconds: 1200,
      started: true,
      status: "active",
    };
    players.forEach((p) => {
      p.status = "playing";
      p.matchId = m.id;
    });
    data.active[court] = m;
    data.matches.unshift(m);
    for (const lv of ["Novice", "Beginner"]) {
      const slots = data.stack[lv];
      slots.forEach(s => { s.playerIds = s.playerIds.filter(id => !m.playerIds.includes(id)); });
      data.stack[lv] = slots.filter(s => s.playerIds.length);
      while (data.stack[lv].length < 2) data.stack[lv].push({ id: uid(), label: "", playerIds: [] });
      renumberQueues(data.stack[lv]);
    }
    return true;
  }
  function autoAssign() { /* Manual queue mode: courts are never filled automatically. */ }

  // Queue placement is deliberately separate from court assignment. Queue
  // objects (and their existing wait display) stay in place unless a new slot
  // must be inserted to give newcomers priority over returning groups.
  function createQueueSlot(level) {
    const slots = data.stack[level];
    const slot = { id: uid(), label: "", playerIds: [] };
    slots.push(slot);
    renumberQueues(slots);
    return slot;
  }
  // Never inserts a queue above another, or jumps into a gap ahead of someone.
  function appendToQueue(p) {
    p.autoQueued = true;
    if (stackedIds().has(p.id)) return;
    const slots = data.stack[p.level];
    let last = slots.length - 1;
    while (last >= 0 && !slots[last].playerIds.length) last--;
    let slot = last >= 0 && slots[last].playerIds.length < 4 ? slots[last] : slots[last + 1];
    if (!slot) slot = createQueueSlot(p.level);
    slot.playerIds.push(p.id);
  }
  // New players take the first queue with fewer than 4, starting at Queue 1.
  function placeNewPlayer(p) {
    p.autoQueued = true;
    if (stackedIds().has(p.id)) return;
    const slot = data.stack[p.level].find((s) => s.playerIds.length < 4) || createQueueSlot(p.level);
    slot.playerIds.push(p.id);
  }
  function shuffle(list) {
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [list[i], list[j]] = [list[j], list[i]];
    }
    return list;
  }
  // The finished players are shuffled among themselves and join the end.
  // Nobody already waiting is moved.
  function queueFinishedPlayers(players) {
    shuffle(players.slice()).forEach(appendToQueue);
  }
  // Admin only: queue anyone who is waiting and has never been placed
  // (new registrations), after timer-ended matches have been handled.
  function syncQueues() {
    let changed = queueTimerFinished();
    const stacked = stackedIds();
    data.players
      .filter(p => p.status === "waiting" && !p.autoQueued)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .forEach(p => {
        if (stacked.has(p.id)) p.autoQueued = true;
        else placeNewPlayer(p);
        changed = true;
      });
    return changed;
  }
  // Places players from timer-ended matches, whichever device ended the match.
  function queueTimerFinished() {
    const ended = (data.history || []).filter(h => h.completionReason === "timer" && !h.queued);
    if (!ended.length) return false;
    const stacked = stackedIds();
    const players = [];
    ended.forEach(h => {
      h.queued = true;
      h.playerIds.forEach(id => {
        const p = playerById(id);
        // joinedAt equals endedAt only if nothing has happened to them since.
        if (p && p.status === "waiting" && p.joinedAt === h.endedAt && !stacked.has(id)) players.push(p);
      });
    });
    queueFinishedPlayers(players);
    return true;
  }

  /* ---------- Shared cards ---------- */
  function playerLine(p, i) {
    return `<div class="player-row pq-row" style="animation-delay:${i * 45}ms"><span class="queue-no">${String(i + 1).padStart(2, "0")}</span>${avatar(p)}<div class="player-meta"><strong>${esc(p.name)}</strong><small>${esc(p.level)} · ${esc(p.code)} · 🎾 ${Number(p.gamesPlayed || 0)} games played</small><small>${waited(p)}</small></div><span class="pill">${p.status === "waiting" ? "Waiting" : esc(statusLabel(p))}</span></div>`;
  }
  function queueCard(level) {
    let list = waiting(level);
    return `<section class="card pq-card"><div class="section-head"><div><h2>${level} queue</h2><p>${list.length} player${list.length === 1 ? "" : "s"} waiting · FIFO order</p></div><span class="pill">${list.length} waiting</span></div><div class="queue-list">${list.length ? list.map(playerLine).join("") : '<div class="empty">No players waiting yet.</div>'}</div></section>`;
  }
  function matchCard(m, admin = false) {
    let ps = m.playerIds.map(playerById).filter(Boolean);
    return `<div class="match pq-card"><div class="match-top"><span class="court">${esc(m.court)}</span><span class="pill">${esc(m.level)} · LIVE</span></div><div class="match-players">${ps.map((p) => `<div class="match-player">${avatar(p)}<strong>${esc(p.name)}</strong></div>`).join("")}</div>${admin ? `<div class="match-actions"><button class="btn small" data-action="finish" data-id="${m.id}">Finish match</button><button class="btn small secondary" data-action="recall-match" data-id="${m.id}">Recall all</button></div>` : ""}</div>`;
  }

  /* ---------- Paddle Stacking board ---------- */
  function slotCard(level, slot) {
    const ps = slot.playerIds.map(playerById).filter(Boolean);
    const avail = unstackedWaiting(level);
    return `<div class="stack-slot" data-level="${level}" data-slot="${slot.id}">
      <div class="stack-slot-head">
        <div class="stack-slot-title"><span class="drag-handle" title="Drag">⠿</span><span class="slot-badge">${slot.label.replace("Queue ", "")}</span><div><strong>${esc(slot.label)}</strong><small class="${slot.protected ? "slot-lock" : ""}">${slot.protected ? "🔒 Protected" : ps.length ? waited(ps.slice().sort((a, b) => Date.parse(a.joinedAt || a.createdAt) - Date.parse(b.joinedAt || b.createdAt))[0]) : "Empty"}</small></div></div>
        <span class="stack-count">${ps.length}/4 ${slot.protected ? "" : `<button class="slot-x" data-action="remove-slot" data-level="${level}" data-slot="${slot.id}" title="Remove slot">×</button>`}</span>
      </div>
      <div class="stack-players" data-drop="${level}" data-slot="${slot.id}">
        ${
          ps.length
            ? ps
                .map(
                  (
                    p,
                  ) => `<div class="stack-player" draggable="true" data-player="${p.id}" data-from-level="${level}" data-from-slot="${slot.id}">
          <span class="drag-handle">⠿</span><span class="q-level">● ${p.level[0]}</span><strong>${esc(p.name)}</strong>
          <span class="q-wait" data-clock="${esc(p.joinedAt || p.createdAt)}"></span><span class="q-games" title="Games played">🎮 ${Number(p.gamesPlayed || 0)}</span>
          ${moveMenu(level, slot, p)}
          <button class="p-remove" data-action="unstack" data-level="${level}" data-slot="${slot.id}" data-id="${p.id}" title="Remove from slot">×</button>
        </div>`,
                )
                .join("")
            : `<div class="stack-empty">No players in this slot (0/4)</div>`
        }
      </div>
      <div class="stack-search">
        <input type="search" placeholder="Search player..." class="slot-search" data-level="${level}" data-slot="${slot.id}" ${ps.length >= 4 ? "disabled" : ""}>
        <button class="btn small secondary" data-action="slot-add" data-level="${level}" data-slot="${slot.id}" ${ps.length >= 4 ? "disabled" : ""}>+ Add</button>
      </div>
      <div class="stack-drop-hint">Search: ${avail.length} unstacked waiting</div>
      <div class="stack-send">
        ${COURTS.map((c, i) => `<button class="send-court c${i + 1}" data-action="send-court" data-court="${c}" data-level="${level}" data-slot="${slot.id}">Send C${i + 1}</button>`).join("")}
      </div>
    </div>`;
  }

  function courtAssignCard(c, i) {
    const m = data.active[c];
    const color = i === 0 ? "green" : i === 1 ? "blue" : "red";
    const label =
      data.stack[c === "Court 1" ? "Novice" : "Beginner"]?.[i]?.label ||
      "Queue";
    if (m) {
      const ps = m.playerIds.map(playerById).filter(Boolean);
      return `<div class="court-assign ca-${color}" data-court-box="${c}">
        <div class="ca-head"><span class="ca-icon">${i + 1}</span><div><strong>${c}</strong> · <span class="ca-level">${esc(m.level)}</span></div><span class="ca-count">${ps.length}/4</span></div>
        <div class="ca-players">${ps.map((p) => `<div class="ca-player">${avatar(p)}<span>${esc(p.name)}</span><span class="lv-tag">${p.level[0]}</span><small>#${queuePosition(p) || "1"}</small></div>`).join("")}</div>
        <div class="ca-timer-wrap"><div class="ca-timer-label">MATCH TIME REMAINING</div><div class="ca-clock" data-timer="${m.id}">${m.started ? fmtElapsed(m) : "Paused"}</div><div class="ca-timeout hidden" data-timeout="${m.id}"><strong>TIME IS UP</strong><span>20-minute session completed</span></div></div>
        <div class="ca-actions"><button class="btn small ca-start" data-action="${m.started ? "pause-match" : "start-match"}" data-id="${m.id}">${m.started ? "⏸ Pause" : "▶ Start"}</button><button class="btn small secondary" data-action="finish" data-id="${m.id}">End Match</button></div>
        <div class="ca-foot">Court full (4/4)</div>
      </div>`;
    }
    const slotId =
      data.stack[c === "Court 1" ? "Novice" : "Beginner"][i]?.id || "";
    return `<div class="court-assign ca-${color}" data-court-box="${c}">
      <div class="ca-head"><span class="ca-icon">${i + 1}</span><div><strong>${c}</strong> · <span class="ca-level">${i === 0 ? "Novice" : "Beginner"}</span></div><span class="ca-count">0/4</span></div>
      <div class="ca-players"><div class="ca-empty">No players assigned to ${c}</div></div>
      <div class="ca-actions"><button class="btn small ca-start" data-action="start-court" data-court="${c}" data-level="${i === 0 ? "Novice" : "Beginner"}" data-slot="${slotId}">▶ Start</button><button class="btn small secondary" data-action="finish-court" data-court="${c}">End Match</button></div>
      <div class="ca-search"><input type="search" placeholder="Search player name..." class="court-search" data-court="${c}"><button class="btn small secondary" data-action="court-add" data-court="${c}">+ Add</button></div>
    </div>`;
  }

  function fmtElapsed(match) {
    const end = Date.parse(match.endsAt || (new Date(Date.parse(match.startedAt) + 20 * 60 * 1000).toISOString()));
    const s = Math.max(0, Math.ceil((end - serverNow()) / 1000));
    return String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0");
  }

  function renderStackingBoard() {
    const cols = ["Novice", "Beginner"];
    return `<section class="stacking-board pq-card">
      <div class="sb-head">
        <div><h2>Paddle Stacking</h2></div>
        <div class="row">
          <button class="btn small secondary" data-action="add-slot" data-level="Novice">+ Add Queue Slot</button>
          <button class="btn small" data-action="to-queue">Live Display View ↗</button>
        </div>
      </div>
      <div class="sb-cols">
        ${cols
          .map(
            (lv) => `<div class="sb-col">
          <h3 class="sb-col-title">${lv === "Beginner" ? "Beginners" : "Novice"}</h3>
          <div class="stack-slots" data-level="${lv}">
            ${data.stack[lv].map((slot) => slotCard(lv, slot)).join("")}
          </div>
          <button class="btn small secondary sb-add" data-action="add-slot" data-level="${lv}">+ Add Queue Slot</button>
        </div>`,
          )
          .join("")}
      </div>
    </section>`;
  }

  let showList = false;
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#pl-toggle")) return;
    showList = !showList;
    render();
  });

  /* ---------- Queue 1 alert for the player's own device ---------- */
  let audio, alertTimer;
  // Phones only allow sound after the person has tapped the page once.
  function unlockSound() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    audio ||= new Ctx();
    if (audio.state !== "running") audio.resume().catch(() => {});
  }
  document.addEventListener("pointerdown", unlockSound);
  document.addEventListener("keydown", unlockSound);
  function buzz() {
    navigator.vibrate?.([500, 200, 500, 200, 500]);
    if (audio?.state !== "running") return;
    [0, 0.3, 0.6].forEach((delay) => {
      const osc = audio.createOscillator(), gain = audio.createGain();
      osc.frequency.value = 880;
      gain.gain.value = 0.4;
      osc.connect(gain).connect(audio.destination);
      osc.start(audio.currentTime + delay);
      osc.stop(audio.currentTime + delay + 0.2);
    });
  }
  function closeAlert() {
    clearInterval(alertTimer);
    navigator.vibrate?.(0);
    $("#q1-alert")?.remove();
  }
  function watchQueueOne() {
    const code = localStorage.getItem(vkey("pq_watch_code"));
    const p = code && data.players.find((x) => x.code.toUpperCase() === code);
    if (!p) return;
    const inFirst = p.status === "waiting" && ["Novice", "Beginner"].some((lv) => data.stack[lv][0]?.playerIds.includes(p.id));
    if (!inFirst) {
      localStorage.removeItem(vkey("pq_alerted"));
      closeAlert();
      return;
    }
    if (localStorage.getItem(vkey("pq_alerted")) === code) return;
    localStorage.setItem(vkey("pq_alerted"), code);
    const box = document.createElement("div");
    box.id = "q1-alert";
    box.setAttribute("role", "alertdialog");
    box.innerHTML = `<div><h2>You're in Queue 1!</h2><p>${esc(p.name)}, get your paddle ready. You're up next.</p><button class="btn">OK</button></div>`;
    box.querySelector("button").onclick = closeAlert;
    document.body.append(box);
    buzz();
    let times = 1;
    alertTimer = setInterval(() => (++times > 5 ? clearInterval(alertTimer) : buzz()), 3000);
  }
  setInterval(watchQueueOne, 2000);

  /* ---------- Queue page (full queuing view + Paddle Stacking) ---------- */
  function renderQueue() {
    return shell(
      "queue",
      `
      <div class="hero">
        <div><h1>Queue & Court Assignment</h1></div>
        <button class="btn" id="pl-toggle" aria-expanded="${showList}">${showList ? "Hide player list" : "Player list"} (${waiting("Novice").length + waiting("Beginner").length})</button>
      </div>
      ${showList ? `<div class="grid display-queues" style="margin-bottom:18px">${queueCard("Novice")}${queueCard("Beginner")}</div>` : ""}

      <section class="card pq-card court-assignment-wrap">
        <div class="ca-title"><span class="ca-user">👤</span><div><h2>Court Assignment</h2></div></div>
        <div class="court-assign-grid">
          ${COURTS.map((c, i) => courtAssignCard(c, i)).join("")}
        </div>
      </section>

      ${renderStackingBoard()}
    `,
    );
  }

  function renderLiveQueue() {
    const active = activeMatches();
    const lastUpdated = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const courtCards = COURTS.map((court, index) => {
      const m = data.active[court];
      const players = m ? m.playerIds.map(playerById).filter(Boolean) : [];
      return `<section class="card court-card pq-card"><div class="between"><h3>${court}</h3><span class="pill">${m ? "● PLAYING" : "AVAILABLE"}</span></div>${m ? `<div class="court" style="display:inline-block;margin:12px 0">${esc(m.level)} match</div><div class="match-players">${players.map(p => `<div class="match-player">${avatar(p)}<div><strong>${esc(p.name)}</strong><small style="display:block;color:var(--muted)">${esc(p.level)}</small></div></div>`).join("")}</div><div class="between" style="margin-top:16px"><div><small class="muted">TIME REMAINING</small><div class="display-clock" data-timer="${m.id}">${m.started ? fmtElapsed(m) : "Paused"}</div></div><div style="text-align:right"><small class="muted">EST. COMPLETION</small><strong>${m.endsAt ? new Date(m.endsAt).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"}) : "—"}</strong></div></div>` : `<div class="court-empty">Ready for the next match</div>`}</section>`;
    }).join("");
    const inMatch = active.flatMap(m => m.playerIds.map(playerById).filter(Boolean));
    const queued = ["Novice", "Beginner"].flatMap(level => waiting(level).map((p, i) => ({ p, i })));
    const tiles = queued.map(({ p, i }) => `<div class="lv-tile">${avatar(p)}<div><strong>${esc(p.name)}</strong><small>#${i+1} ${esc(p.level)} · ${Number(p.gamesPlayed || 0)} plays</small><small>${waited(p)}</small><small>Approx. ${Math.ceil((i+1)/12)*20} min wait</small></div>${i<4?'<span class="pill">NEXT</span>':''}</div>`).join("");
    const side = inMatch.map(p => `<div class="lv-person">${avatar(p)}<div><strong>${esc(p.name)}</strong><small>${Number(p.gamesPlayed || 0)} plays</small></div></div>`).join("");
    return shell("live", `<div class="lv-head"><div class="eyebrow">PickleQue · Real-time updates</div><h1>Live Courts <span class="pill"><i class="dot"></i> LIVE</span></h1><div class="row"><small class="muted">Last updated ${lastUpdated}</small><a class="btn" href="#/register" data-go="/register">＋ Register</a></div></div>
      <div class="lv-row"><div class="card lv-courts">${courtCards}</div><section class="card lv-side"><h2>Players in match</h2>${side || '<p class="muted">No one is on court.</p>'}</section></div>
      <section class="card lv-queue"><div class="between"><div><h2>Player queue</h2><p class="muted">${queued.length} waiting · Novice and Beginner</p></div><span class="pill"><i class="dot"></i> LIVE</span></div><div class="lv-tiles">${tiles || '<div class="empty">No players waiting.</div>'}</div></section>
      <div class="lv-status">Already registered? <a href="#/status" data-go="/status">Check your player status</a></div>`, "lv-main")
      .replace('class="sidebar"', 'class="sidebar lv-top"')
      .replace('class="main-shell"', 'class="main-shell lv-shell"')
      .replace(/<a class="brand"[\s\S]*?<\/a>/, '<a class="brand" href="#/live" data-go="/live"><img class="lv-logo" src="logo.png" alt="PickleQue"></a>');
  }

  function deviceId() {
    let id = localStorage.getItem("pq_device");
    if (!id) {
      id = Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(36)).join("-");
      localStorage.setItem("pq_device", id);
    }
    return id;
  }
  function renderRegister() {
    const mine = !isAdminFile && data.players.find((p) => p.code === localStorage.getItem(vkey("pq_my_code")));
    if (mine) {
      // devices that registered before this update start their 4 hours now
      if (!localStorage.getItem(vkey("pq_my_time"))) localStorage.setItem(vkey("pq_my_time"), Date.now());
      const until = Number(localStorage.getItem(vkey("pq_my_time"))) + LOCK_MS;
      if (Date.now() < until || mine.status === "playing") return shell("register", `<div class="narrow card form-card pq-card"><h1>You're already signed in</h1><p>This device is checked in as ${esc(mine.name)} (${esc(mine.code)}).</p><p data-until="${until}"></p><a class="btn" href="#/status?code=${esc(mine.code)}" data-go="/status?code=${esc(mine.code)}">View my status</a></div>`);
    }
    return shell(
      "register",
      `<div class="narrow card form-card pq-card"><div class="eyebrow">Player check-in</div><h1>Ready to play?</h1><p>Join the PickleQue line-up. Choose your level, add a photo if you'd like, and we'll take care of the queue.</p>${data.rates ? `<div class="notice">Open play: <b>${peso(data.rates.openPlay)}</b> per player · Court rental: <b>${peso(data.rates.rental)}</b> per hour</div>` : ""}<form id="register-form"><div class="photo-picker"><div id="photo-preview" class="avatar" style="width:64px;height:64px;font-size:17px">PQ</div><div><strong style="font-size:13px">Your player photo</strong><p>JPG, PNG or WEBP · Max 5 MB</p><label for="photo-file">＋ Upload photo</label><input id="photo-file" type="file" accept="image/jpeg,image/png,image/webp"></div><button type="button" id="remove-photo" class="btn ghost small" style="margin-left:auto">Remove</button></div><div class="field"><label for="player-name">Full name</label><input id="player-name" name="name" placeholder="e.g. Alex Santos" maxlength="60" required autocomplete="name"></div><div class="field"><label for="player-level">Playing level</label><select id="player-level" name="level" required><option value="">Select your level</option><option>Novice</option><option>Beginner</option></select><div class="hint">Novice and Beginner players are queued separately.</div></div><label class="row" style="align-items:flex-start;font-size:11px;color:var(--muted);margin:0 0 18px"><input type="checkbox" required style="margin-top:2px"> I confirm my details are correct and agree to appear on the public queue display.</label><button class="btn" type="submit" style="width:100%">Join the queue <span>→</span></button></form><div id="registration-result"></div></div>`,
      "",
    );
  }

  function renderStatus() {
    return shell(
      "status",
      `<div class="narrow"><div class="card form-card pq-card"><div class="eyebrow">Player portal</div><h1>Where am I in line?</h1><p>Enter your registration code to see your live queue position and match status.</p><form id="status-form"><div class="field"><label for="status-code">Registration code</label><input id="status-code" placeholder="e.g. PQ-8F2K9A" required autocomplete="off"></div><button class="btn" style="width:100%">Check my status →</button></form><div id="status-result"></div><div class="hint" style="margin-top:18px">Your code was shown after registration. Keep it handy for quick check-ins.</div></div></div>`,
    );
  }

  function renderLogin() {
    return `<div class="login-screen">
      <div class="login-aurora"></div>
      <div class="login-card pq-login">
        <img class="login-brand" src="logo.png" alt="PickleQue">
        <div class="eyebrow">Restricted access</div>
        <h1>${signupMode ? "Create account" : "Admin sign in"}</h1>
        <p>Manage registrations, queues, matches, and courts.</p>
        <form id="login-form">
          <div class="field"><label>Admin email</label><input name="email" type="email" required autocomplete="username" placeholder="admin@example.com"></div>
          <div class="field"><label>Password</label><input name="password" type="password" required minlength="${signupMode ? 8 : 1}" autocomplete="${signupMode ? "new-password" : "current-password"}" placeholder="${signupMode ? "At least 8 characters" : "Enter password"}"></div>
          ${signupMode ? `<div class="field"><label>Court rental (₱ per hour)</label><input name="rental" type="number" min="0" step="0.01" required></div>
          <div class="field"><label>Open play (₱ per player)</label><input name="openPlay" type="number" min="0" step="0.01" required></div>` : ""}
          <button class="btn" style="width:100%">${signupMode ? "Sign up" : "Sign in"} →</button>
        </form>
        <button type="button" class="btn secondary" data-action="toggle-signup" style="width:100%;margin-top:10px">${signupMode ? "I already have an account" : "Create an account"}</button>
        <div class="notice">Each account has its own separate players, queues and courts.</div>
        <a href="#/queue" data-go="/queue" class="login-back">← Back to live queue</a>
      </div>
    </div>`;
  }

  function renderAdmin() {
    if (sessionStorage.getItem(SESSION) !== "yes") {
      return renderLogin();
    }
    let players = data.players
      .slice()
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return `${nav("admin")}
    <div class="main-shell">
      <header class="appbar"><div class="appbar-title">☰ <span>Admin dashboard</span></div><div class="appbar-right"><span class="online-dot"></span><span>Live system</span></div></header>
      <main class="wrap pq-page">
        <div class="hero"><div><div class="eyebrow">Control room</div><h1>Admin dashboard</h1><p>Manage your players, matches, and court operations.</p></div><button class="btn secondary" data-action="logout">Sign out ↗</button></div>
        <div class="grid stats">
          <div class="card stat pq-card"><div class="stat-label">Registered players</div><div class="stat-value">${data.players.length}</div><div class="stat-note">All session registrations</div></div>
          <div class="card stat pq-card"><div class="stat-label">Waiting</div><div class="stat-value">${data.players.filter((p) => p.status === "waiting").length}</div><div class="stat-note">In both queues</div></div>
          <div class="card stat pq-card"><div class="stat-label">On court</div><div class="stat-value">${activeMatches().length * 4}</div><div class="stat-note">Players in active matches</div></div>
          <div class="card stat pq-card"><div class="stat-label">Completed matches</div><div class="stat-value">${data.history.length}</div><div class="stat-note">Session history</div></div>
        </div>
        <section class="card pq-card" style="margin-bottom:18px"><div class="between"><div><h2 style="font:800 17px Manrope;margin:0">Player registration QR</h2><p class="muted" style="font-size:12px">Scan to open the self-registration page on a phone.</p><code>${esc(publicUrl("#/register"))}</code></div><div id="registration-qr" class="qr-box" style="min-width:170px;min-height:170px"></div></div></section>
        <section class="card pq-card" style="margin-bottom:18px"><div class="between"><div><h2 style="font:800 17px Manrope;margin:0">Queue automation</h2><p class="muted" style="font-size:12px">Manual mode: registration never sends players to courts automatically. Admin controls every queue and court assignment.</p></div><button class="btn ${data.paused ? "" : "secondary"}" data-action="toggle-pause">${data.paused ? "▶ Enable queue" : "Ⅱ Pause queue"}</button></div></section>
        <section class="card pq-card" style="margin-bottom:18px"><div class="section-head"><div><h2>Prices</h2><p>Court rental per hour · Open play per player</p></div></div><form id="rates-form" class="row" style="align-items:flex-end;flex-wrap:wrap"><label>Court rental (₱)<input data-keep="rental" name="rental" type="number" min="0" step="0.01" required value="${esc(data.rates?.rental ?? "")}"></label><label>Open play (₱)<input data-keep="openPlay" name="openPlay" type="number" min="0" step="0.01" required value="${esc(data.rates?.openPlay ?? "")}"></label><button class="btn small">Save prices</button></form></section>
        <section class="card pq-card" style="margin-bottom:18px"><div class="section-head"><div><h2>Inventory</h2><p>Paddles, balls, drinks and other items</p></div></div><form id="inv-form" class="row" style="align-items:flex-end;flex-wrap:wrap;margin-bottom:12px"><label>Item<input data-keep="item" name="name" maxlength="60" required></label><label>Quantity<input data-keep="qty" name="qty" type="number" min="0" step="1" required></label><label>Price (₱)<input data-keep="price" name="price" type="number" min="0" step="0.01" required></label><button class="btn small">+ Add item</button></form><div class="table-wrap"><table><thead><tr><th>Item</th><th>Quantity</th><th>Price</th><th></th></tr></thead><tbody>${inventory?.length ? inventory.map((x) => `<tr><td>${esc(x.name)}</td><td>${Number(x.qty)}</td><td>${peso(x.price)}</td><td><div class="row"><button class="btn small ghost" data-action="inv-minus" data-id="${x.id}" aria-label="Remove one">−</button><button class="btn small ghost" data-action="inv-plus" data-id="${x.id}" aria-label="Add one">+</button><button class="btn small" data-action="inv-sell" data-id="${x.id}">Sell</button><button class="btn small secondary" data-action="inv-rent" data-id="${x.id}">Rent${x.rentFee != null ? " " + peso(x.rentFee) : ""}</button><button class="btn small danger" data-action="inv-delete" data-id="${x.id}" aria-label="Delete item">×</button></div></td></tr>`).join("") : `<tr><td colspan="4" class="muted">${inventory ? "No items yet." : "Loading…"}</td></tr>`}</tbody></table></div></section>
        ${salesSection()}
        <div class="grid two">
          <section class="card pq-card"><div class="section-head"><div><h2>Novice queue</h2><p>FIFO · ${waiting("Novice").length} waiting</p></div><button class="btn small secondary" data-action="make-manual" data-level="Novice">Create match</button></div><div class="queue-list">${
            waiting("Novice").length
              ? waiting("Novice")
                  .map((p, i) => adminPlayerRow(p, i))
                  .join("")
              : '<div class="empty">No Novice players waiting.</div>'
          }</div></section>
          <section class="card pq-card"><div class="section-head"><div><h2>Beginner queue</h2><p>FIFO · ${waiting("Beginner").length} waiting</p></div><button class="btn small secondary" data-action="make-manual" data-level="Beginner">Create match</button></div><div class="queue-list">${
            waiting("Beginner").length
              ? waiting("Beginner")
                  .map((p, i) => adminPlayerRow(p, i))
                  .join("")
              : '<div class="empty">No Beginner players waiting.</div>'
          }</div></section>
        </div>
        <section class="card pq-card" style="margin-top:18px"><div class="section-head"><div><h2>Active courts</h2><p>Only Court 1, Court 2, and Court 3 are available.</p></div></div><div class="grid three">${COURTS.map((c) => (data.active[c] ? matchCard(data.active[c], true) : `<div class="match pq-card"><div class="between"><b>${c}</b><span class="pill">Available</span></div><p class="muted" style="font-size:12px">Ready for assignment</p></div>`)).join("")}</div></section>
        <section class="card pq-card" style="margin-top:18px"><div class="section-head"><div><h2>Registered players</h2><p>Manage profiles and queue status</p></div><div class="row"><input id="admin-player-search" type="search" placeholder="Search player name..." style="max-width:190px"><select id="admin-player-level" style="max-width:130px"><option value="all">All categories</option><option value="Novice">Novice</option><option value="Beginner">Beginner</option></select><button class="btn small secondary" data-action="export">↓ Export CSV</button><button class="btn small ghost" data-action="reset">Reset session</button></div></div><div class="table-wrap"><table><thead><tr><th>Player</th><th>Level</th><th>Code</th><th>Registered</th><th>Status</th><th>Queue controls</th></tr></thead><tbody>${players.length ? players.map((p) => `<tr data-player-name="${esc(p.name.toLowerCase())}" data-player-level="${esc(p.level)}"><td><div class="player-cell">${avatar(p)}<b>${esc(p.name)}</b></div></td><td>${esc(p.level)}</td><td>${esc(p.code)}</td><td>${new Date(p.createdAt).toLocaleString()}</td><td>${esc(statusLabel(p))}<br><small>${waited(p)}</small></td><td><div class="row"><button class="btn small secondary" data-action="edit-photo" data-id="${p.id}">Photo</button>${p.photo ? `<button class="btn small ghost" data-action="remove-photo" data-id="${p.id}">Clear photo</button>` : ""}${p.status === "waiting" ? `<button class="btn small ghost" data-action="move-up" data-id="${p.id}" title="Move up">↑</button><button class="btn small ghost" data-action="move-down" data-id="${p.id}" title="Move down">↓</button><button class="btn small ghost" data-action="skip" data-id="${p.id}">Skip</button>` : ["skipped", "done"].includes(p.status) ? `<button class="btn small secondary" data-action="requeue" data-id="${p.id}">Requeue</button>` : ""}<button class="btn small danger" data-action="remove-player" data-id="${p.id}">×</button></div></td></tr>`).join("") : '<tr><td colspan="6" class="muted">No registrations yet.</td></tr>'}</tbody></table></div></section>
        <section class="card pq-card" style="margin-top:18px"><div class="section-head"><div><h2>Match history</h2><p>${data.history.length} completed matches</p></div><button class="btn small secondary" data-action="history-csv">↓ Export history</button></div>${data.history.length ? data.history.map((m) => `<div class="player-row pq-row"><span class="court">${esc(m.court)}</span>${(m.playerIds || []).map(playerById).filter(Boolean).map((x) => avatar(x)).join("")}<div class="player-meta"><strong>${esc(m.level)} · ${m.names.map(esc).join(", ")}</strong><small>${new Date(m.startedAt).toLocaleString()} · Completed ${new Date(m.endedAt).toLocaleTimeString()}</small></div></div>`).join("") : '<div class="empty">Completed matches will appear here.</div>'}</section>
      </main>
      <div class="footer">© ${new Date().getFullYear()} PickleQue · Admin console</div>
    </div>`;
  }

  function adminPlayerRow(p, i) {
    return `<div class="player-row pq-row" style="animation-delay:${i * 45}ms">${avatar(p)}<div class="player-meta"><strong>${esc(p.name)}</strong><small>${esc(p.code)} · 🎾 ${Number(p.gamesPlayed || 0)} games played</small><small>${waited(p)}</small></div><div class="row"><button class="btn small ghost" data-action="move-up" data-id="${p.id}" title="Move up">↑</button><button class="btn small ghost" data-action="move-down" data-id="${p.id}" title="Move down">↓</button><button class="btn small ghost" data-action="skip" data-id="${p.id}">Skip</button></div></div>`;
  }

  function render() {
    data = load();
    const r = route();
    const app = $("#app");
    const adminPage = ["admin", "login", "queue"].includes(r);
    if (adminPage && !isAdminFile) {
      const paths = { admin: "/admin", login: "/admin/login", queue: "/admin/queue", live: "/live", register: "/register", status: "/status" };
      const hash = location.hash.startsWith("#/") ? location.hash : "#" + paths[r];
      location.replace("admin.html" + location.search + hash);
      return;
    }
    const samePage = r === drawnRoute;
    drawnRoute = r;
    drawnSig = cloudSig;
    app.classList.toggle("no-anim", samePage);
    const search = $("#admin-player-search")?.value || "";
    const level = $("#admin-player-level")?.value || "all";
    const typing = document.activeElement?.id === "admin-player-search";
    const drafts = $$("[data-keep]").filter((el) => el.value !== el.defaultValue).map((el) => [el.dataset.keep, el.value]);
    app.innerHTML =
      r === "register"
        ? renderRegister()
        : r === "live"
          ? renderLiveQueue()
          : r === "status"
          ? renderStatus()
          : r === "admin"
            ? renderAdmin()
            : r === "queue"
              ? (sessionStorage.getItem(SESSION) === "yes" ? renderQueue() : renderLogin())
              : r === "login"
              ? renderLogin()
              : renderQueue();
    const page = app.querySelector(".pq-page");
    if (page) {
      page.classList.remove("pq-enter");
      void page.offsetWidth;
      page.classList.add("pq-enter");
    }
    if (r === "admin" && window.QRCode && $("#registration-qr")) {
      try { new QRCode($("#registration-qr"), { text: publicUrl("#/register"), width: 140, height: 140 }); } catch {}
    }
    drafts.forEach(([k, v]) => { const el = $(`[data-keep="${k}"]`); if (el) el.value = v; });
    bind();
    tickWaits();
    if (r === "admin" && $("#admin-player-search")) {
      const box = $("#admin-player-search");
      box.value = search;
      $("#admin-player-level").value = level;
      box.dispatchEvent(new Event("input", { bubbles: true }));
      if (typing) box.focus();
    }
    const code = currentQuery().get("code") || statusCode;
    if (r === "status" && code) {
      $("#status-code").value = code;
      $("#status-form").dispatchEvent(new Event("submit", { cancelable: true }));
    }
  }

  /* ---------- Event delegation + drag/drop + slot search ---------- */
  function bind() {
    const app = $("#app");
    if (app._pqBound) return;
    app._pqBound = true;

    app.addEventListener("click", (e) => {
      const goEl = e.target.closest("[data-go]");
      if (goEl) {
        e.preventDefault();
        const path = goEl.dataset.go;
        go(path);
        return;
      }
      const actEl = e.target.closest("[data-action]");
      if (actEl) {
        e.preventDefault();
        action(
          actEl.dataset.action,
          actEl.dataset.id,
          actEl.dataset.level,
          actEl.dataset.slot,
          actEl.dataset.court,
        );
        return;
      }
      if (e.target.id === "status-now") {
        const code = e.target.dataset.code;
        if (code) go("/status?code=" + encodeURIComponent(code));
        return;
      }
      if (e.target.id === "remove-photo") {
        selectedPhoto = "";
        selectedPhotoFile = null;
        const prev = $("#photo-preview");
        if (prev) prev.textContent = "PQ";
        const file = $("#photo-file");
        if (file) file.value = "";
        return;
      }
    });

    app.addEventListener("submit", (e) => {
      if (e.target.id === "register-form") register(e);
      else if (e.target.id === "status-form") checkStatus(e);
      else if (e.target.id === "login-form") login(e);
      else if (e.target.id === "rates-form") saveRates(e);
      else if (e.target.id === "inv-form") addItem(e);
    });

    const filterAdminPlayers = () => {
      const q = ($("#admin-player-search")?.value || "").trim().toLowerCase();
      const level = $("#admin-player-level")?.value || "all";
      $$("tbody tr[data-player-name]").forEach(row => {
        row.hidden = !(row.dataset.playerName.includes(q) && (level === "all" || row.dataset.playerLevel === level));
      });
    };
    app.addEventListener("input", e => { if (e.target.id === "admin-player-search") filterAdminPlayers(); });
    app.addEventListener("change", (e) => {
      if (e.target.id === "photo-file") previewPhoto(e);
      if (e.target.id === "admin-player-level") filterAdminPlayers();
    });

    /* Drag & drop players between slots / columns */
    let dragPlayer = null,
      dragFrom = null;
    app.addEventListener("dragstart", (e) => {
      const el = e.target.closest(".stack-player");
      if (!el) return;
      dragPlayer = el.dataset.player;
      dragFrom = { level: el.dataset.fromLevel, slot: el.dataset.fromSlot };
      el.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
      try {
        e.dataTransfer.setData("text/plain", dragPlayer);
      } catch {}
    });
    app.addEventListener("dragend", (e) => {
      const el = e.target.closest(".stack-player");
      if (el) el.classList.remove("dragging");
      $$(".stack-players.drag-over").forEach((x) =>
        x.classList.remove("drag-over"),
      );
      dragPlayer = null;
      dragFrom = null;
    });
    app.addEventListener("dragover", (e) => {
      const zone = e.target.closest(".stack-players");
      if (!zone) return;
      e.preventDefault();
      zone.classList.add("drag-over");
    });
    app.addEventListener("dragleave", (e) => {
      const zone = e.target.closest(".stack-players");
      if (zone) zone.classList.remove("drag-over");
    });
    app.addEventListener("drop", (e) => {
      const zone = e.target.closest(".stack-players");
      if (!zone || !dragPlayer || !dragFrom) return;
      e.preventDefault();
      zone.classList.remove("drag-over");
      const toLevel = zone.dataset.drop,
        toSlotId = zone.dataset.slot;
      moveQueuedPlayer(dragPlayer, dragFrom.level, dragFrom.slot, toLevel, toSlotId);
    });

    app.addEventListener("change", (e) => {
      const el = e.target;
      if (!el.classList.contains("p-move") || !el.value) return;
      const [toLevel, toSlotId] = el.value.split("|");
      moveQueuedPlayer(el.dataset.id, el.dataset.level, el.dataset.slot, toLevel, toSlotId);
    });

    /* Search dropdowns inside slots / court boxes */
    app.addEventListener("input", (e) => {
      if (e.target.classList.contains("slot-search"))
        renderSlotSearch(e.target);
      if (e.target.classList.contains("court-search"))
        renderCourtSearch(e.target);
    });
    app.addEventListener("focusin", (e) => {
      if (e.target.classList.contains("slot-search"))
        renderSlotSearch(e.target);
      if (e.target.classList.contains("court-search"))
        renderCourtSearch(e.target);
    });
    app.addEventListener("mousedown", (e) => {
      if (e.target.closest(".search-results")) e.preventDefault();
    });
    app.addEventListener("focusout", (e) => {
      const wrap = e.target.closest(".stack-search, .ca-search");
      if (wrap && !wrap.contains(e.relatedTarget))
        wrap.querySelector(".search-results")?.classList.remove("open");
    });
  }

  function moveQueuedPlayer(playerId, fromLevel, fromSlotId, toLevel, toSlotId) {
    const fromSlot = findSlot(fromLevel, fromSlotId);
    const toSlot = findSlot(toLevel, toSlotId);
    if (!toSlot || toSlot === fromSlot) return;
    if (toSlot.playerIds.length >= 4) {
      toast("This queue slot already has 4 players.");
      return;
    }
    if (fromSlot) fromSlot.playerIds = fromSlot.playerIds.filter((id) => id !== playerId);
    if (!toSlot.playerIds.includes(playerId)) toSlot.playerIds.push(playerId);
    save();
    render();
  }

  function moveMenu(level, slot, p) {
    const options = ["Novice", "Beginner"].flatMap((lv) =>
      data.stack[lv]
        .filter((s) => s.id !== slot.id || lv !== level)
        .filter((s) => s.playerIds.length < 4)
        .map((s) => `<option value="${lv}|${s.id}">${lv} ${esc(s.label)}</option>`),
    );
    return `<select class="p-move" aria-label="Move ${esc(p.name)}" data-id="${p.id}" data-level="${level}" data-slot="${slot.id}" ${options.length ? "" : "disabled"}><option value="">Move</option>${options.join("")}</select>`;
  }

  function findSlot(level, slotId) {
    if (!data.stack[level]) return null;
    return data.stack[level].find((s) => s.id === slotId) || null;
  }

  function renderSlotSearch(input) {
    const level = input.dataset.level,
      slotId = input.dataset.slot;
    const slot = findSlot(level, slotId);
    if (!slot) return;
    let box = input.parentElement.querySelector(".search-results");
    if (!box) {
      box = document.createElement("div");
      box.className = "search-results";
      input.parentElement.append(box);
    }
    const q = input.value.trim().toLowerCase();
    const list = unstackedWaiting(level)
      .filter(
        (p) =>
          !q ||
          p.name.toLowerCase().includes(q) ||
          p.code.toLowerCase().includes(q),
      );
    if (!list.length) {
      box.innerHTML = `<div class="search-empty">${q ? "No player matches your search." : "No unassigned waiting players."}</div>`;
      box.classList.add("open");
      return;
    }
    box.innerHTML = list
      .map(
        (p) =>
          `<button type="button" class="search-result" data-action="slot-add-player" data-level="${level}" data-slot="${slotId}" data-id="${p.id}">${avatar(p)}<span>${esc(p.name)}</span><small>#${queuePosition(p) || "—"}</small></button>`,
      )
      .join("");
    box.classList.add("open");
  }

  function renderCourtSearch(input) {
    const court = input.dataset.court;
    let box = input.parentElement.querySelector(".search-results");
    if (!box) {
      box = document.createElement("div");
      box.className = "search-results";
      input.parentElement.append(box);
    }
    const q = input.value.trim().toLowerCase();
    const m = data.active[court];
    const list = data.players
      .filter(
        (p) => p.status === "waiting" && (!m || (p.level === m.level && !m.playerIds.includes(p.id))),
      )
      .filter(
        (p) =>
          !q ||
          p.name.toLowerCase().includes(q) ||
          p.code.toLowerCase().includes(q),
      );
    if (!list.length) {
      box.innerHTML = `<div class="search-empty">${q ? "No player matches your search." : "No unassigned waiting players."}</div>`;
      box.classList.add("open");
      return;
    }
    box.innerHTML = list
      .map(
        (p) =>
          `<button type="button" class="search-result" data-action="court-add-player" data-court="${court}" data-id="${p.id}">${avatar(p)}<span>${esc(p.name)}</span><small>${esc(p.level[0])} · #${queuePosition(p) || "—"}</small></button>`,
      )
      .join("");
    box.classList.add("open");
  }

  function photoData(file, done) {
    if (!file) return;
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
      toast("Please choose a JPG, PNG, or WEBP image.");
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      toast("Photo must be 5 MB or smaller.");
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => toast("Could not read that photo.");
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => toast("That image could not be opened.");
      img.onload = () => {
        const scale = Math.min(1, 600 / Math.max(img.width, img.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        canvas
          .getContext("2d")
          .drawImage(img, 0, 0, canvas.width, canvas.height);
        done(canvas.toDataURL("image/jpeg", 0.72));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  }
  function previewPhoto(e) {
    const f = e.target.files[0];
    if (f && f.size > 5 * 1024 * 1024) { toast("Photo must be 5 MB or smaller."); e.target.value = ""; return; }
    selectedPhotoFile = f || null;
    photoData(f, (dataUrl) => {
      selectedPhoto = dataUrl;
      const prev = $("#photo-preview");
      if (prev)
        prev.innerHTML = `<img src="${selectedPhoto}" alt="Photo preview">`;
    });
  }

  async function register(e) {
    e.preventDefault();
    const name = $("#player-name").value.trim(), level = $("#player-level").value;
    if (!name || !["Novice", "Beginner"].includes(level)) return;
    // after 4 hours, this device's own old entry no longer blocks its name
    const expired = !isAdminFile && Date.now() - Number(localStorage.getItem(vkey("pq_my_time"))) >= LOCK_MS ? localStorage.getItem(vkey("pq_my_code")) : null;
    if (data.players.some(p => p.name.toLowerCase() === name.toLowerCase() && p.status !== "removed" && p.code !== expired)) { toast("This player is already registered."); return; }
    const id = uid(), code = "PQ-" + id.slice(0, 6);
    let photoUrl = selectedPhoto;
    if (supabaseClient && selectedPhotoFile) {
      const ext = ({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" })[selectedPhotoFile.type];
      if (!ext || selectedPhotoFile.size > 5 * 1024 * 1024) { toast("Upload a JPG, PNG or WEBP photo no larger than 5 MB."); return; }
      const path = `${id}/${Date.now()}.${ext}`;
      const { error: uploadError } = await supabaseClient.storage.from(pqConfig.storageBucket || "player-photos").upload(path, selectedPhotoFile, { upsert: false, contentType: selectedPhotoFile.type });
      if (uploadError) { console.error(uploadError); toast("Photo upload failed. Please try again."); return; }
      photoUrl = supabaseClient.storage.from(pqConfig.storageBucket || "player-photos").getPublicUrl(path).data.publicUrl;
    }
    const player = { id, code, name, level, photo: photoUrl, status: "waiting", createdAt: new Date().toISOString() };
    if (supabaseClient) {
      const { data: result, error } = await supabaseClient.rpc("pq_register_player", { p_venue: VENUE, p_player: { ...player, deviceId: deviceId() } });
      if (error?.message?.includes("DEVICE_USED")) { toast("This device is already signed in. You can check in again 4 hours after your last check-in."); return; }
      if (error) { console.error(error); toast(error.message?.includes("already") ? "This player is already registered." : "Registration could not be saved. Please try again."); return; }
      await refreshCloudState(false);
      const registered = data.players.find(x => x.id === id) || result?.player || player;
      showRegistrationSuccess(registered);
      return;
    }
    data.players = data.players.filter(p => !(p.code === expired && p.name.toLowerCase() === name.toLowerCase()));
    data.players.push(player); placeNewPlayer(player); autoAssign(); save(); showRegistrationSuccess(player);
  }
  function showRegistrationSuccess(p) {
    const result = $("#registration-result"); if (!result) return;
    const code = p.code, name = p.name, level = p.level;
    if (!isAdminFile) { localStorage.setItem(vkey("pq_my_code"), code); localStorage.setItem(vkey("pq_my_time"), Date.now()); }
    const position = p.status === "playing" ? "Match assigned" : "#" + (queuePosition(p) || "—");
    const queueSection = ["Novice", "Beginner"].map(lv => {
      const list = waiting(lv);
      return `<section class="card pq-card" style="margin-top:12px;padding:16px"><div class="between"><strong>${lv} live queue</strong><span class="pill">${list.length} waiting</span></div>${list.length ? list.slice(0,8).map((x,i)=>`<div class="queue-bigrow"><span class="queue-no">#${i+1}</span>${avatar(x)}<div style="flex:1"><strong>${esc(x.name)}</strong><small>${esc(statusLabel(x))}</small></div>${x.id===p.id?'<span class="pill">YOU</span>':''}</div>`).join("") : '<div class="empty">No players waiting.</div>'}</section>`;
    }).join("");
    const m = activeMatches().find(x => x.id === p.matchId);
    result.innerHTML = `<div class="success-panel pq-pop"><div class="success-icon">✓</div><div class="eyebrow">Player check-in complete</div><h2 style="font:800 22px Manrope;margin:8px 0">Welcome, ${esc(name)}!</h2><p class="muted" style="font-size:12px">You are now checked in. Your live queue and player status are shown below.</p><div class="ticket"><div class="between"><span class="eyebrow">Your queue ticket</span><span class="pill">${esc(level)}</span></div><div class="ticket-number">${esc(code)}</div><div class="ticket-grid"><div><small>QUEUE POSITION</small><strong>${position}</strong></div><div><small>PLAYER STATUS</small><strong>${esc(statusLabel(p))}</strong></div></div><div id="player-qr" class="qr-box" style="margin-top:15px"></div></div><div class="card pq-card" style="text-align:left;padding:16px;margin-top:12px"><div class="between"><strong>My player status</strong><span class="pill">${esc(statusLabel(p))}</span></div><h2 style="font:800 24px Manrope;margin:12px 0 4px">${p.status === "waiting" ? (queuePosition(p) ? "#"+queuePosition(p) : "Waiting") : p.status === "playing" ? "On court" : esc(statusLabel(p))}</h2><p class="muted" style="font-size:12px;margin:0">${m ? `${esc(m.court)} · ${esc(m.level)} match` : "Your queue position will update as players are assigned."}</p>${queueInfo(p)}<a class="btn" href="#/status?code=${encodeURIComponent(code)}" data-go="/status?code=${encodeURIComponent(code)}" style="width:100%;margin-top:14px">Open full player status →</a></div><div style="text-align:left;margin-top:20px"><div class="section-head"><div><h2>Live queue</h2><p>Current waiting players by category</p></div><span class="pill"><i class="dot"></i> Live</span></div>${queueSection}</div></div>`;
    try { if (window.QRCode) new QRCode($("#player-qr"), { text: publicUrl("#/status?code=" + encodeURIComponent(code)), width: 140, height: 140 }); } catch {}
    const rf = $("#register-form"); if (rf) { rf.reset(); rf.classList.add("hidden"); }
    selectedPhoto = ""; selectedPhotoFile = null;
    const prev = $("#photo-preview"); if (prev) prev.textContent = "PQ";
    toast("Successfully checked in!");
  }

  function checkStatus(e) {
    e.preventDefault();
    const code = $("#status-code").value.trim().toUpperCase();
    statusCode = code;
    const p = data.players.find((x) => x.code.toUpperCase() === code);
    const out = $("#status-result");
    if (!p) {
      out.innerHTML =
        '<div class="notice">We could not find that registration code. Please check and try again.</div>';
      return;
    }
    if (!isAdminFile) {
      localStorage.setItem(vkey("pq_watch_code"), code);
      setTimeout(watchQueueOne);
    }
    let pos = queuePosition(p),
      m = activeMatches().find((x) => x.id === p.matchId);
    const html = `<div class="status-banner pq-pop" style="margin-top:20px"><div style="font-size:11px;color:#cde2d2">${esc(p.level)} PLAYER</div><div class="big">${p.status === "waiting" ? "#" + pos : p.status === "playing" ? "On court" : esc(statusLabel(p))}</div><p>${p.status === "waiting" ? "Your place in the FIFO queue" : p.status === "playing" ? "Your match is ready. Head to your court." : "Your current player status"}</p></div><div class="player-row pq-row">${avatar(p)}<div class="player-meta"><strong>${esc(p.name)}</strong><small>${esc(p.code)} · 🎾 ${Number(p.gamesPlayed || 0)} games played</small><small>${waited(p)}</small></div><span class="pill">${esc(statusLabel(p))}</span></div>${
      m
        ? `<div class="ticket"><b>${esc(m.court)} · ${esc(m.level)} match</b><div class="match-players" style="margin-top:12px">${m.playerIds
            .map(playerById)
            .filter(Boolean)
            .map(
              (x) =>
                `<div class="match-player">${avatar(x)}<strong>${esc(x.name)}</strong></div>`,
            )
            .join("")}</div></div>`
        : ""
    }${queueInfo(p)}<p class="hint">Your status refreshes automatically when the shared queue changes.</p>`;
    if (out._html !== html) out.innerHTML = out._html = html;
    tickWaits();
  }

  // Loads the signed-in account's own queue, creating it the first time.
  async function switchVenue() {
    const { data: venue, error } = await supabaseClient.rpc("pq_my_venue");
    if (error) { console.error(error); toast("Could not load your queue. Run supabase-accounts.sql."); return false; }
    if (Number(venue) === VENUE) return false;
    localStorage.setItem("pq_admin_venue", venue);
    location.reload();
    return true;
  }
  async function loadAccountData(session) {
    // prices typed at sign-up are saved the first time the account signs in
    const rates = session.user.user_metadata?.rates;
    if (cloudReady && !data.rates && rates) { data.rates = rates; save(); }
    const { data: row, error } = await supabaseClient.from("pq_inventory").select("items,sales").eq("venue_id", VENUE).maybeSingle();
    if (error) { console.error(error); toast("Could not load inventory. Run supabase-sales.sql."); return; }
    inventory = row?.items || [];
    sales = row?.sales || [];
  }
  // Reads the latest stock and sales first, so another device's changes are kept.
  let inventoryChain = Promise.resolve();
  function changeInventory(change) {
    const run = inventoryChain.then(async () => {
      if (!inventory) { toast("Inventory has not loaded yet."); return false; }
      const { data: row, error: readError } = await supabaseClient.from("pq_inventory").select("items,sales").eq("venue_id", VENUE).maybeSingle();
      if (readError) { console.error(readError); toast("Inventory could not be saved."); return false; }
      const next = change(row?.items || [], row?.sales || []);
      if (!next) return false;
      const { error } = await supabaseClient.from("pq_inventory").upsert({ venue_id: VENUE, ...next });
      if (error) { console.error(error); toast("Inventory could not be saved."); return false; }
      inventory = next.items;
      sales = next.sales;
      render();
      return true;
    });
    inventoryChain = run.catch(console.error);
    return run;
  }
  function inventoryAction(a, id) {
    if (a === "inv-sell" || a === "inv-rent") {
      const type = a === "inv-rent" ? "rental" : "sale";
      const shown = inventory?.find((x) => x.id === id);
      if (!shown) return;
      let fee = shown.rentFee;
      if (type === "rental" && fee == null) {
        const answer = prompt("Rental fee for " + shown.name + " (₱)");
        if (answer === null) return;
        fee = Number(answer);
        if (!answer.trim() || !(fee >= 0)) { toast("Enter a valid fee."); return; }
      }
      changeInventory((items, list) => {
        const item = items.find((x) => x.id === id);
        if (!item || item.qty < 1) { toast("Out of stock."); return null; }
        return {
          items: items.map((x) => x.id === id ? { ...x, qty: x.qty - 1, ...(type === "rental" ? { rentFee: fee } : {}) } : x),
          sales: [{ id: uid(), itemId: id, name: item.name, type, amount: type === "rental" ? fee : item.price, at: new Date().toISOString() }, ...list],
        };
      });
    } else if (a === "inv-return" || a === "inv-undo") {
      if (a === "inv-undo" && !confirm("Undo this record?")) return;
      changeInventory((items, list) => {
        const record = list.find((x) => x.id === id);
        if (!record || (a === "inv-return" && record.returnedAt)) return null;
        // a returned rental is already back in stock
        const restock = record.returnedAt ? 0 : 1;
        return {
          items: items.map((x) => x.id === record.itemId ? { ...x, qty: x.qty + restock } : x),
          sales: a === "inv-undo" ? list.filter((x) => x.id !== id) : list.map((x) => x.id === id ? { ...x, returnedAt: new Date().toISOString() } : x),
        };
      });
    } else {
      const item = inventory?.find((x) => x.id === id);
      if (!item || (a === "inv-delete" && !confirm("Delete " + item.name + "?"))) return;
      changeInventory((items, list) => ({
        items: a === "inv-delete"
          ? items.filter((x) => x.id !== id)
          : items.map((x) => x.id === id ? { ...x, qty: Math.max(0, x.qty + (a === "inv-plus" ? 1 : -1)) } : x),
        sales: list,
      }));
    }
  }
  const dayOf = (iso) => new Date(iso).toLocaleDateString("en-CA"); // YYYY-MM-DD, local time
  function salesSection() {
    const today = dayOf(new Date().toISOString());
    const days = {};
    for (const x of sales) {
      const d = (days[dayOf(x.at)] ||= { sale: 0, rental: 0 });
      d[x.type] += Number(x.amount);
    }
    const t = days[today] || { sale: 0, rental: 0 };
    const list = sales.filter((x) => dayOf(x.at) === today || (x.type === "rental" && !x.returnedAt));
    return `<section class="card pq-card" style="margin-bottom:18px"><div class="section-head"><div><h2>Sales and rentals</h2><p>Today: <b>${peso(t.sale + t.rental)}</b> · Sales ${peso(t.sale)} · Rentals ${peso(t.rental)}</p></div><button class="btn small secondary" data-action="sales-csv">↓ Export sales</button></div>
      <div class="table-wrap"><table><thead><tr><th>Time</th><th>Item</th><th>Type</th><th>Amount</th><th></th></tr></thead><tbody>${list.length ? list.map((x) => `<tr><td>${new Date(x.at).toLocaleString()}</td><td>${esc(x.name)}</td><td>${x.type === "rental" ? (x.returnedAt ? "Rental, returned" : "Rental, still out") : "Sale"}</td><td>${peso(x.amount)}</td><td><div class="row">${x.type === "rental" && !x.returnedAt ? `<button class="btn small secondary" data-action="inv-return" data-id="${x.id}">Returned</button>` : ""}<button class="btn small ghost" data-action="inv-undo" data-id="${x.id}">Undo</button></div></td></tr>`).join("") : '<tr><td colspan="5" class="muted">Nothing recorded today.</td></tr>'}</tbody></table></div>
      <h3>Daily totals</h3><div class="table-wrap"><table><thead><tr><th>Date</th><th>Sales</th><th>Rentals</th><th>Total</th></tr></thead><tbody>${Object.keys(days).sort().reverse().slice(0, 14).map((d) => `<tr><td>${d}</td><td>${peso(days[d].sale)}</td><td>${peso(days[d].rental)}</td><td><b>${peso(days[d].sale + days[d].rental)}</b></td></tr>`).join("") || '<tr><td colspan="4" class="muted">No sales yet.</td></tr>'}</tbody></table></div></section>`;
  }
  async function addItem(e) {
    e.preventDefault();
    const fd = new FormData(e.target), name = String(fd.get("name")).trim();
    if (!name) return;
    const form = e.target;
    const item = { id: uid(), name, qty: Number(fd.get("qty")), price: Number(fd.get("price")) };
    form.reset();
    if (!(await changeInventory((items, list) => ({ items: [...items, item], sales: list })))) toast("Item was not added. Please try again.");
  }
  function saveRates(e) {
    e.preventDefault();
    const fd = new FormData(e.target);
    data.rates = { rental: Number(fd.get("rental")), openPlay: Number(fd.get("openPlay")) };
    e.target.reset();
    if (save()) { render(); toast("Prices saved."); }
  }
  async function login(e) {
    e.preventDefault();
    if (!supabaseClient) { toast("Configure Supabase before enabling admin sign-in."); return; }
    const fd = new FormData(e.target);
    const creds = { email: fd.get("email"), password: fd.get("password") };
    const { data: auth, error } = signupMode
      ? await supabaseClient.auth.signUp({ ...creds, options: { emailRedirectTo: location.origin + location.pathname, data: { rates: { rental: Number(fd.get("rental")), openPlay: Number(fd.get("openPlay")) } } } })
      : await supabaseClient.auth.signInWithPassword(creds);
    if (error) { console.error(error); toast(signupMode ? error.message : "Sign-in failed. Check your email and password."); return; }
    if (!auth?.session) { toast("Check your email to confirm your account, then sign in."); signupMode = false; render(); return; }
    signupMode = false;
    sessionStorage.setItem(SESSION, "yes");
    history.replaceState({}, "", "#/admin");
    if (!(await switchVenue())) { await refreshCloudState(false); await loadAccountData(auth.session); render(); }
  }

  function action(a, id, level, slotId, court) {
    let p = playerById(id);

    if (a === "toggle-signup") {
      signupMode = !signupMode;
      render();
      return;
    }
    if (a === "logout") {
      sessionStorage.removeItem(SESSION);
      localStorage.removeItem("pq_admin_venue");
      Promise.resolve(supabaseClient?.auth.signOut()).finally(() => {
        history.replaceState({}, "", "#/admin/login");
        location.reload();
      });
      return;
    }

    /* ---- Paddle Stacking actions ---- */
    if (a === "add-slot" && level) {
      data.stack[level].push({
        id: uid(),
        label: "Queue " + (data.stack[level].length + 1),
        playerIds: [],
      });
      renumberQueues(data.stack[level]);
      save();
      render();
      return;
    }
    if (a === "remove-slot" && level && slotId) {
      const slots = data.stack[level];
      if (slots[0]?.id === slotId) {
        toast("Queue 1 is protected.");
        return;
      }
      if (slots.length <= 1) {
        toast("At least one queue slot is required.");
        return;
      }
      data.stack[level] = slots.filter((s) => s.id !== slotId);
      renumberQueues(data.stack[level]);
      save();
      render();
      return;
    }
    if (a === "slot-add" && level && slotId) {
      const slot = findSlot(level, slotId);
      if (!slot) return;
      const input = $(
        `.slot-search[data-level="${level}"][data-slot="${slotId}"]`,
      );
      const q = (input?.value || "").trim().toLowerCase();
      const candidates = unstackedWaiting(level);
      const found = q
        ? candidates.find(
            (x) =>
              x.name.toLowerCase().includes(q) ||
              x.code.toLowerCase().includes(q),
          )
        : candidates[0];
      if (!found) {
        toast("No matching waiting player found.");
        return;
      }
      if (slot.playerIds.length >= 4) {
        toast("This queue slot already has 4 players.");
        return;
      }
      slot.playerIds.push(found.id);
      save();
      render();
      return;
    }
    if (a === "slot-add-player" && level && slotId && id) {
      const slot = findSlot(level, slotId);
      if (!slot) return;
      if (slot.playerIds.length >= 4) {
        toast("This queue slot already has 4 players.");
        return;
      }
      if (!slot.playerIds.includes(id)) slot.playerIds.push(id);
      save();
      render();
      return;
    }
    if (a === "unstack" && level && slotId && id) {
      const slot = findSlot(level, slotId);
      if (!slot) return;
      slot.playerIds = slot.playerIds.filter((x) => x !== id);
      save();
      render();
      return;
    }
    if (a === "send-court" && level && slotId && court) {
      const slot = findSlot(level, slotId);
      if (!slot) return;
      const ps = slot.playerIds.map(playerById).filter(Boolean);
      if (ps.length !== 4) {
        toast("A court match needs exactly 4 players in the queue slot.");
        return;
      }
      if (data.active[court]) {
        toast(court + " already has an active match.");
        return;
      }
      if (!makeMatch(level, ps, court)) {
        toast("Could not assign these players to " + court + ".");
        return;
      }
      slot.playerIds = [];
      save();
      render();
      return;
    }
    if (a === "to-queue") {
      const el = $(".stacking-board");
      if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
      toast("Showing Paddle Stacking queue board.");
      return;
    }

    /* ---- Court Assignment box actions ---- */
    if (a === "start-court" && court) {
      const m = data.active[court];
      if (m) {
        m.started = true;
        m.startedAt = m.startedAt || new Date(serverNow()).toISOString();
        m.endsAt = m.endsAt || new Date(serverNow() + 20 * 60 * 1000).toISOString();
        save();
        render();
        return;
      }
      const lv = level || "Novice",
        sl = data.stack[lv].find((s) => s.playerIds.length === 4);
      if (sl && sl.playerIds.length === 4) {
        makeMatch(lv, sl.playerIds.map(playerById).filter(Boolean), court);
        sl.playerIds = [];
        save();
        render();
        return;
      }
      const w = unstackedWaiting(lv);
      if (w.length < 4) {
        toast("Need 4 waiting " + lv + " players to start " + court + ".");
        return;
      }
      if (makeMatch(lv, w.slice(0, 4), court)) {
        save();
        render();
      }
      return;
    }
    if (a === "pause-match" && id) {
      const m = data.matches.find((x) => x.id === id);
      if (!m) return;
      if (m.started) { m.started = false; m.pausedAt = new Date(serverNow()).toISOString(); }
      else {
        const pausedMs = m.pausedAt ? serverNow() - Date.parse(m.pausedAt) : 0;
        m.startedAt = new Date(Date.parse(m.startedAt) + pausedMs).toISOString();
        m.endsAt = new Date(Date.parse(m.endsAt || m.startedAt) + pausedMs).toISOString();
        m.started = true; delete m.pausedAt;
      }
      save();
      render();
      return;
    }
    if (a === "start-match" && id) {
      const m = data.matches.find((x) => x.id === id);
      if (!m) return;
      const pausedMs = m.pausedAt ? serverNow() - Date.parse(m.pausedAt) : 0;
      m.startedAt = new Date(Date.parse(m.startedAt) + pausedMs).toISOString();
      m.endsAt = new Date(Date.parse(m.endsAt || m.startedAt) + pausedMs).toISOString();
      m.started = true; delete m.pausedAt;
      save();
      render();
      return;
    }
    if (a === "finish-court" && court) {
      const m = data.active[court];
      if (!m) {
        toast("No active match on " + court + ".");
        return;
      }
      id = m.id;
    }
    if (a === "court-add" && court && !data.active[court]) {
      const q = ($(`.court-search[data-court="${court}"]`)?.value || "").trim().toLowerCase();
      const hit = data.players.find((x) => x.status === "waiting" && (x.name.toLowerCase().includes(q) || x.code.toLowerCase().includes(q)));
      if (!hit) { toast("No waiting player found."); return; }
      a = "court-add-player";
      id = hit.id;
    }
    if (a === "court-add" && court) {
      const input = $(`.court-search[data-court="${court}"]`);
      const q = (input?.value || "").trim().toLowerCase();
      const cands = data.players.filter((x) => x.status === "waiting");
      const found = q
        ? cands.find(
            (x) =>
              x.name.toLowerCase().includes(q) ||
              x.code.toLowerCase().includes(q),
          )
        : cands[0];
      if (!found) {
        toast("No waiting player found.");
        return;
      }
      let m = data.active[court];
      if (m) {
        if (found.level !== m.level) { toast("Novice and Beginner players cannot share a court match."); return; }
        if (m.playerIds.length >= 4) {
          toast(court + " already has 4 players.");
          return;
        }
        m.playerIds.push(found.id);
        found.status = "playing";
        found.matchId = m.id;
        save();
        render();
        return;
      }
      makeMatch(found.level, [found], court);
      save();
      render();
      return;
    }
    if (a === "court-add-player" && court && id) {
      const found = playerById(id);
      if (!found) return;
      let m = data.active[court];
      if (m) {
        if (found.level !== m.level) { toast("Novice and Beginner players cannot share a court match."); return; }
        if (m.playerIds.length >= 4) {
          toast(court + " already has 4 players.");
          return;
        }
        m.playerIds.push(id);
        found.status = "playing";
        found.matchId = m.id;
        save();
        render();
        return;
      }
      const w = waiting(found.level)
        .filter((x) => x.id !== id)
        .slice(0, 3);
      const players = [found, ...w];
      if (players.length < 4) {
        toast("Need 4 players of that level to create a court match.");
        return;
      }
      makeMatch(found.level, players, court);
      save();
      render();
      return;
    }

    /* ---- Existing dashboard / admin / queue actions ---- */
    if (a.startsWith("inv-")) { inventoryAction(a, id); return; }
    if (a === "sales-csv") {
      downloadCSV([["Date", "Time", "Item", "Type", "Amount", "Returned"],
        ...sales.map((x) => [dayOf(x.at), new Date(x.at).toLocaleTimeString(), x.name, x.type, x.amount, x.returnedAt || ""])],
        "pickleque-sales.csv");
      return;
    }
    if (a === "toggle-pause") {
      data.paused = !data.paused;
      save();
      render();
      return;
    }
    if (a === "finish") {
      let m = data.matches.find((x) => x.id === id);
      if (!m || data.active[m.court]?.id !== m.id) return;
      const returningPlayers = m.playerIds.map(playerById).filter(Boolean);
      returningPlayers.forEach((x) => {
        x.status = "waiting";
        x.gamesPlayed = Number(x.gamesPlayed || 0) + 1;
        x.joinedAt = new Date(serverNow()).toISOString();
        x.createdAt = x.joinedAt;
        delete x.matchId;
      });
      data.history.unshift({
        ...m,
        names: m.playerIds.map((pid) => playerById(pid)?.name || "Player"),
        endedAt: new Date(serverNow()).toISOString(),
      });
      delete data.active[m.court];
      for (const lv of ["Novice", "Beginner"])
        for (const slot of data.stack[lv])
          slot.playerIds = slot.playerIds.filter(
            (pid) => !m.playerIds.includes(pid),
          );
      queueFinishedPlayers(returningPlayers);
      save();
      render();
      return;
    }
    if (a === "recall-match") {
      let m = data.matches.find((x) => x.id === id);
      if (!m) return;
      const recalledPlayers = m.playerIds.map(playerById).filter(Boolean);
      recalledPlayers.forEach((x) => {
        x.status = "waiting";
        x.joinedAt = new Date(serverNow()).toISOString();
        delete x.matchId;
      });
      delete data.active[m.court];
      recalledPlayers.forEach(appendToQueue);
      data.paused = true;
      toast("Players recalled. Automation is paused; resume it when ready.");
      save();
      render();
      return;
    }
    if (a === "make-manual") {
      let q = waiting(level);
      if (q.length < 4) {
        toast("Four waiting players are needed to create a match.");
        return;
      }
      if (!makeMatch(level, q.slice(0, 4))) {
        toast("All courts are currently occupied.");
        return;
      }
      save();
      render();
      return;
    }
    if (a === "move-up" && p) {
      let q = waiting(p.level),
        i = q.findIndex((x) => x.id === id);
      if (i > 0) {
        let before = q[i - 1],
          t = before.createdAt;
        before.joinedAt ||= before.createdAt;
        p.joinedAt ||= p.createdAt;
        before.createdAt = p.createdAt;
        p.createdAt = t;
        save();
        render();
      }
      return;
    }
    if (a === "skip" && p) {
      p.status = "skipped";
      for (const lv of ["Novice", "Beginner"])
        for (const slot of data.stack[lv])
          slot.playerIds = slot.playerIds.filter((x) => x !== id);
      save();
      render();
      return;
    }
    if (a === "move-down" && p) {
      let q = waiting(p.level),
        i = q.findIndex((x) => x.id === id);
      if (i >= 0 && i < q.length - 1) {
        let after = q[i + 1],
          t = after.createdAt;
        after.joinedAt ||= after.createdAt;
        p.joinedAt ||= p.createdAt;
        after.createdAt = p.createdAt;
        p.createdAt = t;
        save();
        render();
      }
      return;
    }
    if (a === "remove-photo" && p) {
      p.photo = "";
      save();
      render();
      return;
    }
    if (a === "requeue" && p) {
      p.status = "waiting";
      p.createdAt = p.joinedAt = new Date(serverNow()).toISOString();
      appendToQueue(p);
      autoAssign();
      save();
      render();
      return;
    }
    if (a === "remove-player" && p) {
      if (!confirm("Remove " + p.name + " from this session?")) return;
      if (p.status === "playing") {
        toast("Finish or recall the active match before removing this player.");
        return;
      }
      data.players = data.players.filter((x) => x.id !== id);
      for (const lv of ["Novice", "Beginner"])
        for (const slot of data.stack[lv])
          slot.playerIds = slot.playerIds.filter((x) => x !== id);
      save();
      render();
      return;
    }
    if (a === "edit-photo" && p) {
      const inp = document.createElement("input");
      inp.type = "file";
      inp.accept = "image/jpeg,image/png,image/webp";
      inp.onchange = () =>
        photoData(inp.files[0], async (url) => {
          if (supabaseClient) {
            const bucket = supabaseClient.storage.from(pqConfig.storageBucket || "player-photos");
            const path = `${p.id}/${Date.now()}.jpg`;
            const { error } = await bucket.upload(path, await (await fetch(url)).blob(), { contentType: "image/jpeg" });
            if (error) { toast("Photo upload failed. Please try again."); return; }
            url = bucket.getPublicUrl(path).data.publicUrl;
            data = load();
            p = playerById(p.id);
            if (!p) return;
          }
          p.photo = url;
          save();
          render();
        });
      inp.click();
      return;
    }
    if (a === "export" || a === "history-csv") {
      let rows =
        a === "export"
          ? [
              ["Name", "Level", "Registration Code", "Status", "Games Played", "Registered"],
              ...data.players.map((x) => [
                x.name,
                x.level,
                x.code,
                x.status,
                Number(x.gamesPlayed || 0),
                x.createdAt,
              ]),
            ]
          : [
              ["Match ID", "Court", "Level", "Players", "Started", "Ended"],
              ...data.history.map((x) => [
                x.id,
                x.court,
                x.level,
                x.names.join(" / "),
                x.startedAt,
                x.endedAt,
              ]),
            ];
      downloadCSV(
        rows,
        a === "export"
          ? "pickleque-players.csv"
          : "pickleque-match-history.csv",
      );
      return;
    }
    if (a === "reset") {
      if (
        confirm(
          "Clear all players and matches from this browser? This cannot be undone.",
        )
      ) {
        data = { ...defaultData(), rates: data.rates, rev: data.rev };
        save();
        render();
      }
      return;
    }
  }

  function downloadCSV(rows, name) {
    const csv = rows
      .map((r) =>
        r.map((v) => '"' + String(v ?? "").replace(/^[=+\-@]/, "'$&").replace(/"/g, '""') + '"').join(","),
      )
      .join("\r\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    a.download = name;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  function renderAuto() {
    if (supabaseClient) return;
    data = load();
    if (route() === "queue" || route() === "admin") render();
  }
  if (supabaseClient) setInterval(async () => {
    if (!VENUE || route() === "login" || (isAdminFile && sessionStorage.getItem(SESSION) !== "yes")) return;
    const { data: nextState, error } = await supabaseClient.rpc("pq_process_queue", { p_venue: VENUE });
    if (error) { console.error("PickleQue queue processor:", error); return; }
    if (nextState) {
      if (nextState.serverNow) serverTimeOffsetMs = Date.parse(nextState.serverNow) - Date.now();
      await refreshCloudState(false);
      // The database timer processor only marks players waiting. The admin
      // client then places newly returned players into the waiting groups.
      if (isAdminFile && cloudReady && sessionStorage.getItem(SESSION) === "yes" && syncQueues()) save();
      const searching = /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName || "");
      if (route() !== "register" && route() !== "status" && !searching) render();
    }
  }, 5000);

  window.addEventListener("popstate", render);
  window.addEventListener("hashchange", render);
  window.addEventListener("storage", (e) => {
    if (e.key === KEY && !supabaseClient && route() !== "register") render();
  });
  window.addEventListener("pq-change", () => {});

  setInterval(() => {
    /* tick running court clocks without rebuilding focused inputs */
    if (route() === "queue" || route() === "live" || route() === "admin") {
      const clocks = $$("[data-timer]");
      if (clocks.length) {
        let changed = false;
        clocks.forEach((el) => {
          const m = data.matches.find((x) => x.id === el.dataset.timer);
          if (m && m.started) {
            const remaining = Math.max(0, Math.ceil((Date.parse(m.endsAt || new Date(Date.parse(m.startedAt) + 20 * 60 * 1000).toISOString()) - serverNow()) / 1000));
            const txt = remaining <= 0 ? "00:00" : fmtElapsed(m);
            if (el.textContent !== txt) el.textContent = txt;
            const timeout = document.querySelector(`[data-timeout="${m.id}"]`);
            if (timeout) timeout.classList.toggle("hidden", remaining > 0);
            if (remaining <= 0) el.dataset.expired = "yes";
          }
        });
      }
      if (
        document.activeElement &&
        /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)
      )
        return;
      if (!$$(".search-results.open").length) {
        if (!supabaseClient) {
          data = load();
          if (!data.paused && !$$(".dragging").length) { autoAssign(); save(); }
        }
      }
    } else if (route() === "status") {
      data = load();
      const inp = $("#status-code");
      const code = currentQuery().get("code") || (inp && inp.value);
      if (code && inp && document.activeElement !== inp) {
        inp.value = code;
        $("#status-form").dispatchEvent(
          new Event("submit", { cancelable: true }),
        );
      }
    }
  }, 1000);

  render();
  initSupabase();
  const q = currentQuery().get("code");
  if (q && route() === "status") {
    const inp = $("#status-code");
    if (inp) {
      inp.value = q;
      $("#status-form").dispatchEvent(
        new Event("submit", { cancelable: true }),
      );
    }
  }
})();
