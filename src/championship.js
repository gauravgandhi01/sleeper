import { autoSwitch, renderStarters } from "./live.js";
import { starterCounts } from "./live-state.js";

function node(tag, cls = "", text) {
  const element = document.createElement(tag);
  element.className = cls;
  if (text !== undefined) element.textContent = text;
  return element;
}

const points = (value) => Number.isFinite(value) ? value.toFixed(2) : "—";

function gameSummary(game) {
  const [a, b] = game.teams;
  const winner = game.teams.find((team) => team.rosterId === game.winnerRosterId);
  const leader = a.score === b.score ? null : a.score > b.score ? a : b;
  const margin = points(Math.abs(a.score - b.score));
  if (winner) return `Final · ${winner.teamName} wins the championship`;
  if (game.status === "final") {
    return leader ? `Final · ${leader.teamName} wins by ${margin}` : "Tied · Awaiting Sleeper tiebreaker";
  }
  if (game.pendingConfirmation && game.status === "awaiting_scoring") return "Based on semifinal scores · Awaiting Sleeper bracket confirmation";
  if (game.status === "awaiting_scoring") return "Pregame · Awaiting kickoff";
  const live = leader ? `Live · ${leader.teamName} leads by ${margin}` : "Live · Tied";
  return game.pendingConfirmation ? `${live} · Unconfirmed pairing` : live;
}

function scoreBoard(game, stats, context, makeAvatar) {
  const board = node("header", "final-board");
  const pregame = game.status === "awaiting_scoring";
  const useProjections = pregame && game.teams.every((team) => Number.isFinite(team.projectedScore)
    && team.starters?.every((player) => player.playerId == null || Number.isFinite(player.projectedPoints)));
  board.append(node("div", "final-week", `${stats.metadata.season}  ·  Week ${game.week}`),
    node("h1", "", `${stats.metadata.name} Championship`));
  const field = node("div", "final-field");
  const trophy = node("img", "final-trophy");
  trophy.src = "./public/trophy.svg";
  trophy.alt = "";
  const sides = game.teams.map((team) => {
    const side = node("div", "final-side");
    const identity = node("div", "final-identity");
    const record = stats.teams.find((item) => item.rosterId === team.rosterId)?.record;
    identity.append(makeAvatar(team), node("strong", "", team.teamName),
      node("span", "", [team.managerName, record].filter(Boolean).join(" · ")));
    const total = node("div", "final-total");
    const score = node("strong", "", points(useProjections ? team.projectedScore : team.score));
    if (team.rosterId === game.winnerRosterId) score.className = "final-winner";
    const counts = starterCounts(team, context.nflStatus);
    const live = game.status === "provisional";
    const projection = live && Number.isFinite(team.projectedScore);
    total.append(score, node("span", "", useProjections ? "Projected" : projection ? `Proj. ${points(team.projectedScore)}` : "Points"));
    if (live && counts && !counts.unknown) total.append(node("small", "", `${counts.live} live · ${counts.scheduled} left`));
    side.append(identity, total);
    return side;
  });
  field.append(sides[0], trophy, sides[1]);
  const summary = node("div", "final-summary", gameSummary(game));
  summary.setAttribute("role", "status");
  board.append(field, summary);
  return board;
}

function comparison(teams, weeks) {
  const panel = node("section", "panel final-stats");
  panel.append(node("h2", "", "Regular season"));
  const [left, right] = teams;
  const row = (name, a, b, cls = "") => {
    const line = node("div", `final-stat ${cls}`);
    line.append(node("strong", "", a), node("span", "", name), node("strong", "", b));
    panel.append(line);
  };
  row("", left.managerName, right.managerName, "final-labels");
  row("Record", left.record, right.record);
  row("Points per game", points(left.average), points(right.average));
  row("Season high", points(left.bestScore), points(right.bestScore));
  row("Season low", points(left.worstScore), points(right.worstScore));
  row("Vs. median", left.medianRecord, right.medianRecord);
  const meetings = weeks.flatMap(({ week, entries }) => {
    const a = entries.find((item) => item.rosterId === left.rosterId);
    const b = entries.find((item) => item.rosterId === right.rosterId);
    return a?.matchupId != null && a.matchupId === b?.matchupId ? [{ week, a: a.score, b: b.score }] : [];
  });
  if (meetings.length) {
    panel.append(node("h3", "", "Head-to-head"));
    for (const { week, a, b } of meetings) {
      row(`Week ${week}`, points(a), points(b), a === b ? "" : a > b ? "left-won" : "right-won");
    }
  }
  const [ownerA, ownerB] = teams.map((team) => team.canonicalOwnerIds?.[0]);
  if (ownerA && ownerB) {
    const link = node("a", "final-link", "Full head-to-head →");
    link.id = "championshipHistory";
    link.href = `?${new URLSearchParams({ tab: "head-to-head", h2hEra: "all", ownerA, ownerB })}`;
    panel.append(link);
  }
  return panel;
}

function playoffPath(game, stats, makeAvatar) {
  const panel = node("section", "panel final-path");
  panel.append(node("h2", "", "Road to the final"));
  for (const team of game.teams) {
    const label = node("h3");
    label.append(makeAvatar(team), team.teamName);
    panel.append(label);
    for (let week = stats.metadata.playoffWeekStart; week < game.week; week++) {
      const match = game.games.find((item) => item.week === week && item.entries.some((e) => e.rosterId === team.rosterId));
      const row = node("div", "final-round");
      row.append(node("span", "", `W${week}`));
      if (match) {
        const own = match.entries.find((entry) => entry.rosterId === team.rosterId);
        const other = match.entries.find((entry) => entry !== own);
        const opponent = stats.teams.find((item) => item.rosterId === other.rosterId);
        row.append(node("span", "", `vs ${opponent?.managerName || "TBD"}`), node("strong", "", `${points(own.score)} – ${points(other.score)}`));
      } else row.append(node("span", "", "Bye"));
      panel.append(row);
    }
  }
  return panel;
}

export function renderChampionship(stats, context, makeAvatar) {
  const root = document.getElementById("championshipRegion");
  const game = context.championship;
  if (!game) {
    root.replaceChildren(node("h1", "", "Championship"), node("p", "section-note",
      "The title matchup will appear here when the finalists are available from Sleeper."));
    return;
  }
  const focus = root.contains(document.activeElement) ? document.activeElement.id : null;
  const body = node("div", "final-body");
  const lineups = node("section", "panel final-lineups");
  lineups.dataset.status = game.status;
  const header = node("header");
  header.append(node("h2", "", "Starting lineups"));
  if (game.status !== "final") header.append(autoSwitch("championshipAuto"));
  lineups.append(header);
  renderStarters(lineups, game, context.nflStatus);
  if (game.status !== "final" && context.projectionStatus?.active) {
    lineups.append(node("div", "final-source", `Projections from ${context.projectionStatus.source} · ${stats.metadata.scoringLabel}`));
  }
  const detail = node("aside", "final-detail");
  const teams = game.teams.map((team) => stats.teams.find((item) => item.rosterId === team.rosterId));
  detail.append(comparison(teams, stats.weeks));
  if (game.games.length) detail.append(playoffPath(game, stats, makeAvatar));
  body.append(lineups, detail);
  root.replaceChildren(scoreBoard(game, stats, context, makeAvatar), body);
  if (focus) document.getElementById(focus)?.focus({ preventScroll: true });
}
