import "server-only";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { games as gamesTable, picks as picksTable, users } from "@/db/schema";
import type { Game, PickResult, StandingsRow } from "./types";
import { isLocked } from "./lock";

export { formatStreak } from "./types";
export type { PickResult, StandingsRow } from "./types";

export interface PickView {
  gameId: string;
  pickedTeamId: string;
  result: PickResult;
}

export function getPicksForWeek(userId: number, season: number, seasonType: number, week: number) {
  return db
    .select()
    .from(picksTable)
    .where(
      and(
        eq(picksTable.userId, userId),
        eq(picksTable.season, season),
        eq(picksTable.seasonType, seasonType),
        eq(picksTable.week, week),
      ),
    );
}

export async function getMyPickForGame(userId: number, gameId: string) {
  const rows = await db
    .select()
    .from(picksTable)
    .where(and(eq(picksTable.userId, userId), eq(picksTable.gameId, gameId)))
    .limit(1);
  return rows[0] ?? null;
}

export interface FamilyPick {
  gameId: string;
  userId: number;
  name: string;
  pickedTeamId: string;
  /** Filled in by the app at kickoff rather than chosen. */
  auto: boolean;
}

/**
 * Everyone's picks for the given games.
 *
 * Only ever call this with games that have already kicked off. Whose pick is
 * whose stays secret until the game locks, and the way that is guaranteed is by
 * never loading the rows in the first place — the caller filters the game list,
 * so an unlocked pick is never sent to a browser to be hidden with CSS.
 *
 * Includes people who have since been removed from the family, so past weeks
 * still read correctly.
 */
export async function getFamilyPicksForLockedGames(lockedGameIds: string[]): Promise<FamilyPick[]> {
  if (lockedGameIds.length === 0) return [];
  return db
    .select({
      gameId: picksTable.gameId,
      userId: picksTable.userId,
      name: users.name,
      pickedTeamId: picksTable.pickedTeamId,
      auto: picksTable.auto,
    })
    .from(picksTable)
    .innerJoin(users, eq(picksTable.userId, users.id))
    .where(inArray(picksTable.gameId, lockedGameIds));
}

/**
 * Gives anyone who didn't pick in time the favourite, once a game has kicked
 * off, so everybody carries a full slate.
 *
 * The team comes from `favoriteTeamId`, which is recorded while the game is
 * still upcoming, falling back to the home team when no line was ever seen.
 * Neither can be influenced by how the game actually went — this deliberately
 * never reads the score, the winner, or any odds published after kickoff.
 *
 * Existing picks are left alone: the insert defers to the unique index on
 * (user, game), so a real pick is never overwritten and two page loads racing
 * each other can't produce duplicates.
 */
export async function fillMissedPicks(
  lockedGames: { id: string; season: number; seasonType: number; week: number; homeTeamId: string; favoriteTeamId: string | null }[],
): Promise<number> {
  if (lockedGames.length === 0) return 0;

  const [family, existing] = await Promise.all([
    db.select().from(users).where(eq(users.active, true)),
    db
      .select({ userId: picksTable.userId, gameId: picksTable.gameId })
      .from(picksTable)
      .where(inArray(picksTable.gameId, lockedGames.map((g) => g.id))),
  ]);
  if (family.length === 0) return 0;

  const already = new Set(existing.map((p) => `${p.userId}:${p.gameId}`));
  const now = new Date().toISOString();

  const missing = lockedGames.flatMap((game) =>
    family
      .filter((u) => !already.has(`${u.id}:${game.id}`))
      .map((u) => ({
        userId: u.id,
        gameId: game.id,
        season: game.season,
        seasonType: game.seasonType,
        week: game.week,
        pickedTeamId: game.favoriteTeamId ?? game.homeTeamId,
        auto: true,
        createdAt: now,
        updatedAt: now,
      })),
  );
  if (missing.length === 0) return 0;

  await db.insert(picksTable).values(missing).onConflictDoNothing();
  return missing.length;
}

/** How far through the week each family member is. Counts only — no teams. */
export async function getWeekProgress(
  season: number,
  seasonType: number,
  week: number,
): Promise<{ userId: number; name: string; made: number }[]> {
  const [family, weekPicks] = await Promise.all([
    db.select().from(users).where(eq(users.active, true)),
    db
      .select()
      .from(picksTable)
      .where(
        and(
          eq(picksTable.season, season),
          eq(picksTable.seasonType, seasonType),
          eq(picksTable.week, week),
        ),
      ),
  ]);

  return family
    .map((u) => ({
      userId: u.id,
      name: u.name,
      made: weekPicks.filter((p) => p.userId === u.id).length,
    }))
    .sort((a, b) => b.made - a.made || a.name.localeCompare(b.name));
}

/** A tie is a push — nobody gets credit, nobody takes a loss. */
export function gradePick(pickedTeamId: string, game: { completed: boolean; winnerTeamId: string | null }): PickResult {
  if (!game.completed || !game.winnerTeamId) return "pending";
  if (game.winnerTeamId === "TIE") return "push";
  return game.winnerTeamId === pickedTeamId ? "win" : "loss";
}

export type SavePickOutcome =
  | { ok: true }
  | { ok: false; reason: "locked" | "unknown-game" | "no-user" };

/**
 * Writes a pick, refusing once the game has kicked off. The lock is enforced
 * here on the server — the disabled buttons in the UI are a convenience, not
 * the rule.
 */
export async function savePick(userId: number, game: Game, pickedTeamId: string): Promise<SavePickOutcome> {
  if (pickedTeamId !== game.home.id && pickedTeamId !== game.away.id) {
    return { ok: false, reason: "unknown-game" };
  }
  if (isLocked(game)) return { ok: false, reason: "locked" };

  const now = new Date().toISOString();
  await db
    .insert(picksTable)
    .values({
      userId,
      gameId: game.id,
      season: game.season,
      seasonType: game.seasonType,
      week: game.week,
      pickedTeamId,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [picksTable.userId, picksTable.gameId],
      set: { pickedTeamId, updatedAt: now },
    });

  return { ok: true };
}


function streakLabelSort(a: StandingsRow, b: StandingsRow): number {
  if (b.wins !== a.wins) return b.wins - a.wins;
  if (a.losses !== b.losses) return a.losses - b.losses;
  return a.name.localeCompare(b.name);
}

/**
 * Season standings, graded straight off our own cached game results so a
 * family member's record doesn't move if ESPN is down.
 */
export async function getStandings(season: number, seasonType: number): Promise<StandingsRow[]> {
  // One round trip instead of three — this runs on every standings render.
  const [allUsers, allPicks, allGames] = await Promise.all([
    db.select().from(users).where(eq(users.active, true)),
    db
      .select()
      .from(picksTable)
      .where(and(eq(picksTable.season, season), eq(picksTable.seasonType, seasonType))),
    db
      .select()
      .from(gamesTable)
      .where(and(eq(gamesTable.season, season), eq(gamesTable.seasonType, seasonType))),
  ]);

  const gameById = new Map(allGames.map((g) => [g.id, g]));

  const rows: StandingsRow[] = allUsers.map((u) => {
    const mine = allPicks
      .filter((p) => p.userId === u.id)
      .map((p) => {
        const game = gameById.get(p.gameId);
        return {
          week: p.week,
          kickoff: game?.kickoff ?? "",
          result: game ? gradePick(p.pickedTeamId, game) : ("pending" as const),
        };
      });

    let wins = 0;
    let losses = 0;
    let pushes = 0;
    let pending = 0;
    const byWeek = new Map<number, { week: number; wins: number; losses: number; pushes: number }>();

    for (const m of mine) {
      if (m.result === "win") wins++;
      else if (m.result === "loss") losses++;
      else if (m.result === "push") pushes++;
      else pending++;

      if (m.result === "pending") continue;
      const bucket = byWeek.get(m.week) ?? { week: m.week, wins: 0, losses: 0, pushes: 0 };
      if (m.result === "win") bucket.wins++;
      else if (m.result === "loss") bucket.losses++;
      else bucket.pushes++;
      byWeek.set(m.week, bucket);
    }

    // Streak runs backwards through decided games in kickoff order. Pushes
    // neither extend nor break it.
    const decided = mine
      .filter((m) => m.result === "win" || m.result === "loss")
      .sort((a, b) => a.kickoff.localeCompare(b.kickoff));

    let streak = 0;
    for (let i = decided.length - 1; i >= 0; i--) {
      const isWin = decided[i].result === "win";
      if (streak === 0) streak = isWin ? 1 : -1;
      else if (isWin && streak > 0) streak++;
      else if (!isWin && streak < 0) streak--;
      else break;
    }

    const decidedCount = wins + losses;

    return {
      userId: u.id,
      name: u.name,
      wins,
      losses,
      pushes,
      pending,
      winPct: decidedCount === 0 ? 0 : wins / decidedCount,
      streak,
      weeklyRecords: [...byWeek.values()].sort((a, b) => a.week - b.week),
    };
  });

  return rows.sort(streakLabelSort);
}

export interface AuditFinding {
  name: string;
  week: number | null;
  detail: string;
}

export interface SeasonAudit {
  /** Games marked final in the cache. Every record should account for these. */
  completedGames: number;
  ok: boolean;
  /** Real discrepancies: a record does not add up and should not. */
  problems: AuditFinding[];
  /** Explained gaps, e.g. someone joined mid-season and was never backfilled. */
  notes: AuditFinding[];
}

/**
 * Cross-checks the standings against the games actually played.
 *
 * Everybody carries a full slate — missed kickoffs are auto-filled — so for
 * every completed game, every member who was in the league when it kicked
 * off should have exactly one graded pick. If the wins, losses and pushes
 * for a person do not add up to the completed games since they joined, the
 * audit says who, which week, and by how much, instead of the numbers just
 * quietly being wrong.
 */
export async function auditSeason(season: number, seasonType: number): Promise<SeasonAudit> {
  const [allUsers, allPicks, allGames] = await Promise.all([
    db.select().from(users).where(eq(users.active, true)),
    db
      .select()
      .from(picksTable)
      .where(and(eq(picksTable.season, season), eq(picksTable.seasonType, seasonType))),
    db
      .select()
      .from(gamesTable)
      .where(and(eq(gamesTable.season, season), eq(gamesTable.seasonType, seasonType))),
  ]);

  const gameById = new Map(allGames.map((g) => [g.id, g]));
  const completedGames = allGames.filter((g) => g.completed && g.winnerTeamId);
  const problems: AuditFinding[] = [];
  const notes: AuditFinding[] = [];

  // A finished game with no winner recorded can never grade its picks.
  for (const g of allGames) {
    if (g.completed && !g.winnerTeamId) {
      problems.push({
        name: "League",
        week: g.week,
        detail: `${g.awayAbbr} @ ${g.homeAbbr} is marked final but has no winner recorded, so its picks cannot grade.`,
      });
    }
  }

  for (const u of allUsers) {
    const mine = allPicks.filter((p) => p.userId === u.id);

    // Picks pointing at a game the cache does not know about grade as
    // pending forever and inflate nothing — flag them rather than hide them.
    for (const p of mine) {
      if (!gameById.has(p.gameId)) {
        problems.push({
          name: u.name,
          week: p.week,
          detail: `Has a pick on a game that is not in the schedule cache, so it can never grade.`,
        });
      }
    }

    const weeks = [...new Set(completedGames.map((g) => g.week))].sort((a, b) => a - b);
    for (const week of weeks) {
      const played = completedGames.filter((g) => g.week === week);
      const decided = mine.filter((p) => {
        if (p.week !== week) return false;
        const game = gameById.get(p.gameId);
        return game ? gradePick(p.pickedTeamId, game) !== "pending" : false;
      }).length;
      if (decided === played.length) continue;

      const shortfall = played.length - decided;
      const beforeJoining = played.filter((g) => g.kickoff < u.createdAt).length;
      const unexplained = shortfall - Math.min(shortfall, beforeJoining);
      if (unexplained > 0) {
        problems.push({
          name: u.name,
          week,
          detail: `Record accounts for ${decided} of ${played.length} games played in Week ${week}; ${unexplained} graded pick${unexplained === 1 ? " is" : "s are"} missing.`,
        });
      } else if (shortfall > 0) {
        notes.push({
          name: u.name,
          week,
          detail: `Short ${shortfall} game${shortfall === 1 ? "" : "s"} in Week ${week}, all from before they joined. The backfill above covers this if you want it to.`,
        });
      }
    }
  }

  return { completedGames: completedGames.length, ok: problems.length === 0, problems, notes };
}
