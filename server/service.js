import { calculateStats } from "../src/stats.js";
import { fetchSleeperSeason } from "../src/sleeper.js";
import { applyDisplayNames } from "./names.js";
import { linkCurrentOwners } from "./identities.js";
import { nflTeam } from "./nfl.js";
import { projectionKey } from "./espn-fantasy.js";

function projectionForStarter(starter, projections, fallbackProjections) {
  if (starter.playerId == null) return null;
  if (projections && !projections.stale && !projections.unavailable) {
    const name = playersName(starter);
    const byDefense = starter.slot === "DEF" && starter.nflTeam ? projections.defensesByTeam?.get(starter.nflTeam) : null;
    const byName = byDefense || projections.playersByName?.get(projectionKey(name));
    const value = (byDefense || byName)?.projectedPoints;
    return Number.isFinite(value) ? value : null;
  }
  if (fallbackProjections && !fallbackProjections.stale && !fallbackProjections.unavailable) {
    const ids = starter.slot === "DEF" && starter.nflTeam ? [`TEAM_${starter.nflTeam}`, starter.playerId] : [starter.playerId];
    for (const id of ids) {
      const value = fallbackProjections.playersById?.get?.(String(id))?.projectedPoints;
      if (Number.isFinite(value)) return value;
    }
  }
  return null;
}

function statLineForStarter(starter, projections) {
  if (!projections || projections.stale || projections.unavailable) return null;
  if (starter.playerId == null) return null;
  const name = playersName(starter);
  const byDefense = starter.slot === "DEF" && starter.nflTeam ? projections.defensesByTeam?.get(starter.nflTeam) : null;
  const byName = byDefense || projections.playersByName?.get(projectionKey(name));
  return byName?.statLine || null;
}

function sleeperStatLineForStarter(starter, weeklyStats) {
  if (!weeklyStats || weeklyStats.stale || weeklyStats.unavailable || starter.playerId == null) return null;
  const ids = starter.slot === "DEF" && starter.nflTeam ? [`TEAM_${starter.nflTeam}`, starter.playerId] : [starter.playerId];
  for (const id of ids) {
    const line = weeklyStats.lines?.get?.(String(id));
    if (line) return line;
  }
  return null;
}

function playersName(starter) {
  return String(starter?.name || "");
}

function gameStateForStarter(starter, nflStatus) {
  if (!starter?.nflTeam || nflStatus?.stale || nflStatus?.unavailable) return null;
  const aliases = { JAC: "JAX", LA: "LAR", WSH: "WAS" };
  return nflStatus?.games?.[aliases[starter.nflTeam] || starter.nflTeam]?.state || null;
}

function projectedScoreForTeam(side, projections, nflStatus, fallbackProjections = null) {
  if ((!projections || projections.stale || projections.unavailable) && (!fallbackProjections || fallbackProjections.stale || fallbackProjections.unavailable)) return null;
  let hasProjection = false;
  const starterSum = (side.starters || []).reduce((sum, starter) => {
    if (starter.playerId == null) return sum;
    if (gameStateForStarter(starter, nflStatus) === "final") return sum + (Number.isFinite(starter.points) ? starter.points : 0);
    if (Number.isFinite(starter.projectedPoints)) {
      hasProjection = true;
      return sum + Math.max(Number.isFinite(starter.points) ? starter.points : 0, starter.projectedPoints);
    }
    return sum + (Number.isFinite(starter.points) ? starter.points : 0);
  }, 0);
  return hasProjection ? Math.round(starterSum * 100) / 100 : null;
}

function projectionStatus(status) {
  if (!status) return null;
  const { season, week, fetchedAt, stale, unavailable, failed, reason, source } = status;
  return { season, week, fetchedAt, stale, unavailable, failed, reason, source };
}

function activeProjectionStatus(espnStatus, sleeperStatus) {
  if (espnStatus && !espnStatus.stale && !espnStatus.unavailable) return { ...projectionStatus(espnStatus), active: true };
  if (sleeperStatus && !sleeperStatus.stale && !sleeperStatus.unavailable) {
    const { season, week, fetchedAt, stale, unavailable, failed, reason, source } = sleeperStatus;
    return { season, week, fetchedAt, stale, unavailable, failed, reason, source, active: true };
  }
  return projectionStatus(espnStatus) || projectionStatus(sleeperStatus);
}

function matchupSide(entry, team, startingSlots, players, projections, nflStatus, weeklyStats, fallbackProjections) {
  const starters = Array.isArray(entry.starters) ? entry.starters.map((starter, index) => ({
    ...starter,
    slot: startingSlots?.[index] || "—",
    name: starter.playerId === null ? "Empty slot" : players[starter.playerId]?.name || `Player ${starter.playerId}`,
    position: players[starter.playerId]?.position || null,
    nflTeam: nflTeam(players[starter.playerId]?.nflTeam || (startingSlots?.[index] === "DEF" ? starter.playerId : null)) || null,
  })).map((starter) => ({ ...starter, projectedPoints: projectionForStarter(starter, projections, fallbackProjections), statLine: sleeperStatLineForStarter(starter, weeklyStats) || statLineForStarter(starter, projections) })) : null;
  const side = { ...team, score: entry.score, starters };
  side.projectedScore = projectedScoreForTeam(side, projections, nflStatus, fallbackProjections);
  return side;
}

export function scoringWeek(snapshot) {
  const { currentWeek, regularSeasonEnd } = snapshot.metadata;
  return currentWeek <= regularSeasonEnd ? currentWeek : snapshot.championship?.week;
}

export function currentMatchups(snapshot, players = {}, projections = null, nflStatus = null, weeklyStats = null, fallbackProjections = null) {
  const { currentWeek, regularSeasonEnd } = snapshot.metadata;
  if (currentWeek > regularSeasonEnd) return { week: null, status: "season_complete", matchups: [], unpairedTeams: [] };
  const week = snapshot.currentWeekData;
  if (!week) return { week: currentWeek, status: "unavailable", matchups: [], unpairedTeams: [] };
  const teams = new Map(snapshot.teams.map((t) => [t.rosterId, t]));
  const records = new Map(snapshot.teams.map((t) => [t.rosterId, { wins: 0, losses: 0, ties: 0 }]));
  for (const completed of snapshot.completedWeeks || []) {
    const groups = new Map();
    for (const entry of completed.entries || []) {
      if (entry.matchupId == null || !Number.isFinite(entry.score)) continue;
      groups.set(entry.matchupId, [...(groups.get(entry.matchupId) || []), entry]);
    }
    for (const sides of groups.values()) {
      if (sides.length !== 2) continue;
      const [a, b] = sides;
      const aRecord = records.get(a.rosterId);
      const bRecord = records.get(b.rosterId);
      if (!aRecord || !bRecord) continue;
      if (a.score === b.score) { aRecord.ties++; bRecord.ties++; }
      else {
        const winner = a.score > b.score ? aRecord : bRecord;
        const loser = a.score > b.score ? bRecord : aRecord;
        winner.wins++; loser.losses++;
      }
    }
  }
  const groups = new Map();
  const unpairedTeams = [];
  for (const entry of week.entries) {
    const side = matchupSide(entry, teams.get(entry.rosterId), snapshot.metadata.startingSlots, players, projections, nflStatus, weeklyStats, fallbackProjections);
    side.record = records.get(entry.rosterId) || { wins: 0, losses: 0, ties: 0 };
    if (entry.matchupId == null) unpairedTeams.push(side);
    else groups.set(entry.matchupId, [...(groups.get(entry.matchupId) || []), side]);
  }
  const matchups = [];
  for (const [matchupId, sides] of [...groups].sort(([a], [b]) => a - b)) {
    if (sides.length !== 2) { unpairedTeams.push(...sides); continue; }
    const difference = sides[0].score - sides[1].score;
    matchups.push({ matchupId, teams: sides, margin: Math.abs(difference), leaderRosterId: difference === 0 ? null : sides[difference > 0 ? 0 : 1].rosterId });
  }
  return { week: currentWeek, status: week.status === "live" ? "provisional" : week.status, matchups, unpairedTeams };
}

export class DashboardService {
  constructor({ store, leagueId, playerDirectory = null, draftBoard = null, nflScoreboard = null, espnFantasy = null, sleeperStats = null, sleeperProjections = null, fetchSeason = fetchSleeperSeason, now = Date.now, log = console }) {
    Object.assign(this, { store, leagueId, playerDirectory, draftBoard, nflScoreboard, espnFantasy, sleeperStats, sleeperProjections, fetchSeason, now, log });
    this.saved = null;
    this.lastAttempt = -Infinity;
    this.failure = null;
    this.pending = null;
  }
  async initialize() { this.saved = await this.store.load(); }
  refresh() {
    if (this.pending) return this.pending;
    if (this.now() - this.lastAttempt < 60000) return Promise.resolve();
    this.lastAttempt = this.now();
    this.pending = this.performRefresh().finally(() => { this.pending = null; });
    return this.pending;
  }
  async performRefresh() {
    const start = this.now();
    try {
      const snapshot = await this.fetchSeason({ leagueId: this.leagueId, now: new Date(start), strict: true });
      const previous = this.saved?.snapshot;
      if (previous?.championship && previous.metadata.season === snapshot.metadata.season && !snapshot.championship) {
        throw new Error("Championship unavailable, retaining saved matchup.");
      }
      this.saved = await this.store.save(snapshot, new Date(this.now()).toISOString());
      await Promise.all([this.playerDirectory?.refresh(), this.draftBoard?.refresh(snapshot.metadata.draftId)]);
      this.failure = null;
      this.log.info("refresh_success", { durationMs: this.now() - start, lastSuccessfulFetchAt: this.saved.lastSuccessfulFetchAt });
    } catch (error) {
      this.failure = "The latest refresh failed; saved league data is being shown.";
      this.log.error("refresh_failure", { durationMs: this.now() - start, error: error.message, lastSuccessfulFetchAt: this.saved?.lastSuccessfulFetchAt || null });
    }
  }
  dashboard() {
    if (!this.saved) return null;
    const { lastSuccessfulFetchAt } = this.saved;
    const snapshot = linkCurrentOwners(applyDisplayNames(this.saved.snapshot));
    const stale = Boolean(this.failure) || this.now() - Date.parse(lastSuccessfulFetchAt) > 20 * 60000;
    const warnings = [...snapshot.warnings];
    if (this.failure) warnings.push(this.failure);
    else if (stale) warnings.push("League data has not been updated in over 20 minutes.");
    const { season, startingSlots } = snapshot.metadata;
    const week = scoringWeek(snapshot);
    const nflStatus = week ? this.nflScoreboard?.dashboard(season, week) || null : null;
    const espnFantasyStatus = week ? this.espnFantasy?.dashboard(season, week) || null : null;
    const sleeperStatsStatus = week ? this.sleeperStats?.dashboard(season, week) || null : null;
    const sleeperProjectionStatus = week ? this.sleeperProjections?.dashboard(season, week) || null : null;
    const useSleeperProjectionFallback = !espnFantasyStatus || espnFantasyStatus.stale || espnFantasyStatus.unavailable;
    const feeds = [this.playerDirectory?.players || {}, espnFantasyStatus, nflStatus, sleeperStatsStatus, useSleeperProjectionFallback ? sleeperProjectionStatus : null];
    let championship = null;
    if (snapshot.championship) {
      const { entries, ...game } = snapshot.championship;
      const teams = entries.map((entry) => matchupSide(entry, snapshot.teams.find((team) => team.rosterId === entry.rosterId), startingSlots, ...feeds));
      championship = { ...game, teams };
    }
    return {
      schemaVersion: 1, stats: calculateStats(snapshot), nflStatus, championship,
      espnFantasyStatus: projectionStatus(espnFantasyStatus),
      projectionStatus: activeProjectionStatus(espnFantasyStatus, sleeperProjectionStatus),
      draftBoard: this.draftBoard?.dashboard(snapshot.metadata.draftId, snapshot.teams) || null,
      currentWeekMatchups: currentMatchups(snapshot, ...feeds), lastSuccessfulFetchAt, stale, warnings,
    };
  }
}
