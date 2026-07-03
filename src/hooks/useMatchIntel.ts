import { useState, useEffect } from "react";

// ── Types ──────────────────────────────────────────────────────────────────────

export type TeamIntel = {
  wins: number;
  draws: number;
  losses: number;
  goalsFor: number;
  goalsAgainst: number;
  games: number;
  /** Weighted 0–1 form score, most-recent match weighted highest */
  formScore: number;
  source: "thesportsdb" | "football-data" | "api-football";
};

export type MatchIntel = {
  home: TeamIntel | null;
  away: TeamIntel | null;
  isLoading: boolean;
};

// ── Form scoring (most recent first, weights sum to 1.0) ──────────────────────

const FORM_WEIGHTS = [0.30, 0.25, 0.20, 0.15, 0.10];

function scoreOutcomes(outcomes: Array<"W" | "D" | "L">): number {
  let s = 0;
  for (let i = 0; i < Math.min(outcomes.length, 5); i++) {
    s += (outcomes[i] === "W" ? 1.0 : outcomes[i] === "D" ? 0.5 : 0.0) * (FORM_WEIGHTS[i] ?? 0.10);
  }
  return s; // 0–1
}

// ── Name normalisation ────────────────────────────────────────────────────────

const TSDB_NAMES: Record<string, string> = {
  "usa": "United States",
  "congo dr": "DR Congo",
  "bosnia-herz": "Bosnia and Herzegovina",
  "ivory coast": "Ivory Coast",
  "côte d'ivoire": "Ivory Coast",
};

const FD_NAMES: Record<string, string> = {
  "usa": "United States",
  "congo dr": "Congo DR",
  "bosnia-herz": "Bosnia and Herzegovina",
  "ivory coast": "Ivory Coast",
  "cape verde": "Cabo Verde",
};

// API-Football uses full FIFA country names
const APIF_NAMES: Record<string, string> = {
  "usa": "United States",
  "congo dr": "DR Congo",
  "bosnia-herz": "Bosnia and Herzegovina",
  "ivory coast": "Ivory Coast",
  "côte d'ivoire": "Ivory Coast",
  "cape verde": "Cape Verde",
};

const norm = (map: Record<string, string>, raw: string) =>
  map[raw.toLowerCase().trim()] ?? raw;

// ── Session-level cache (reset on page reload) ────────────────────────────────

const _cache = new Map<string, TeamIntel | null>();

// ── Primary: TheSportsDB (no API key, CORS-open) ──────────────────────────────

async function fetchTSDB(rawName: string, signal: AbortSignal): Promise<TeamIntel | null> {
  const name = norm(TSDB_NAMES, rawName);
  const key = `tsdb:${name}`;
  if (_cache.has(key)) return _cache.get(key) ?? null;

  const base = "https://www.thesportsdb.com/api/v1/json/3";

  // 1 — find team ID; prefer exact name match so national teams win over clubs
  const sr = await fetch(`${base}/searchteams.php?t=${encodeURIComponent(name)}`, { signal });
  if (!sr.ok) { _cache.set(key, null); return null; }
  const { teams } = await sr.json() as {
    teams: Array<{ idTeam: string; strTeam: string; strSport: string }> | null;
  };

  const soccerTeams = teams?.filter(t => t.strSport === "Soccer") ?? [];
  // Prefer exact match (e.g. "Portugal" national team over "Portugal FC" club)
  const exactMatch = soccerTeams.find(
    t => t.strTeam.toLowerCase() === name.toLowerCase()
  );
  const team = exactMatch ?? soccerTeams[0];
  if (!team) { _cache.set(key, null); return null; }

  // 2 — last 5 events
  const er = await fetch(`${base}/eventslast.php?id=${team.idTeam}`, { signal });
  if (!er.ok) { _cache.set(key, null); return null; }
  const { results } = await er.json() as {
    results: Array<{
      idHomeTeam: string; idAwayTeam: string;
      intHomeScore: string | null; intAwayScore: string | null; strSport: string;
    }> | null;
  };

  const events = (results ?? []).filter(
    r => r.strSport === "Soccer" && r.intHomeScore != null && r.intAwayScore != null
  );
  if (!events.length) { _cache.set(key, null); return null; }

  let wins = 0, draws = 0, losses = 0, gf = 0, ga = 0;
  const outcomes: Array<"W" | "D" | "L"> = [];
  for (const ev of events) {
    const isHome = ev.idHomeTeam === team.idTeam;
    const scored   = isHome ? Number(ev.intHomeScore) : Number(ev.intAwayScore);
    const conceded = isHome ? Number(ev.intAwayScore) : Number(ev.intHomeScore);
    gf += scored; ga += conceded;
    if (scored > conceded)       { wins++;   outcomes.push("W"); }
    else if (scored === conceded) { draws++;  outcomes.push("D"); }
    else                          { losses++; outcomes.push("L"); }
  }

  const intel: TeamIntel = {
    wins, draws, losses,
    goalsFor: gf, goalsAgainst: ga,
    games: wins + draws + losses,
    formScore: scoreOutcomes(outcomes),
    source: "thesportsdb",
  };
  _cache.set(key, intel);
  return intel;
}

// ── Backup 1: football-data.org (requires VITE_FOOTBALL_DATA_KEY) ─────────────

async function fetchFD(rawName: string, apiKey: string, signal: AbortSignal): Promise<TeamIntel | null> {
  const name = norm(FD_NAMES, rawName);
  const key = `fd:${name}`;
  if (_cache.has(key)) return _cache.get(key) ?? null;

  const base = "https://api.football-data.org/v4";
  const headers = { "X-Auth-Token": apiKey };

  // 1 — search team
  const sr = await fetch(`${base}/teams?search=${encodeURIComponent(name)}&limit=5`, { headers, signal });
  if (!sr.ok) { _cache.set(key, null); return null; }
  const { teams } = await sr.json() as { teams: Array<{ id: number }> | null };
  if (!teams?.length) { _cache.set(key, null); return null; }
  const teamId = teams[0].id;

  // 2 — last 5 finished matches
  const mr = await fetch(
    `${base}/teams/${teamId}/matches?status=FINISHED&limit=5`,
    { headers, signal }
  );
  if (!mr.ok) { _cache.set(key, null); return null; }
  const { matches } = await mr.json() as {
    matches: Array<{
      homeTeam: { id: number }; awayTeam: { id: number };
      score: { fullTime: { home: number | null; away: number | null } };
    }> | null;
  };
  if (!matches?.length) { _cache.set(key, null); return null; }

  let wins = 0, draws = 0, losses = 0, gf = 0, ga = 0;
  const outcomes: Array<"W" | "D" | "L"> = [];
  for (const m of matches) {
    const isHome = m.homeTeam.id === teamId;
    const scored   = (isHome ? m.score.fullTime.home  : m.score.fullTime.away)  ?? 0;
    const conceded = (isHome ? m.score.fullTime.away  : m.score.fullTime.home) ?? 0;
    gf += scored; ga += conceded;
    if (scored > conceded)       { wins++;   outcomes.push("W"); }
    else if (scored === conceded) { draws++;  outcomes.push("D"); }
    else                          { losses++; outcomes.push("L"); }
  }

  const intel: TeamIntel = {
    wins, draws, losses,
    goalsFor: gf, goalsAgainst: ga,
    games: wins + draws + losses,
    formScore: scoreOutcomes(outcomes),
    source: "football-data",
  };
  _cache.set(key, intel);
  return intel;
}

// ── Backup 2: API-Football direct (requires VITE_API_FOOTBALL_KEY) ────────────
// Free tier: 100 calls/day — sign up at dashboard.api-sports.io
// Use type=national to always resolve the national team, never a club.

async function fetchAPIFootball(rawName: string, apiKey: string, signal: AbortSignal): Promise<TeamIntel | null> {
  const name = norm(APIF_NAMES, rawName);
  const key = `apif:${name}`;
  if (_cache.has(key)) return _cache.get(key) ?? null;

  const base = "https://v3.football.api-sports.io";
  const headers = {
    "x-apisports-key": apiKey,
  };

  // 1 — find national team ID
  const sr = await fetch(
    `${base}/teams?name=${encodeURIComponent(name)}&type=national`,
    { headers, signal }
  );
  if (!sr.ok) { _cache.set(key, null); return null; }
  const { response: teamRes } = await sr.json() as {
    response: Array<{ team: { id: number; name: string } }> | null;
  };
  if (!teamRes?.length) { _cache.set(key, null); return null; }
  const teamId = teamRes[0].team.id;

  // 2 — last 5 finished international fixtures
  const fr = await fetch(
    `${base}/fixtures?team=${teamId}&last=10&status=FT`,
    { headers, signal }
  );
  if (!fr.ok) { _cache.set(key, null); return null; }
  const { response: fixtures } = await fr.json() as {
    response: Array<{
      teams: { home: { id: number }; away: { id: number } };
      goals: { home: number | null; away: number | null };
    }> | null;
  };
  // Take only the 5 most-recent (API returns newest-first)
  const recent = (fixtures ?? []).slice(0, 5);
  if (!recent.length) { _cache.set(key, null); return null; }

  let wins = 0, draws = 0, losses = 0, gf = 0, ga = 0;
  const outcomes: Array<"W" | "D" | "L"> = [];
  for (const f of recent) {
    const isHome = f.teams.home.id === teamId;
    const scored   = (isHome ? f.goals.home : f.goals.away)  ?? 0;
    const conceded = (isHome ? f.goals.away : f.goals.home) ?? 0;
    gf += scored; ga += conceded;
    if (scored > conceded)       { wins++;   outcomes.push("W"); }
    else if (scored === conceded) { draws++;  outcomes.push("D"); }
    else                          { losses++; outcomes.push("L"); }
  }

  const intel: TeamIntel = {
    wins, draws, losses,
    goalsFor: gf, goalsAgainst: ga,
    games: wins + draws + losses,
    formScore: scoreOutcomes(outcomes),
    source: "api-football",
  };
  _cache.set(key, intel);
  return intel;
}

// ── Hook ──────────────────────────────────────────────────────────────────────

// Intel is "good" only with 3+ games; a single-game result is too noisy to trust alone
function isGoodIntel(intel: TeamIntel | null): intel is TeamIntel {
  return intel !== null && intel.games >= 3;
}

export function useMatchIntel(homeName: string, awayName: string): MatchIntel {
  const [state, setState] = useState<MatchIntel>({ home: null, away: null, isLoading: false });
  const fdKey   = (import.meta.env.VITE_FOOTBALL_DATA_KEY  as string | undefined) ?? "";
  const apifKey = (import.meta.env.VITE_API_FOOTBALL_KEY   as string | undefined) ?? "";

  useEffect(() => {
    if (!homeName || !awayName) return;
    const ac = new AbortController();
    setState(s => ({ ...s, isLoading: true }));

    (async () => {
      // Tier 1: TheSportsDB (free, no key)
      const [rawHome, rawAway] = await Promise.all([
        fetchTSDB(homeName, ac.signal).catch(() => null),
        fetchTSDB(awayName, ac.signal).catch(() => null),
      ]);
      let home = rawHome;
      let away = rawAway;

      // Tier 2: football-data.org — fires if any team is missing or has < 3 games
      if (fdKey && (!isGoodIntel(home) || !isGoodIntel(away))) {
        const [fdHome, fdAway] = await Promise.all([
          !isGoodIntel(home) ? fetchFD(homeName, fdKey, ac.signal).catch(() => null) : Promise.resolve(null),
          !isGoodIntel(away) ? fetchFD(awayName, fdKey, ac.signal).catch(() => null) : Promise.resolve(null),
        ]);
        // Prefer whichever source has more games
        if (fdHome && (fdHome.games > (home?.games ?? 0))) home = fdHome;
        if (fdAway && (fdAway.games > (away?.games ?? 0))) away = fdAway;
      }

      // Tier 3: API-Football (api-sports.io) — fires if any team still missing or has < 3 games
      if (apifKey && (!isGoodIntel(home) || !isGoodIntel(away))) {
        const [afHome, afAway] = await Promise.all([
          !isGoodIntel(home) ? fetchAPIFootball(homeName, apifKey, ac.signal).catch(() => null) : Promise.resolve(null),
          !isGoodIntel(away) ? fetchAPIFootball(awayName, apifKey, ac.signal).catch(() => null) : Promise.resolve(null),
        ]);
        if (afHome && (afHome.games > (home?.games ?? 0))) home = afHome;
        if (afAway && (afAway.games > (away?.games ?? 0))) away = afAway;
      }

      if (!ac.signal.aborted) setState({ home, away, isLoading: false });
    })();

    return () => ac.abort();
  }, [homeName, awayName, fdKey, apifKey]);

  return state;
}
