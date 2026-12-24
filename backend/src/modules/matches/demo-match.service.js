import prisma from "../../config/database.js";

const DEMO_FEED_ID = "demo";

function createError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

async function lockInnings(tx, matchId) {
  await tx.$queryRaw`
    SELECT "id"
    FROM "innings"
    WHERE "match_id" = ${matchId}::uuid
    ORDER BY "innings_no"
    FOR UPDATE
  `;
}

export async function ensureActiveDemoMatch() {
  return prisma.$transaction(async (tx) => {
    const feedLocks = await tx.$queryRaw`
      SELECT "id"
      FROM "demo_feed_state"
      WHERE "id" = ${DEMO_FEED_ID}
      FOR UPDATE
    `;

    if (feedLocks.length === 0) {
      throw createError("Demo feed state is not initialized", 500);
    }

    const feedState = await tx.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
    });

    if (!feedState) {
      throw createError("Demo feed state is not initialized", 500);
    }

    if (feedState.currentMatchId !== null) {
      const matchLocks = await tx.$queryRaw`
        SELECT "id"
        FROM "cricket_match"
        WHERE "id" = ${feedState.currentMatchId}::uuid
        FOR UPDATE
      `;

      if (matchLocks.length === 0) {
        throw createError("Demo feed points to a missing match", 409);
      }

      await lockInnings(tx, feedState.currentMatchId);

      const currentMatch = await tx.cricketMatch.findUnique({
        where: { id: feedState.currentMatchId },
        include: {
          innings: {
            orderBy: { inningsNo: "asc" },
          },
        },
      });

      if (
        !currentMatch ||
        currentMatch.demoFeedId !== DEMO_FEED_ID ||
        currentMatch.status !== "live"
      ) {
        throw createError("Demo feed current-match pointer is inconsistent", 409);
      }

      return currentMatch;
    }

    const orphanedLiveMatches = await tx.$queryRaw`
      SELECT "id"
      FROM "cricket_match"
      WHERE "demo_feed_id" = ${DEMO_FEED_ID}
        AND "status" = 'live'
      FOR UPDATE
    `;

    if (orphanedLiveMatches.length > 0) {
      throw createError("A live demo match exists without the feed pointer", 409);
    }

    const match = await tx.cricketMatch.create({
      data: {
        sideAName: "India",
        sideBName: "Australia",
        demoFeedId: DEMO_FEED_ID,
        status: "live",
        innings: {
          create: [
            { inningsNo: 1, battingSide: "side_a" },
            { inningsNo: 2, battingSide: "side_b" },
          ],
        },
      },
      include: {
        innings: {
          orderBy: { inningsNo: "asc" },
        },
      },
    });

    await tx.demoFeedState.update({
      where: { id: DEMO_FEED_ID },
      data: { currentMatchId: match.id },
    });

    return match;
  });
}

export async function transitionDemoMatch() {
  return prisma.$transaction(async (tx) => {
    const feedLocks = await tx.$queryRaw`
      SELECT "id"
      FROM "demo_feed_state"
      WHERE "id" = ${DEMO_FEED_ID}
      FOR UPDATE
    `;

    if (feedLocks.length === 0) {
      throw createError("Demo feed state is not initialized", 409);
    }

    const feedState = await tx.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
    });

    if (!feedState || feedState.currentMatchId === null) {
      throw createError("Demo feed has no current match to transition", 409);
    }

    const currentMatchId = feedState.currentMatchId;
    const matchLocks = await tx.$queryRaw`
      SELECT "id"
      FROM "cricket_match"
      WHERE "id" = ${currentMatchId}::uuid
      FOR UPDATE
    `;

    if (matchLocks.length === 0) {
      throw createError("Demo feed points to a missing match", 409);
    }

    const currentMatch = await tx.cricketMatch.findUnique({
      where: { id: currentMatchId },
      include: {
        innings: {
          orderBy: { inningsNo: "asc" },
        },
      },
    });

    if (
      !currentMatch ||
      currentMatch.demoFeedId !== DEMO_FEED_ID ||
      currentMatch.status !== "live"
    ) {
      throw createError("Demo feed current-match pointer is inconsistent", 409);
    }

    if (currentMatch.innings.length !== 2) {
      throw createError(
        "Both demo-match innings must be completed before transition",
        409,
      );
    }

    const [firstInnings, secondInnings] = currentMatch.innings;
    if (
      firstInnings.inningsNo !== 1 ||
      secondInnings.inningsNo !== 2 ||
      [firstInnings, secondInnings].some(
        ({ status, completedAt }) =>
          status !== "completed" ||
          !(completedAt instanceof Date) ||
          !Number.isFinite(completedAt.getTime()),
      )
    ) {
      throw createError(
        "Both demo-match innings must be completed before transition",
        409,
      );
    }

    const completedMatch = await tx.cricketMatch.update({
      where: { id: currentMatchId },
      data: {
        status: "completed",
        completedAt: new Date(),
      },
      include: {
        innings: {
          orderBy: { inningsNo: "asc" },
        },
      },
    });

    const newMatchRecord = await tx.cricketMatch.create({
      data: {
        sideAName: "India",
        sideBName: "Australia",
        demoFeedId: DEMO_FEED_ID,
        status: "live",
      },
    });

    await tx.innings.createMany({
      data: [
        {
          matchId: newMatchRecord.id,
          inningsNo: 1,
          battingSide: "side_a",
        },
        {
          matchId: newMatchRecord.id,
          inningsNo: 2,
          battingSide: "side_b",
        },
      ],
    });

    const newMatch = await tx.cricketMatch.findUnique({
      where: { id: newMatchRecord.id },
      include: {
        innings: {
          orderBy: { inningsNo: "asc" },
        },
      },
    });

    await tx.demoFeedState.update({
      where: { id: DEMO_FEED_ID },
      data: { currentMatchId: newMatchRecord.id },
    });

    return { completedMatch, newMatch };
  });
}
