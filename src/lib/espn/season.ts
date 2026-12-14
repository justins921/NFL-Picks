import "server-only";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { gameSnapshots, games as gamesTable } from "@/db/schema";
import { isLocked } from "../lock";
import { fillMissedPicks } from "../picks";
import type { Game, GameDetail, Injury, TeamSeasonStats, WeekSlate, WinProbability } from "../types";
import {
  fetchClosingOdds,
  fetchCurrentScoreboard,
  fetchScoreboard,
  fetchSummary,
  fetchTeamRecord,
  fetchTeamSeasonStats,
} from "./client";
import {
  closingFavorite,
  normalizeInjuries,
  normalizeLastFive,
  normalizeGame,
  normalizeSlate,
  normalizeTeamRecord,
  normalizeTeamStats,
  predictorProbability,
} from "./normalize";

export const REGULAR_SEASON = 2;
export const PRESEASON = 1;
export const POSTSEASON = 3;
export const WEEKS_IN_REGULAR_SEASON = 18;

export const DEFAULT_SEASON = Number(process.env.NFL_SEASON ?? "2026");

export interface CurrentWeek {
  season: number;
  seasonType: number;
  week: number;
}

/**
 * ESPN's bare scoreboard reports whichever week is current today. Before the
 * season opens that's Week 1 of the upcoming regular season, which is exactly
 * what we want to land on. Anything outside the regular season (preseason now,
 * playoffs later) falls back to Week 1 since this app defaults to the regular
 * season.
 */
export async function getCurrentWeek(): Promise<CurrentWeek> {
  const data = await fetchCurrentScoreboard();
  const season = data?.season?.year;
  const seasonType = data?.season?.type;
  const week = data?.week?.number;

  if (season && seasonType === REGULAR_SEASON && week && week >= 1 && week <= WEEKS_IN_REGULAR_SEASON) {
    return { season, seasonType: REGULAR_SEASON, week };
  }
  return { season: season ?? DEFAULT_SEASON, seasonType: REGULAR_SEASON, week: 1 };
}

function isLiveWindow(games: Game[]): boolean {
  return games.some((g) => g.state === "in");
}

/**
 * Mirrors each game's outcome into our DB so standings never depend on ESPN.
 *
 * Sent as one batch: this runs on every week render, and against a hosted
 * database sixteen separate round trips would be the slowest thing on the page.
 */
/**
 * Who the market made favourite, read only while the game is still upcoming.
 * Once it kicks off ESPN stops publishing a line, and anything it did publish
 * would reflect the game in progress — so this returns null after that and the
 * stored value from before kickoff is kept instead.
 */
function favoriteOf(game: Game): string | null {
  if (game.state !== "pre") return null;
  const p = game.winProbability;
  if (!p) return null;
  if (p.home === p.away) return null;
  return p.home > p.away ? game.home.id : game.away.id;
}

async function persistGames(games: Game[]) {
  if (games.length === 0) return;
  const now = new Date().toISOString();

  const statements = games.map((g) =>
    db
      .insert(gamesTable)
      .values({
        id: g.id,
        season: g.season,
        seasonType: g.seasonType,
        week: g.week,
        kickoff: g.kickoff,
        homeTeamId: g.home.id,
        awayTeamId: g.away.id,
        homeAbbr: g.home.abbreviation,
        awayAbbr: g.away.abbreviation,
        homeScore: g.homeScore,
        awayScore: g.awayScore,
        state: g.state,
        completed: g.completed,
        winnerTeamId: g.winnerTeamId,
        favoriteTeamId: favoriteOf(g),
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: gamesTable.id,
        set: {
          kickoff: g.kickoff,
          homeScore: g.homeScore,
          awayScore: g.awayScore,
          state: g.state,
          completed: g.completed,
          winnerTeamId: g.winnerTeamId,
          week: g.week,
          seasonType: g.seasonType,
          // Keep the last line seen before kickoff rather than clearing it.
          ...(favoriteOf(g) ? { favoriteTeamId: favoriteOf(g) } : {}),
          updatedAt: now,
        },
      }),
  );

  await db.batch(statements as [(typeof statements)[number], ...typeof statements]);
}

/**
 * Records who was favoured for locked games that never got a line.
 *
 * The favourite is normally captured while a game is still upcoming, but that
 * only happens if somebody opens the app in that window — for a Thursday night
 * game, often nobody does. This recovers it afterwards from the closing line,
 * which is fixed at kickoff and so still says nothing about the result.
 *
 * Only ever fills a blank; a favourite recorded before kickoff is never
 * replaced.
 */
async function backfillFavorites(rows: { id: string; homeTeamId: string; awayTeamId: string; favoriteTeamId: string | null }[]) {
  const missing = rows.filter((r) => r.favoriteTeamId === null);
  if (missing.length === 0) return;

  const found = await Promise.all(
    missing.map(async (row) => {
      const odds = await fetchClosingOdds(row.id);
      const favorite = odds ? closingFavorite(odds, row.homeTeamId, row.awayTeamId) : null;
      return favorite ? { id: row.id, favorite } : null;
    }),
  );

  const updates = found.filter((f): f is { id: string; favorite: string } => f !== null);
  if (updates.length === 0) return;

  const statements = updates.map((u) =>
    db.update(gamesTable).set({ favoriteTeamId: u.favorite }).where(eq(gamesTable.id, u.id)),
  );
  await db.batch(statements as [(typeof statements)[number], ...typeof statements]);
}

export async function getWeekSlate(season: number, seasonType: number, week: number): Promise<WeekSlate> {
  const first = await fetchScoreboard(season, seasonType, week, false);
  if (!first) return { meta: { season, seasonType, week, teamsOnBye: [] }, games: [] };

  let slate = normalizeSlate(first, { season, seasonType, week });

  // If anything is in progress, re-fetch on the short TTL so scores are fresh.
  if (isLiveWindow(slate.games)) {
    const live = await fetchScoreboard(season, seasonType, week, true);
    if (live) slate = normalizeSlate(live, { season, seasonType, week });
  }

  await persistGames(slate.games);

  // Anyone who missed a kickoff gets the favourite, so every week is complete.
  const locked = slate.games.filter((g) => isLocked(g));
  if (locked.length > 0) {
    const ids = locked.map((g) => g.id);
    try {
      await backfillFavorites(await db.select().from(gamesTable).where(inArray(gamesTable.id, ids)));
      await fillMissedPicks(await db.select().from(gamesTable).where(inArray(gamesTable.id, ids)));
    } catch (error) {
      // Filling gaps is a convenience; the slate itself is the page. If this
      // fails the week still renders, and the next load tries again.
      console.error("[pickem] could not fill missed picks:", error);
    }
  }

  return slate;
}

/**
 * Standings grade off the cached game rows, and a cached row only moves when
 * somebody loads that week's slate. A Monday nighter nobody reopens after the
 * final whistle would otherwise sit unfinished in the cache for the rest of
 * the season, holding its picks at "pending" forever. This finds every week
 * with a game that has kicked off but is not marked final in the cache and
 * reloads just those weeks from ESPN, so results settle on their own the
 * next time any page that shows records is opened.
 */
export async function refreshStaleWeeks(season: number, seasonType: number): Promise<void> {
  const rows = await db
    .select({ week: gamesTable.week, kickoff: gamesTable.kickoff, completed: gamesTable.completed })
    .from(gamesTable)
    .where(and(eq(gamesTable.season, season), eq(gamesTable.seasonType, seasonType)));

  const now = Date.now();
  const staleWeeks = [
    ...new Set(rows.filter((r) => !r.completed && new Date(r.kickoff).getTime() <= now).map((r) => r.week)),
  ].sort((a, b) => a - b);

  for (const week of staleWeeks) {
    await getWeekSlate(season, seasonType, week);
  }
}

export { isLocked } from "../lock";

interface Snapshot {
  winProbability: WinProbability | null;
  injuries: { home: Injury[]; away: Injury[] } | null;
}

async function readSnapshot(gameId: string): Promise<Snapshot | null> {
  const rows = await db.select().from(gameSnapshots).where(eq(gameSnapshots.gameId, gameId)).limit(1);
  const row = rows[0];
  if (!row) return null;
  try {
    return {
      winProbability: row.winProbability ? (JSON.parse(row.winProbability) as WinProbability) : null,
      injuries: row.injuries ? (JSON.parse(row.injuries) as { home: Injury[]; away: Injury[] }) : null,
    };
  } catch {
    return null;
  }
}

async function writeSnapshot(gameId: string, snap: Snapshot) {
  await db
    .insert(gameSnapshots)
    .values({
      gameId,
      capturedAt: new Date().toISOString(),
      winProbability: snap.winProbability ? JSON.stringify(snap.winProbability) : null,
      injuries: snap.injuries ? JSON.stringify(snap.injuries) : null,
    })
    .onConflictDoNothing();
}

/**
 * Season stats for a team, falling back to last season when the current one
 * hasn't produced any games yet. The returned `season` field tells the UI which
 * year it's actually looking at.
 */
async function getTeamStats(season: number, teamId: string): Promise<TeamSeasonStats | null> {
  for (const year of [season, season - 1]) {
    const raw = await fetchTeamSeasonStats(year, teamId);
    if (!raw?.splits?.categories?.length) continue;

    const stats = normalizeTeamStats(raw, teamId, year);

    // Points allowed only exists on the record endpoint, and we read it for
    // the same year the rest of the numbers came from so nothing is mixed.
    const record = await fetchTeamRecord(year, teamId);
    const points = record ? normalizeTeamRecord(record) : null;
    if (points) {
      stats.pointsAllowedPerGame = points.pointsAllowedPerGame;
      stats.pointsPerGame = points.pointsPerGame ?? stats.pointsPerGame;
    }
    return stats;
  }
  return null;
}

export async function getGameDetail(eventId: string): Promise<GameDetail | null> {
  const cachedRows = await db.select().from(gamesTable).where(eq(gamesTable.id, eventId)).limit(1);
  const cached = cachedRows[0];
  const live = cached?.state === "in";

  const summary = await fetchSummary(eventId, live);
  if (!summary) return null;

  const header = summary.header;
  const season = header?.season?.year ?? cached?.season ?? DEFAULT_SEASON;
  const seasonType = header?.season?.type ?? cached?.seasonType ?? REGULAR_SEASON;
  const week = header?.week ?? cached?.week ?? 1;

  // Prefer the scoreboard's version of the game: the summary payload leaves out
  // kickoff time, venue, broadcast and odds. It's the same cached request the
  // week view already made, so this costs nothing extra.
  const slate = await getWeekSlate(season, seasonType, week);
  let game = slate.games.find((g) => g.id === eventId) ?? null;

  if (!game) {
    // Fall back to the summary's own competition block for anything the
    // scoreboard doesn't list (a rescheduled game, say).
    const competition = header?.competitions?.[0];
    if (!competition?.competitors?.length) return null;
    game = normalizeGame(
      {
        id: eventId,
        date: cached?.kickoff ?? new Date().toISOString(),
        season: { year: season, type: seasonType },
        week: { number: week },
        status: competition.status ?? { type: { state: "pre", completed: false } },
        competitions: [competition as never],
      },
      { season, seasonType, week },
    );
    if (!game) return null;
    if (cached?.kickoff) game.kickoff = cached.kickoff;
  }

  const homeId = game.home.id;
  const awayId = game.away.id;

  const locked = isLocked(game);
  const existing = locked ? await readSnapshot(eventId) : null;

  const liveInjuries = {
    home: normalizeInjuries(summary, homeId),
    away: normalizeInjuries(summary, awayId),
  };
  const injuriesAvailable = (summary.injuries?.length ?? 0) > 0;

  const liveProbability =
    predictorProbability(summary, homeId, awayId) ?? game.winProbability ?? null;

  let injuries = liveInjuries;
  let winProbability = liveProbability;
  let snapshotted = false;

  if (existing) {
    // Frozen at kickoff — later report changes don't rewrite history.
    if (existing.injuries) injuries = existing.injuries;
    if (existing.winProbability) winProbability = existing.winProbability;
    snapshotted = true;
  } else if (locked) {
    await writeSnapshot(eventId, {
      winProbability: liveProbability,
      injuries: injuriesAvailable ? liveInjuries : null,
    });
    snapshotted = true;
  }

  game.winProbability = winProbability;

  const [homeStats, awayStats] = await Promise.all([
    getTeamStats(season, homeId),
    getTeamStats(season, awayId),
  ]);

  if (game.completed) await persistGames([game]);

  return {
    game,
    injuries,
    injuriesAvailable: injuriesAvailable || snapshotted,
    stats: { home: homeStats, away: awayStats },
    lastFive: {
      home: normalizeLastFive(summary, homeId),
      away: normalizeLastFive(summary, awayId),
    },
    snapshotted,
  };
}
