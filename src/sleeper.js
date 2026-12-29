const API_BASE = "https://api.sleeper.app/v1";
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

export class SleeperApiError extends Error {
  constructor(message, status = null) {
    super(message);
    this.name = "SleeperApiError";
    this.status = status;
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Fetch JSON, retrying one transient Sleeper failure. */
export async function fetchJson(url, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== "function") {
    throw new SleeperApiError("This browser does not support network requests.");
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timeout = controller ? setTimeout(() => controller.abort(), 12000) : null;
    try {
      const response = await fetchImpl(url, {
        headers: { Accept: "application/json" },
        signal: controller?.signal,
      });
      if (!response.ok) {
        const error = new SleeperApiError(
          response.status === 404
            ? "Sleeper could not find this league."
            : `Sleeper returned HTTP ${response.status}.`,
          response.status,
        );
        if (attempt === 0 && RETRYABLE_STATUS.has(response.status)) {
          await wait(350);
          continue;
        }
        throw error;
      }
      return await response.json();
    } catch (error) {
      const isAbort = error?.name === "AbortError";
      const isRetryableNetworkError = !(error instanceof SleeperApiError);
      if (attempt === 0 && (isAbort || isRetryableNetworkError)) {
        await wait(350);
        continue;
      }
      if (error instanceof SleeperApiError) throw error;
      throw new SleeperApiError(
        isAbort ? "Sleeper took too long to respond." : "Could not reach Sleeper.",
      );
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }
  throw new SleeperApiError("Could not reach Sleeper.");
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

function avatarUrl(user) {
  const metadataAvatar = String(user?.metadata?.avatar || "").trim();
  if (/^https:\/\//i.test(metadataAvatar)) return metadataAvatar;
  const avatarId = String(user?.avatar || "").trim();
  return avatarId ? `https://sleepercdn.com/avatars/thumbs/${encodeURIComponent(avatarId)}` : null;
}

function scoringLabel(scoringSettings) {
  const receptions = Number(scoringSettings?.rec);
  if (!Number.isFinite(receptions)) return "Custom scoring";
  if (receptions === 0) return "Standard";
  if (receptions === 0.5) return "Half PPR";
  if (receptions === 1) return "PPR";
  return `${receptions} PPR`;
}

function normalizeTeams(users, rosters, warnings) {
  const usersById = new Map(
    users
      .filter((user) => user?.user_id != null)
      .map((user) => [String(user.user_id), user]),
  );

  return [...rosters]
    .sort((a, b) => Number(a.roster_id) - Number(b.roster_id))
    .map((roster) => {
      const rosterId = Number(roster.roster_id);
      const ownerIds = [roster.owner_id, ...(roster.co_owners || [])]
        .filter((id) => id != null && String(id).trim())
        .map(String);
      const ownerUsers = ownerIds.map((id) => usersById.get(id)).filter(Boolean);
      const managerNames = [...new Set(ownerUsers
        .map((user) => String(user.display_name || "").trim())
        .filter(Boolean))];
      const primary = usersById.get(String(roster.owner_id));
      const apiTeamName = String(primary?.metadata?.team_name || "").trim();
      const managerName = managerNames.join(" / ") || `Roster ${rosterId}`;
      if (!primary) warnings.push(`Roster ${rosterId} has no matching Sleeper user.`);

      return {
        rosterId,
        ownerIds,
        managerNames,
        managerProfiles: ownerUsers.map((user) => ({ username: String(user.username || ""), displayName: String(user.display_name || "").trim() })),
        managerName,
        teamName: apiTeamName || String(primary?.display_name || "").trim() || `Roster ${rosterId}`,
        avatarUrl: avatarUrl(primary),
      };
    });
}

function scoreForEntry(entry) {
  const raw = entry.custom_points !== null && entry.custom_points !== undefined
    ? entry.custom_points
    : entry.points;
  if (raw == null || raw === "" || typeof raw === "boolean") return null;
  const score = Number(raw);
  return Number.isFinite(score) ? score : null;
}

function hasLiveScoring(rawEntries) {
  return rawEntries.some((entry) => {
    if (entry.custom_points !== null && entry.custom_points !== undefined) return true;
    if (Number(entry.points) !== 0) return true;
    return Object.values(entry.players_points || {}).some((value) => Number(value) !== 0);
  });
}

function normalizeWeek(week, rawEntries, status) {
  return {
    week,
    status,
    entries: rawEntries.map((entry) => ({
      rosterId: Number(entry.roster_id),
      matchupId: entry.matchup_id == null ? null : Number(entry.matchup_id),
      score: scoreForEntry(entry),
      starters: Array.isArray(entry.starters) ? entry.starters.map((id, index) => {
        const aligned = Array.isArray(entry.starters_points) && entry.starters_points.length === entry.starters.length;
        const indexedPoints = aligned ? entry.starters_points[index] : null;
        const points = Number.isFinite(indexedPoints) ? indexedPoints : entry.players_points?.[id];
        return { playerId: id == null || String(id) === "0" ? null : String(id), points: Number.isFinite(points) ? points : null };
      }) : null,
    })),
  };
}

function completeWeekIsValid(week, teamCount) {
  const ids = new Set(week.entries.map((entry) => entry.rosterId));
  return week.entries.length === teamCount
    && ids.size === teamCount
    && week.entries.every((entry) => Number.isFinite(entry.score));
}

/** Calendar cutoff in league time, independent of the server timezone and DST. */
export function cutoffCompletedWeek(state, season, now) {
  if (String(state.season) !== String(season)) return 0;
  const date = state.season_start_date;
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.slice(0, 4) !== String(season)) return 0;
  const start = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(now.getTime())) return 0;
  // The first Tuesday strictly after opening day closes NFL Week 1.
  const daysToTuesday = (2 - start.getUTCDay() + 7) % 7 || 7;
  const firstCutoff = start.getTime() + daysToTuesday * 86400000 + 3 * 3600000;
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(now).map(({ type, value }) => [type, value]));
  const localClock = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return Math.max(0, Math.floor((localClock - firstCutoff) / (7 * 86400000)) + 1);
}

function resolveSleeperCompletedWeek(league, state, startWeek, regularSeasonEnd) {
  const raw = league.settings?.last_scored_leg;
  const explicit = Number(raw);
  if (raw != null && Number.isInteger(explicit) && explicit >= 0) {
    return Math.max(startWeek - 1, Math.min(explicit, regularSeasonEnd));
  }
  if (league.status === "complete") return regularSeasonEnd;

  const leagueSeason = Number(league.season);
  const stateSeason = Number(state.season);
  if (Number.isFinite(stateSeason) && Number.isFinite(leagueSeason) && stateSeason > leagueSeason) {
    return regularSeasonEnd;
  }
  if (stateSeason !== leagueSeason || state.season_type === "pre") return startWeek - 1;
  if (state.season_type === "post") return regularSeasonEnd;

  const currentLeg = positiveInteger(league.settings?.leg, positiveInteger(state.leg, startWeek));
  return Math.min(regularSeasonEnd, Math.max(startWeek - 1, currentLeg - 1));
}

function resolveLastCompletedWeek(league, state, startWeek, regularSeasonEnd, now) {
  return Math.min(regularSeasonEnd, Math.max(
    resolveSleeperCompletedWeek(league, state, startWeek, regularSeasonEnd),
    cutoffCompletedWeek(state, league.season, now),
  ));
}

// The bracket's match numbers are not weekly matchup IDs. Follow the first-place
// game and its feeder games, joining weekly scores by roster ID instead.
async function fetchChampionship({ leagueUrl, fetchImpl, league, state, now, playoffWeekStart, rosterIds }) {
  const bracket = await fetchJson(`${leagueUrl}/winners_bracket`, fetchImpl);
  const final = bracket?.find((game) => game.p === 1);
  if (!final || !Number.isInteger(final.r) || final.r < 1) return null;
  const week = playoffWeekStart + final.r - 1;
  if (week > 18) return null;

  // NFL state can roll over before Sleeper fills in the league bracket.
  const rolledOver = String(state.season) === String(league.season) && state.season_type === "regular" && state.leg >= week;
  const completed = resolveLastCompletedWeek(league, state, playoffWeekStart, week, now);
  if ((!final.t1 || !final.t2) && !rolledOver && completed < week - 1) return null;

  const rounds = await Promise.all(Array.from({ length: final.r }, async (_, index) => {
    const number = playoffWeekStart + index;
    const data = await fetchJson(`${leagueUrl}/matchups/${number}`, fetchImpl);
    if (!Array.isArray(data)) throw new SleeperApiError("Invalid playoff scores.");
    return data;
  }));
  const games = bracket.filter((game) => game.r < final.r && !game.p).map((game) => {
    const data = rounds[game.r - 1];
    const entries = [game.t1, game.t2].map((id) => ({
      rosterId: id, score: scoreForEntry(data.find((row) => row.roster_id === id) || {}),
    }));
    return { match: game.m, week: playoffWeekStart + game.r - 1, entries, winner: game.w };
  });
  let pendingConfirmation = false;
  const ids = ["t1", "t2"].map((slot) => {
    if (final[slot]) return final[slot];
    const semi = games.find((game) => game.match === final[`${slot}_from`]?.w && game.week === week - 1);
    if (!semi) return null;
    if (semi.winner) return semi.winner;
    const [a, b] = semi.entries;
    if (!Number.isFinite(a.score) || !Number.isFinite(b.score) || a.score === b.score) return null;
    const rows = rounds.at(-2).filter((row) => row.roster_id === a.rosterId || row.roster_id === b.rosterId);
    if (rows.length !== 2 || rows[0].matchup_id == null || rows[0].matchup_id !== rows[1].matchup_id) return null;
    pendingConfirmation = true;
    return a.score > b.score ? a.rosterId : b.rosterId;
  });
  if (ids[0] === ids[1] || !ids.every((id) => rosterIds.has(id))) return null;
  const rows = ids.map((id) => rounds.at(-1).find((row) => row.roster_id === id));
  if (rows.some((row) => !row || scoreForEntry(row) == null)) throw new SleeperApiError("Incomplete championship scores.");
  if (pendingConfirmation && rows[0].matchup_id !== rows[1].matchup_id) return null;
  const winnerRosterId = ids.includes(final.w) ? final.w : null;
  const finished = winnerRosterId || league.status === "complete" || completed >= week;
  const status = finished ? "final" : hasLiveScoring(rows) ? "provisional" : "awaiting_scoring";
  return { ...normalizeWeek(week, rows, status), pendingConfirmation, winnerRosterId, games };
}

/**
 * Fetch and normalize a single Sleeper regular season and optional title game.
 * Sleeper IDs remain strings because they exceed JavaScript's safe integer range.
 *
 * @param {{leagueId:string, fetchImpl?:Function, now?:Date, strict?:boolean}} input
 * @returns {Promise<import('./stats.js').SeasonSnapshot>}
 */
export async function fetchSleeperSeason({
  leagueId,
  fetchImpl = globalThis.fetch,
  now = new Date(),
  strict = false,
}) {
  const normalizedLeagueId = String(leagueId);
  const leagueUrl = `${API_BASE}/league/${encodeURIComponent(normalizedLeagueId)}`;
  const [league, users, rosters, state] = await Promise.all([
    fetchJson(leagueUrl, fetchImpl),
    fetchJson(`${leagueUrl}/users`, fetchImpl),
    fetchJson(`${leagueUrl}/rosters`, fetchImpl),
    fetchJson(`${API_BASE}/state/nfl`, fetchImpl),
  ]);

  if (!league || String(league.league_id || "") !== normalizedLeagueId) {
    throw new SleeperApiError("Sleeper returned an invalid league response.");
  }
  if (!Array.isArray(users) || !Array.isArray(rosters) || !state || !Number.isInteger(Number(state.season))) {
    throw new SleeperApiError("Sleeper returned an invalid roster response.");
  }

  const warnings = [];
  const startWeek = positiveInteger(league.settings?.start_week, 1);
  const playoffWeekStart = positiveInteger(league.settings?.playoff_week_start, null);
  const regularSeasonEnd = playoffWeekStart ? playoffWeekStart - 1 : 18;
  if (!playoffWeekStart) {
    warnings.push("Playoff start was unavailable; regular-season Week 18 was used as a fallback.");
  }
  const teamCount = positiveInteger(league.total_rosters, rosters.length);
  const sameSeason = String(state.season) === String(league.season);
  const currentWeek = Number(state.season) > Number(league.season) || league.status === "complete"
    ? regularSeasonEnd + 1
    : !sameSeason || state.season_type === "pre" ? startWeek
      : state.season_type === "post" ? Math.max(regularSeasonEnd + 1, positiveInteger(state.leg, 1))
        : positiveInteger(league.settings?.leg, positiveInteger(state.leg, startWeek));
  const lastCompletedWeek = resolveLastCompletedWeek(
    league,
    state,
    startWeek,
    regularSeasonEnd,
    now,
  );
  const weekNumbers = [];
  const rosterIds = new Set(rosters.map((roster) => Number(roster.roster_id)));
  if (rosters.length !== teamCount || rosterIds.size !== teamCount
    || [...rosterIds].some((id) => !Number.isInteger(id) || id < 1)) {
    throw new SleeperApiError("Sleeper returned incomplete or duplicate rosters.");
  }
  for (let week = startWeek; week <= lastCompletedWeek; week += 1) weekNumbers.push(week);
  if (currentWeek >= startWeek && currentWeek <= regularSeasonEnd && currentWeek > lastCompletedWeek) {
    weekNumbers.push(currentWeek);
  }

  const matchupPayloads = await Promise.all(weekNumbers.map(async (week) => ({
    week,
    data: await fetchJson(`${leagueUrl}/matchups/${week}`, fetchImpl),
  })));

  const completedWeeks = [];
  let liveWeek = null;
  let currentWeekData = null;
  matchupPayloads.forEach(({ week, data }) => {
    if (!Array.isArray(data)) {
      if (strict) throw new SleeperApiError(`Week ${week} returned an invalid matchup response.`);
      warnings.push(`Week ${week} returned an invalid matchup response and was excluded.`);
      return;
    }
    if (week <= lastCompletedWeek) {
      const normalized = normalizeWeek(week, data, "final");
      const valid = completeWeekIsValid(normalized, teamCount) && normalized.entries.every((entry) => rosterIds.has(entry.rosterId));
      if (valid) {
        completedWeeks.push(normalized);
        if (week === currentWeek) currentWeekData = normalized;
      } else if (strict) throw new SleeperApiError(`Week ${week} is incomplete; saved data was retained.`);
      else warnings.push(`Week ${week} is incomplete and was excluded from season statistics.`);
      return;
    }
    if (week === currentWeek && data.length) {
      const status = hasLiveScoring(data) ? "live" : "awaiting_scoring";
      const normalized = normalizeWeek(week, data, status);
      if (!completeWeekIsValid(normalized, teamCount) || !normalized.entries.every((entry) => rosterIds.has(entry.rosterId))) {
        if (strict) throw new SleeperApiError(`Week ${week} is incomplete; saved data was retained.`);
        warnings.push(`Week ${week} is incomplete and was excluded.`);
        return;
      }
      currentWeekData = normalized;
      if (status === "live") liveWeek = normalized;
    }
  });

  const teams = normalizeTeams(users, rosters, warnings);
  let championship = null;
  if (playoffWeekStart && currentWeek >= playoffWeekStart && !league.settings.playoff_round_type) {
    try {
      championship = await fetchChampionship({ leagueUrl, fetchImpl, league, state, now, playoffWeekStart, rosterIds });
    } catch {
      warnings.push("Sleeper championship data is temporarily unavailable.");
    }
  }
  const seasonStart = state.season_start_date ? new Date(`${state.season_start_date}T00:00:00`) : null;
  const beforeSeasonStart = seasonStart && !Number.isNaN(seasonStart.valueOf())
    ? now.valueOf() < seasonStart.valueOf()
    : completedWeeks.length === 0 && !liveWeek;

  return {
    metadata: {
      draftId: league.draft_id == null ? null : String(league.draft_id),
      leagueId: normalizedLeagueId,
      name: String(league.name || "Fantasy League"),
      season: String(league.season || state.season || ""),
      status: String(league.status || "unknown"),
      teamCount,
      startWeek,
      regularSeasonEnd,
      playoffWeekStart: regularSeasonEnd + 1,
      currentWeek,
      lastCompletedWeek,
      scoringLabel: scoringLabel(league.scoring_settings),
      startingSlots: Array.isArray(league.roster_positions) ? league.roster_positions.filter((slot) => !["BN", "IR", "TAXI"].includes(slot)) : [],
      seasonStartDate: state.season_start_date || null,
      beforeSeasonStart: Boolean(beforeSeasonStart),
      fetchedAt: now.toISOString(),
      source: "Sleeper API",
    },
    teams,
    completedWeeks,
    liveWeek,
    currentWeekData,
    championship,
    warnings,
  };
}
