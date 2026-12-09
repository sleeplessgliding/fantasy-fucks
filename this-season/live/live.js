/* Live Scores: reads the league straight from Sleeper in the browser, scores every starter, and
   refreshes while games are on. Nothing on this page is built by tools/ff.py.

   Points: teams with a Sleeper matchup use Sleeper's own player points. Teams without one
   (9th and 10th place during the playoffs) are scored here from Sleeper's stat feed with the
   league's scoring settings, which matches Sleeper to the hundredth. Game clocks come from ESPN. */
(() => {
  // ---- season setup: update each year ------------------------------------------------------
  const SEASON = 2026;
  const FIRST_WEEK = 14, LAST_WEEK = 17, ROUND_WEEKS = 2;
  // Teams that missed the playoffs, by Sleeper roster_id, in final regular-season order (5th first).
  const POOL = [10, 4, 8, 7, 2, 1];
  // Slutler pool (7th-10th): points each team starts behind.
  const SLUTLER = { 8: 0, 7: 20, 2: 40, 1: 60 };

  const SLEEPER = "https://api.sleeper.app/v1";
  const STATS = "https://api.sleeper.com";
  const ESPN = "https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard";
  const LIVE_MS = 60_000, IDLE_MS = 5 * 60_000, PROJ_MS = 15 * 60_000;
  const ESPN_TEAM = { WSH: "WAS" };
  const SLOT = { QB: "QB", RB: "RB", WR: "WR", TE: "TE", FLEX: "FLEX", K: "K", DEF: "DST" };
  const POSCLS = { QB: "qb", RB: "rb", WR: "wr", TE: "te", K: "k", DEF: "dst", FLEX: "flex" };
  const ORD = (n) => n + ({ 1: "st", 2: "nd", 3: "rd" }[n % 100 > 10 && n % 100 < 14 ? 0 : n % 10] || "th");

  const S = { matchups: {}, stats: {}, proj: {}, projAt: {}, games: {}, fetched: {}, errors: [], timer: null, last: 0 };
  const el = document.getElementById("live");
  const statusEl = document.getElementById("live-status");

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmt = (x) => (x == null ? "&mdash;" : x.toFixed(2));
  const sum = (xs) => xs.reduce((a, b) => a + b, 0);
  const r2 = (x) => Math.round(x * 100) / 100;

  async function get(url) {
    const r = await fetch(url, { cache: "no-cache" });
    if (!r.ok) throw new Error(`${r.status} from ${new URL(url).host}`);
    return r.json();
  }

  // ---- loading -----------------------------------------------------------------------------
  async function boot() {
    const L = `${SLEEPER}/league/${S.leagueId}`;
    const [league, users, rosters, state] = await Promise.all([get(L), get(`${L}/users`), get(`${L}/rosters`), get(`${SLEEPER}/state/nfl`)]);
    S.league = league;
    S.scoring = league.scoring_settings;
    S.slots = league.roster_positions.filter((p) => p !== "BN" && p !== "IR" && p !== "TAXI");
    S.users = Object.fromEntries(users.map((u) => [u.user_id, u]));
    S.rosters = Object.fromEntries(rosters.map((r) => [r.roster_id, r]));
    const ranked = rosters.slice().sort((a, b) => b.settings.wins - a.settings.wins || pf(b) - pf(a));
    S.seed = Object.fromEntries(ranked.map((r, i) => [r.roster_id, i + 1]));
    const nflWeek = Number(state.season) > SEASON || state.season_type === "post" ? LAST_WEEK : Number(state.week) || FIRST_WEEK;
    S.cur = Math.min(LAST_WEEK, Math.max(FIRST_WEEK, nflWeek));
    const asked = Number((location.hash.match(/^#week-(\d+)$/) || [])[1]);
    S.week = asked >= FIRST_WEEK && asked <= S.cur ? asked : S.cur;
    await refresh();
  }
  const pf = (r) => (r.settings.fpts || 0) + (r.settings.fpts_decimal || 0) / 100;

  function need(key, live, maxAge) {
    const t = S.fetched[key];
    return !t || (live && Date.now() - t > maxAge);
  }

  async function refresh() {
    clearTimeout(S.timer);
    if (document.hidden) return; // picked back up by visibilitychange
    const L = `${SLEEPER}/league/${S.leagueId}`;
    const jobs = [];
    const job = (key, url, store) => jobs.push(get(url).then((d) => { store(d); S.fetched[key] = Date.now(); })
      .catch((e) => S.errors.push(e.message)));
    S.errors = [];
    job("bracket", `${L}/winners_bracket`, (d) => (S.bracket = d));
    for (let w = FIRST_WEEK; w <= S.cur; w++) {
      const live = w === S.cur;
      if (need(`m${w}`, live, 0)) job(`m${w}`, `${L}/matchups/${w}`, (d) => (S.matchups[w] = Object.fromEntries(d.map((m) => [m.roster_id, m]))));
      if (need(`s${w}`, live, 0)) job(`s${w}`, `${STATS}/stats/nfl/${SEASON}/${w}?season_type=regular`, (d) => (S.stats[w] = byPlayer(d)));
    }
    for (const w of new Set([S.week, S.cur])) {
      const live = w === S.cur;
      if (need(`g${w}`, live, 0)) job(`g${w}`, `${ESPN}?week=${w}&seasontype=2&dates=${SEASON}`, (d) => (S.games[w] = byTeam(d)));
      if (need(`p${w}`, live, PROJ_MS)) job(`p${w}`, `${STATS}/projections/nfl/${SEASON}/${w}?season_type=regular`, (d) => (S.proj[w] = byPlayer(d)));
    }
    await Promise.all(jobs);
    S.last = Date.now();
    render();
    const anyLive = Object.values(S.games[S.cur] || {}).some((g) => g.state === "in");
    S.timer = setTimeout(refresh, anyLive ? LIVE_MS : IDLE_MS);
  }

  function byPlayer(list) {
    const out = {};
    for (const e of list) out[e.player_id] = e;
    return out;
  }

  function byTeam(sb) {
    const out = {};
    for (const ev of sb.events || []) {
      const c = ev.competitions[0], st = c.status;
      const teams = c.competitors.map((x) => ESPN_TEAM[x.team.abbreviation] || x.team.abbreviation);
      const g = { state: st.type.state, period: st.period, clock: st.clock, detail: st.type.shortDetail, date: new Date(ev.date) };
      teams.forEach((t, i) => (out[t] = { ...g, opp: teams[1 - i], home: c.competitors[i].homeAway === "home" }));
    }
    return out;
  }

  // ---- scoring -----------------------------------------------------------------------------
  function score(stats) {
    let t = 0;
    for (const k in stats) if (S.scoring[k]) t += S.scoring[k] * stats[k];
    return r2(t);
  }

  function info(w, pid) {
    if (/^[A-Z]+$/.test(pid)) return { name: `${pid} D/ST`, pos: "DEF", team: pid };
    const e = S.proj[w]?.[pid] || S.stats[w]?.[pid] || Object.values(S.proj).map((p) => p[pid]).find(Boolean);
    const p = e?.player || {};
    const name = `${p.first_name || ""} ${p.last_name || ""}`.trim() || `Player ${pid}`;
    return { name, pos: p.position || "", team: e?.team || p.team || "" };
  }

  // How much of a player's game is left: 1 before kickoff, 0 once it's over.
  function left(w, team, pid) {
    const games = S.games[w];
    if (!games) return S.stats[w]?.[pid] ? 0 : 1;
    const g = games[team];
    if (!g || g.state === "post") return 0;
    if (g.state === "pre") return 1;
    if (g.period > 4) return 0;
    return Math.min(1, Math.max(0, ((4 - g.period) * 900 + (g.clock || 0)) / 3600));
  }

  function playerPts(w, rid, pid) {
    const m = S.matchups[w]?.[rid];
    if (m && m.matchup_id != null && m.players_points && pid in m.players_points) return m.players_points[pid];
    const st = S.stats[w]?.[pid];
    return st ? score(st.stats || {}) : 0;
  }

  function lineup(w, rid) {
    const m = S.matchups[w]?.[rid];
    if (!m) return [];
    return (m.starters || []).map((pid, i) => {
      const slot = S.slots[i] || "";
      if (!pid || pid === "0") return { slot, pid, name: "Empty", pos: "", team: "", pts: 0, proj: 0, left: 0, empty: true };
      const p = info(w, pid);
      const pts = playerPts(w, rid, pid);
      const lf = left(w, p.team, pid);
      const pr = S.proj[w]?.[pid] ? score(S.proj[w][pid].stats || {}) : 0;
      return { slot, pid, ...p, pts, left: lf, proj: r2(pts + pr * lf) };
    });
  }

  function week(w, rid) {
    if (w > S.cur || !S.matchups[w]) return null;
    const rows = lineup(w, rid);
    return { pts: r2(sum(rows.map((r) => r.pts))), proj: r2(sum(rows.map((r) => r.proj))), toPlay: rows.filter((r) => r.left > 0).length, rows };
  }

  // ---- rendering ---------------------------------------------------------------------------
  const owner = (rid) => S.owners[rid] || `Team ${rid}`;
  function teamName(rid) {
    const u = S.users[S.rosters[rid]?.owner_id] || {};
    return (u.metadata?.team_name || u.display_name || owner(rid)).trim();
  }
  function avatar(rid) {
    const u = S.users[S.rosters[rid]?.owner_id] || {};
    const src = u.metadata?.avatar || (u.avatar ? `https://sleepercdn.com/avatars/thumbs/${u.avatar}` : "");
    return src ? `<img class="matchup-avatar" src="${esc(src)}" alt="" loading="lazy">` : `<span class="matchup-avatar"></span>`;
  }

  const kickoff = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", weekday: "short", hour: "numeric", minute: "2-digit" });
  function gameText(w, team) {
    if (!team) return { text: "Free agent", cls: "is-final" };
    const games = S.games[w];
    if (!games) return { text: team, cls: "" };
    const g = games[team];
    if (!g) return { text: `${team} &middot; Bye`, cls: "is-final" };
    const vs = `${team} ${g.home ? "vs" : "@"} ${g.opp}`;
    if (g.state === "pre") return { text: `${vs} &middot; ${kickoff.format(g.date).replace(",", "")}`, cls: "is-pre" };
    if (g.state === "in") return { text: `${vs} &middot; ${esc(g.detail)}`, cls: "is-live" };
    return { text: `${vs} &middot; Final`, cls: "is-final" };
  }

  // A starter is locked once his NFL game has kicked off (live or final). Byes and empty slots never lock.
  function locked(w, p) {
    const g = !p.empty && S.games[w]?.[p.team];
    return !!g && (g.state === "in" || g.state === "post");
  }

  function lineupHTML(w, rid, wk, locks = false) {
    const rows = (wk?.rows || []).map((p) => {
      const g = p.empty ? { text: "", cls: "is-final" } : gameText(w, p.team);
      const showProj = w === S.cur && p.left > 0 && !p.empty;
      const lock = locks && locked(w, p) ? `<span class="lineup-lock" title="Locked: his game has started" aria-label="Locked">&#x1F512;</span>` : "";
      return `<div class="lineup-row ${g.cls}">
        <span class="pos pos-${POSCLS[p.slot] || "flex"}">${SLOT[p.slot] || esc(p.slot)}</span>
        <span class="lineup-name"><span class="lineup-player">${lock}${esc(p.name)}</span><span class="lineup-game">${g.text}</span></span>
        <span class="lineup-pts">${p.pts.toFixed(2)}${showProj ? `<span class="lineup-proj">proj ${p.proj.toFixed(1)}</span>` : ""}</span>
      </div>`;
    });
    const body = rows.length ? rows.join("") : `<p class="live-empty">No lineup from Sleeper for Week ${w}.</p>`;
    return `<div class="matchup-lineup" aria-label="${esc(owner(rid))} Week ${w} lineup">
      <div class="lineup-label">${esc(owner(rid))} &middot; Week ${w} starters</div>${body}</div>`;
  }

  function weekLine(weeks, rid) {
    return weeks.map((w) => `Wk ${w} <span class="pts">${fmt(week(w, rid)?.pts)}</span>`).join(" &middot; ");
  }

  function projLine(rid) {
    const wk = week(S.cur, rid);
    if (!wk || !wk.toPlay) return "";
    return `<div class="matchup-scorers live-proj">Wk ${S.cur} proj <span class="pts">${wk.proj.toFixed(1)}</span> &middot; ${wk.toPlay} to play</div>`;
  }

  function playoffsHTML() {
    const r = Math.floor((S.week - FIRST_WEEK) / ROUND_WEEKS) + 1;
    const first = FIRST_WEEK + (r - 1) * ROUND_WEEKS;
    const weeks = Array.from({ length: ROUND_WEEKS }, (_, i) => first + i);
    const games = (S.bracket || []).filter((m) => m.r === r && m.t1 && m.t2).sort((a, b) => (a.p || 0) - (b.p || 0) || a.m - b.m);
    const label = { 1: "Championship", 3: "Third place", 5: "Fifth place" };
    const title = r === 1 ? "Semifinals" : r === 2 ? "Finals" : `Round ${r}`;
    const head = `<h2>Playoffs: ${title}</h2><p class="live-sub">Weeks ${weeks[0]}&ndash;${weeks.at(-1)}. Both weeks count toward the round.</p>`;
    if (!games.length) return head + `<p class="live-empty">Sleeper hasn't set these matchups yet.</p>`;
    const cards = games.map((m) => {
      const tot = (rid) => r2(sum(weeks.map((w) => week(w, rid)?.pts || 0)));
      const a = tot(m.t1), b = tot(m.t2);
      const done = m.w != null;
      const side = (rid, mine, theirs, where) => {
        const ahead = done ? m.w === rid : mine > theirs;
        const badge = done ? (m.w === rid ? "Won" : "Lost") : mine > theirs ? "Leads" : "";
        return `<div class="matchup-side ${where} ${ahead ? "is-ahead" : mine < theirs || done ? "is-behind" : ""}">
          ${avatar(rid)}
          <div class="matchup-id">
            <div class="matchup-name">${esc(owner(rid))} <span class="live-seed">${ORD(S.seed[rid])} seed</span></div>
            <div class="matchup-team">${esc(teamName(rid))}</div>
            <div class="matchup-scorers">${weekLine(weeks, rid)}</div>
            ${projLine(rid)}
          </div>
          <div class="matchup-score">${mine.toFixed(2)}${badge ? `<span class="matchup-result">${badge}</span>` : ""}</div>
        </div>`;
      };
      return `${m.p ? `<p class="live-game-label">${label[m.p] || `Place ${m.p}`}</p>` : ""}
      <details class="matchup-card live-card" data-key="po-${r}-${m.m}">
        <summary class="matchup-summary"><div class="matchup-scoreboard">
          ${side(m.t1, a, b, "is-left")}<div class="matchup-vs" aria-hidden="true">vs</div>${side(m.t2, b, a, "is-right")}
        </div></summary>
        <div class="matchup-lineups">${lineupHTML(S.week, m.t1, week(S.week, m.t1))}${lineupHTML(S.week, m.t2, week(S.week, m.t2))}</div>
      </details>`;
    });
    return head + `<div class="matchups">${cards.join("")}</div>`;
  }

  const ALL_WEEKS = Array.from({ length: LAST_WEEK - FIRST_WEEK + 1 }, (_, i) => FIRST_WEEK + i);
  const total = (rid) => r2(sum(ALL_WEEKS.map((w) => week(w, rid)?.pts || 0)));

  function poolRow(rid, i, cols, extra) {
    const wk = week(S.week, rid);
    const starters = (wk?.rows || []).filter((p) => !p.empty);
    const nLocked = starters.filter((p) => locked(S.week, p)).length;
    const lockNote = nLocked ? `<span class="pool-locks">&#x1F512; ${nLocked === starters.length ? "All" : `${nLocked} of ${starters.length}`} starters locked, Wk ${S.week}</span>` : "";
    return `<details class="pool-row" data-key="pool-${extra.key}-${rid}">
      <summary class="pool-line ${extra.cls || ""}">
        <span class="pool-rk">${i + 1}</span>
        <span class="pool-who"><span class="pool-name">${esc(owner(rid))} <span class="live-seed">${ORD(POOL.indexOf(rid) + 5)}</span>${extra.badge || ""}</span>
          <span class="pool-team">${esc(teamName(rid))}</span>${lockNote}
          <span class="pool-weeks-inline">${extra.inline || ""}</span></span>
        ${cols}
      </summary>
      <div class="pool-lineup">${lineupHTML(S.week, rid, wk, true)}</div>
    </details>`;
  }

  function finished() {
    const g = Object.values(S.games[LAST_WEEK] || {});
    return S.cur === LAST_WEEK && g.length > 0 && g.every((x) => x.state === "post");
  }

  function prizeHTML() {
    const rows = POOL.map((rid) => ({ rid, total: total(rid), weeks: ALL_WEEKS.map((w) => week(w, rid)?.pts ?? null) }))
      .sort((a, b) => b.total - a.total);
    const over = finished();
    const head = `<div class="pool-line pool-head"><span class="pool-rk"></span><span class="pool-who">Team</span>
      ${ALL_WEEKS.map((w) => `<span class="pool-num pool-wk">Wk ${w}</span>`).join("")}<span class="pool-num">Total</span></div>`;
    const body = rows.map((r, i) => {
      const cur = week(S.cur, r.rid);
      const proj = !over && cur?.toPlay ? `<span class="pool-proj">proj ${r2(r.total - cur.pts + cur.proj).toFixed(1)}</span>` : "";
      const cols = r.weeks.map((x) => `<span class="pool-num pool-wk">${fmt(x)}</span>`).join("")
        + `<span class="pool-num pool-total">${r.total.toFixed(2)}${proj}</span>`;
      const inline = r.weeks.map((x, j) => (x == null ? "" : `${ALL_WEEKS[j]}: ${x.toFixed(2)}`)).filter(Boolean).join(" &middot; ");
      const badge = i === 0 && r.total > 0 ? ` <span class="pool-badge is-lead">${over ? "Winner" : "Leader"}</span>` : "";
      return poolRow(r.rid, i, cols, { key: "prize", inline, badge, cls: i === 0 && r.total > 0 ? "is-lead" : "" });
    });
    return `<h2>$100 Pool</h2><p class="live-sub">Teams 5&ndash;10. Most starter points across Weeks ${FIRST_WEEK}&ndash;${LAST_WEEK} wins.</p>
      <div class="pool">${head}${body.join("")}</div>`;
  }

  function slutlerHTML() {
    const ids = Object.keys(SLUTLER).map(Number);
    const rows = ids.map((rid) => ({ rid, raw: total(rid), pen: SLUTLER[rid] })).map((r) => ({ ...r, adj: r2(r.raw - r.pen) }))
      .sort((a, b) => b.adj - a.adj);
    const over = finished();
    const head = `<div class="pool-line pool-head is-slutler"><span class="pool-rk"></span><span class="pool-who">Team</span>
      <span class="pool-num">Points</span><span class="pool-num">Penalty</span><span class="pool-num">Adjusted</span></div>`;
    const body = rows.map((r, i) => {
      const last = i === rows.length - 1;
      const cur = week(S.cur, r.rid);
      const proj = !over && cur?.toPlay ? `<span class="pool-proj">proj ${r2(r.adj - cur.pts + cur.proj).toFixed(1)}</span>` : "";
      const cols = `<span class="pool-num pool-wk">${r.raw.toFixed(2)}</span><span class="pool-num pool-wk pool-pen">${r.pen ? `&minus;${r.pen}` : "0"}</span>
        <span class="pool-num pool-total">${r.adj.toFixed(2)}${proj}</span>`;
      const badge = last ? ` <span class="pool-badge is-slut">${over ? "Slutler" : "Slutler pace"}</span>` : "";
      const inline = `${r.raw.toFixed(2)} pts${r.pen ? ` &minus; ${r.pen} penalty` : ", no penalty"}`;
      return poolRow(r.rid, i, cols, { key: "slut", inline, badge, cls: last ? "is-slutler is-slut" : "is-slutler" });
    });
    return `<h2>Slutler Pool</h2><p class="live-sub">Teams 7&ndash;10. Fewest points after the penalty is the Slutler:
      7th starts even, 8th &minus;20, 9th &minus;40, 10th &minus;60.</p>
      <div class="pool">${head}${body.join("")}</div>`;
  }

  function weeksNav() {
    return `<nav class="live-weeks" aria-label="Week">${ALL_WEEKS.map((w) =>
      `<button type="button" data-week="${w}" aria-pressed="${w === S.week}"${w > S.cur ? " disabled" : ""}>Week ${w}</button>`).join("")}
      <span class="live-weeks-note">Lineups below show the selected week. Tap a team to open it.</span></nav>`;
  }

  function render() {
    const open = new Set([...el.querySelectorAll("details[open][data-key]")].map((d) => d.dataset.key));
    el.innerHTML = weeksNav() + playoffsHTML() + prizeHTML() + slutlerHTML();
    el.querySelectorAll("details[data-key]").forEach((d) => { if (open.has(d.dataset.key)) d.open = true; });

    const games = Object.values(S.games[S.cur] || {});
    const live = games.filter((g) => g.state === "in").length / 2;
    const t = new Date(S.last).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", second: "2-digit" });
    const bits = [`Week ${S.cur}`, live ? `${live} NFL game${live === 1 ? "" : "s"} live` : finished() ? "Final" : "No games on right now",
      `Updated ${t}`, live ? "refreshes every minute" : "refreshes every 5 minutes"];
    statusEl.innerHTML = `<span class="live-dot${live ? " is-on" : ""}" aria-hidden="true"></span>${bits.join(" &middot; ")}`
      + (S.errors.length ? ` <span class="live-err">Couldn't reach ${esc([...new Set(S.errors)].join(", "))}. Retrying.</span>` : "");
  }

  // ---- events ------------------------------------------------------------------------------
  el.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-week]");
    if (!b || b.disabled) return;
    S.week = Number(b.dataset.week);
    history.replaceState(null, "", S.week === S.cur ? location.pathname : `#week-${S.week}`);
    render();
    refresh();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && S.league && Date.now() - S.last > LIVE_MS) refresh();
  });

  fetch("../../tools/league.json", { cache: "no-cache" }).then((r) => r.json())
    .then((cfg) => { S.leagueId = cfg.league_id; S.owners = cfg.owners; return boot(); })
    .catch((e) => {
      statusEl.textContent = "";
      el.innerHTML = `<p class="live-empty">Couldn't load scores from Sleeper (${esc(e.message)}). Reload to try again.</p>`;
    });
})();
