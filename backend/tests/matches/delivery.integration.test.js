import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import { randomUUID } from "node:crypto";
import prisma from "../../src/config/database.js";
import { recordDelivery } from "../../src/modules/matches/delivery.service.js";
import { assertLocalTestDatabase } from "../auth/test-support.js";

const createdMatchIds = new Set();
const createdInningsIds = new Set();
const POSTGRES_INTEGER_MAX = 2_147_483_647;
let attributionPlayers;

function createDelivery(overrides = {}) {
  return {
    deliveryKind: "legal",
    batterRuns: 0,
    extraRuns: 0,
    wickets: 0,
    ...overrides,
  };
}

async function createMatch({
  status = "live",
  completedAt = null,
  sideAName,
  sideBName,
} = {}) {
  const identifier = randomUUID();
  const match = await prisma.cricketMatch.create({
    data: {
      sideAName: sideAName ?? `Delivery test A ${identifier}`,
      sideBName: sideBName ?? `Delivery test B ${identifier}`,
      demoFeedId: null,
      status,
      ...(status === "completed" ? { completedAt: completedAt ?? new Date() } : {}),
    },
    select: { id: true },
  });

  createdMatchIds.add(match.id);
  return match.id;
}

async function createInnings(
  matchId,
  {
    inningsNo = 1,
    battingSide = inningsNo === 1 ? "side_a" : "side_b",
    status = "in_progress",
    completedAt = null,
    runs = 0,
    wickets = 0,
    legalBalls = 0,
  } = {},
) {
  const innings = await prisma.innings.create({
    data: {
      matchId,
      inningsNo,
      battingSide,
      status,
      completedAt:
        status === "completed" ? completedAt ?? new Date() : null,
      runs,
      wickets,
      legalBalls,
    },
    select: { id: true },
  });

  createdInningsIds.add(innings.id);
  return innings.id;
}

async function createAttributionPlayers() {
  const seedKeys = [
    "india_rohit_sharma",
    "india_shubman_gill",
    "india_hardik_pandya",
    "india_jasprit_bumrah",
    "australia_travis_head",
    "australia_steve_smith",
    "australia_mitchell_marsh",
    "australia_pat_cummins",
  ];
  const players = await prisma.player.findMany({
    where: { seedKey: { in: seedKeys } },
    select: { id: true, seedKey: true },
  });
  const playersBySeedKey = new Map(
    players.map(({ id, seedKey }) => [seedKey, id]),
  );
  const playerId = (seedKey) => {
    const id = playersBySeedKey.get(seedKey);
    if (!id) {
      throw new Error(`Expected seeded player ${seedKey} to exist`);
    }
    return id;
  };

  return {
    indiaBatter: playerId("india_rohit_sharma"),
    indiaSecondBatter: playerId("india_shubman_gill"),
    indiaAllRounder: playerId("india_hardik_pandya"),
    indiaBowler: playerId("india_jasprit_bumrah"),
    australiaBatter: playerId("australia_travis_head"),
    australiaSecondBatter: playerId("australia_steve_smith"),
    australiaAllRounder: playerId("australia_mitchell_marsh"),
    australiaBowler: playerId("australia_pat_cummins"),
  };
}

async function createFixture(options = {}) {
  const matchId = await createMatch(options.match);
  const inningsId = await createInnings(matchId, options.innings);
  return { matchId, inningsId };
}

async function createAttributedFixture({
  battingSide = "side_a",
  sideAName = "India",
  sideBName = "Australia",
} = {}) {
  const matchId = await createMatch({ sideAName, sideBName });
  const inningsId = await createInnings(matchId, { battingSide });
  return { matchId, inningsId };
}

function attributeDelivery(delivery, strikerPlayerId, nonStrikerPlayerId, bowlerPlayerId) {
  return createDelivery({
    ...delivery,
    strikerPlayerId,
    nonStrikerPlayerId,
    bowlerPlayerId,
  });
}

async function snapshot(matchId, inningsId) {
  const [match, innings, ballCount] = await Promise.all([
    prisma.cricketMatch.findUnique({
      where: { id: matchId },
      select: { lastBallSeq: true },
    }),
    prisma.innings.findUnique({
      where: { id: inningsId },
      select: {
        runs: true,
        wickets: true,
        legalBalls: true,
        status: true,
        completedAt: true,
      },
    }),
    prisma.ball.count({ where: { matchId } }),
  ]);

  return {
    lastBallSeq: match.lastBallSeq,
    innings,
    ballCount,
  };
}

async function expectRejectedWithoutMutation(
  fixture,
  delivery,
  statusCode,
  idOverrides = {},
) {
  const before = await snapshot(fixture.matchId, fixture.inningsId);

  await expect(
    recordDelivery({
      matchId: idOverrides.matchId ?? fixture.matchId,
      inningsId: idOverrides.inningsId ?? fixture.inningsId,
      delivery,
    }),
  ).rejects.toMatchObject({ statusCode });

  expect(await snapshot(fixture.matchId, fixture.inningsId)).toEqual(before);
}

function expectContiguousSequences(sequences, expectedCount, firstSequence = 1) {
  expect(new Set(sequences).size).toBe(expectedCount);
  expect([...sequences].sort((left, right) => left - right)).toEqual(
    Array.from({ length: expectedCount }, (_, index) => firstSequence + index),
  );
}

beforeAll(async () => {
  assertLocalTestDatabase();
  attributionPlayers = await createAttributionPlayers();
});

afterAll(async () => {
  try {
    const matchIds = [...createdMatchIds];
    const inningsIds = [...createdInningsIds];

    if (matchIds.length > 0) {
      await prisma.ball.deleteMany({
        where: { matchId: { in: matchIds } },
      });
    }

    if (inningsIds.length > 0) {
      await prisma.innings.deleteMany({
        where: { id: { in: inningsIds } },
      });
    }

    if (matchIds.length > 0) {
      await prisma.cricketMatch.deleteMany({
        where: { id: { in: matchIds } },
      });
    }
  } finally {
    await prisma.$disconnect();
  }
});

describe("recordDelivery integration", () => {
  it("persists a legal scoring delivery and returns updated innings totals", async () => {
    const fixture = await createFixture();

    const result = await recordDelivery({
      ...fixture,
      delivery: createDelivery({ batterRuns: 4 }),
    });

    expect(result.ball.matchSeq).toBe(1);
    expect(result.ball.demoFeedId).toBeNull();
    expect(result.ball.demoFeedSeq).toBeNull();
    expect(result.ball).toMatchObject({
      strikerPlayerId: null,
      nonStrikerPlayerId: null,
      bowlerPlayerId: null,
    });

    const persistedBall = await prisma.ball.findUnique({
      where: { id: result.ball.id },
    });
    expect(persistedBall).toMatchObject({
      matchId: fixture.matchId,
      inningsId: fixture.inningsId,
      matchSeq: 1n,
      deliveryKind: "legal",
      batterRuns: 4,
      extraRuns: 0,
      wickets: 0,
      strikerPlayerId: null,
      nonStrikerPlayerId: null,
      bowlerPlayerId: null,
    });

    expect(result.innings).toMatchObject({
      runs: 4,
      wickets: 0,
      legalBalls: 1,
      overs: "0.1",
      runRate: 24,
      status: "in_progress",
    });
  });

  it("rolls back the match counter and innings totals when ball insertion conflicts", async () => {
    const fixture = await createAttributedFixture();
    const delivery = attributeDelivery(
      {},
      attributionPlayers.indiaBatter,
      attributionPlayers.indiaSecondBatter,
      attributionPlayers.australiaBowler,
    );
    const collisionBall = await prisma.ball.create({
      data: {
        matchId: fixture.matchId,
        inningsId: fixture.inningsId,
        matchSeq: 1n,
        demoFeedId: null,
        demoFeedSeq: null,
        strikerPlayerId: attributionPlayers.indiaBatter,
        nonStrikerPlayerId: attributionPlayers.indiaSecondBatter,
        bowlerPlayerId: attributionPlayers.australiaBowler,
        deliveryKind: "legal",
        batterRuns: 2,
        extraRuns: 0,
        wickets: 0,
      },
      select: { id: true },
    });

    const before = await snapshot(fixture.matchId, fixture.inningsId);
    expect(before.lastBallSeq).toBe(0n);
    expect(before.innings).toMatchObject({
      runs: 0,
      wickets: 0,
      legalBalls: 0,
    });

    await expect(
      recordDelivery({
        ...fixture,
        delivery: createDelivery({ ...delivery, batterRuns: 1 }),
      }),
    ).rejects.toMatchObject({ code: "P2002" });

    const after = await snapshot(fixture.matchId, fixture.inningsId);
    expect(after.lastBallSeq).toBe(0n);
    expect(after.innings).toMatchObject({
      runs: before.innings.runs,
      wickets: before.innings.wickets,
      legalBalls: before.innings.legalBalls,
    });
    expect(after.ballCount).toBe(1);

    const existingBall = await prisma.ball.findUnique({
      where: { id: collisionBall.id },
      select: { id: true, matchId: true, inningsId: true, matchSeq: true },
    });
    expect(existingBall).toEqual({
      id: collisionBall.id,
      matchId: fixture.matchId,
      inningsId: fixture.inningsId,
      matchSeq: 1n,
    });
  });

  it("serializes ten concurrent legal deliveries without losing updates", async () => {
    const fixture = await createFixture();
    const before = await snapshot(fixture.matchId, fixture.inningsId);

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        recordDelivery({
          ...fixture,
          delivery: createDelivery({ batterRuns: 1 }),
        }),
      ),
    );

    expect(results).toHaveLength(10);
    expectContiguousSequences(
      results.map(({ ball }) => ball.matchSeq),
      10,
      Number(before.lastBallSeq) + 1,
    );

    const persistedBalls = await prisma.ball.findMany({
      where: { inningsId: fixture.inningsId },
      orderBy: { matchSeq: "asc" },
      select: { matchSeq: true },
    });
    expect(persistedBalls).toHaveLength(10);
    expectContiguousSequences(
      persistedBalls.map(({ matchSeq }) => Number(matchSeq)),
      10,
      Number(before.lastBallSeq) + 1,
    );

    const after = await snapshot(fixture.matchId, fixture.inningsId);
    expect(after.lastBallSeq).toBe(before.lastBallSeq + 10n);
    expect(after.innings.runs).toBe(before.innings.runs + 10);
    expect(after.innings.legalBalls).toBe(before.innings.legalBalls + 10);
  });

  it("serializes concurrent mixed legal, wide, and no-ball deliveries", async () => {
    const fixture = await createFixture();
    const before = await snapshot(fixture.matchId, fixture.inningsId);
    const deliveries = [
      ...Array.from({ length: 5 }, () => createDelivery({ batterRuns: 1 })),
      ...Array.from(
        { length: 3 },
        () => createDelivery({ deliveryKind: "wide", extraRuns: 1 }),
      ),
      ...Array.from(
        { length: 2 },
        () => createDelivery({ deliveryKind: "no_ball", batterRuns: 1, extraRuns: 1 }),
      ),
    ];

    const results = await Promise.all(
      deliveries.map((delivery) => recordDelivery({ ...fixture, delivery })),
    );

    expect(results).toHaveLength(10);
    expectContiguousSequences(
      results.map(({ ball }) => ball.matchSeq),
      10,
      Number(before.lastBallSeq) + 1,
    );

    const persistedBalls = await prisma.ball.findMany({
      where: { inningsId: fixture.inningsId },
      orderBy: { matchSeq: "asc" },
      select: { matchSeq: true },
    });
    expect(persistedBalls).toHaveLength(10);
    expectContiguousSequences(
      persistedBalls.map(({ matchSeq }) => Number(matchSeq)),
      10,
      Number(before.lastBallSeq) + 1,
    );

    const after = await snapshot(fixture.matchId, fixture.inningsId);
    expect(after.innings.runs).toBe(before.innings.runs + 12);
    expect(after.innings.legalBalls).toBe(before.innings.legalBalls + 5);
    expect(after.lastBallSeq).toBe(before.lastBallSeq + 10n);
  });

  it("persists wides, no-balls, and legal deliveries with extras correctly", async () => {
    const fixture = await createFixture();
    const deliveries = [
      createDelivery({ deliveryKind: "wide", extraRuns: 1 }),
      createDelivery({ deliveryKind: "no_ball", batterRuns: 1, extraRuns: 1 }),
      createDelivery({ batterRuns: 2, extraRuns: 2 }),
    ];

    const results = [];
    for (const delivery of deliveries) {
      results.push(await recordDelivery({ ...fixture, delivery }));
    }

    expect(results.map(({ ball }) => ball.matchSeq)).toEqual([1, 2, 3]);
    expect(
      results.map(({ ball }) => ({
        deliveryKind: ball.deliveryKind,
        batterRuns: ball.batterRuns,
        extraRuns: ball.extraRuns,
      })),
    ).toEqual([
      { deliveryKind: "wide", batterRuns: 0, extraRuns: 1 },
      { deliveryKind: "no_ball", batterRuns: 1, extraRuns: 1 },
      { deliveryKind: "legal", batterRuns: 2, extraRuns: 2 },
    ]);

    const persistedBalls = await prisma.ball.findMany({
      where: { matchId: fixture.matchId },
      orderBy: { matchSeq: "asc" },
      select: {
        deliveryKind: true,
        batterRuns: true,
        extraRuns: true,
      },
    });
    expect(persistedBalls).toEqual([
      { deliveryKind: "wide", batterRuns: 0, extraRuns: 1 },
      { deliveryKind: "no_ball", batterRuns: 1, extraRuns: 1 },
      { deliveryKind: "legal", batterRuns: 2, extraRuns: 2 },
    ]);
    expect(results[0].innings.legalBalls).toBe(0);
    expect(results[1].innings.legalBalls).toBe(0);
    expect(results[2].innings).toMatchObject({
      runs: 7,
      legalBalls: 1,
      overs: "0.1",
      runRate: 42,
    });
  });

  it("persists valid player attribution for side_a batting", async () => {
    const fixture = await createAttributedFixture({
      sideAName: "  INDIA ",
      sideBName: " australia ",
    });
    const delivery = attributeDelivery(
      { batterRuns: 4 },
      attributionPlayers.indiaBatter,
      attributionPlayers.indiaSecondBatter,
      attributionPlayers.australiaBowler,
    );

    const result = await recordDelivery({ ...fixture, delivery });

    expect(result.ball).toMatchObject({
      strikerPlayerId: attributionPlayers.indiaBatter,
      nonStrikerPlayerId: attributionPlayers.indiaSecondBatter,
      bowlerPlayerId: attributionPlayers.australiaBowler,
    });
    expect(
      await prisma.ball.findUnique({
        where: { id: result.ball.id },
        select: {
          strikerPlayerId: true,
          nonStrikerPlayerId: true,
          bowlerPlayerId: true,
        },
      }),
    ).toEqual({
      strikerPlayerId: attributionPlayers.indiaBatter,
      nonStrikerPlayerId: attributionPlayers.indiaSecondBatter,
      bowlerPlayerId: attributionPlayers.australiaBowler,
    });
  });

  it("persists valid player attribution for side_b batting", async () => {
    const fixture = await createAttributedFixture({
      battingSide: "side_b",
      sideAName: "Australia",
      sideBName: "India",
    });

    const result = await recordDelivery({
      ...fixture,
      delivery: attributeDelivery(
        {},
        attributionPlayers.indiaBatter,
        attributionPlayers.indiaSecondBatter,
        attributionPlayers.australiaBowler,
      ),
    });

    expect(result.ball).toMatchObject({
      strikerPlayerId: attributionPlayers.indiaBatter,
      nonStrikerPlayerId: attributionPlayers.indiaSecondBatter,
      bowlerPlayerId: attributionPlayers.australiaBowler,
    });
  });

  it("accepts an all_rounder as a batter and as the bowler", async () => {
    const fixture = await createAttributedFixture();

    const result = await recordDelivery({
      ...fixture,
      delivery: attributeDelivery(
        {},
        attributionPlayers.indiaAllRounder,
        attributionPlayers.indiaSecondBatter,
        attributionPlayers.australiaAllRounder,
      ),
    });

    expect(result.ball).toMatchObject({
      strikerPlayerId: attributionPlayers.indiaAllRounder,
      nonStrikerPlayerId: attributionPlayers.indiaSecondBatter,
      bowlerPlayerId: attributionPlayers.australiaAllRounder,
    });
  });

  it.each(["striker", "non-striker"])(
    "accepts a specialist bowler as the %s",
    async (position) => {
      const fixture = await createAttributedFixture();
      const strikerPlayerId =
        position === "striker"
          ? attributionPlayers.indiaBowler
          : attributionPlayers.indiaBatter;
      const nonStrikerPlayerId =
        position === "non-striker"
          ? attributionPlayers.indiaBowler
          : attributionPlayers.indiaSecondBatter;

      const result = await recordDelivery({
        ...fixture,
        delivery: attributeDelivery(
          {},
          strikerPlayerId,
          nonStrikerPlayerId,
          attributionPlayers.australiaBowler,
        ),
      });

      expect(result.ball).toMatchObject({
        strikerPlayerId,
        nonStrikerPlayerId,
        bowlerPlayerId: attributionPlayers.australiaBowler,
      });
    },
  );

  it("rejects a batter-only player as the bowler", async () => {
    const fixture = await createAttributedFixture();

    await expectRejectedWithoutMutation(
      fixture,
      attributeDelivery(
        {},
        attributionPlayers.indiaBatter,
        attributionPlayers.indiaSecondBatter,
        attributionPlayers.australiaBatter,
      ),
      422,
    );
  });

  it("accepts all-null player IDs and persists them as null", async () => {
    const fixture = await createFixture();

    const result = await recordDelivery({
      ...fixture,
      delivery: createDelivery({
        strikerPlayerId: null,
        nonStrikerPlayerId: null,
        bowlerPlayerId: null,
      }),
    });

    expect(result.ball).toMatchObject({
      strikerPlayerId: null,
      nonStrikerPlayerId: null,
      bowlerPlayerId: null,
    });
  });

  it.each(["only the striker", "the two batters but no bowler", "only the bowler"])(
    "rejects partial player attribution (%s)",
    async (partialCase) => {
      const fixture = await createAttributedFixture();
      const attribution =
        partialCase === "only the striker"
          ? { strikerPlayerId: attributionPlayers.indiaBatter }
          : partialCase === "the two batters but no bowler"
            ? {
                strikerPlayerId: attributionPlayers.indiaBatter,
                nonStrikerPlayerId: attributionPlayers.indiaSecondBatter,
              }
            : { bowlerPlayerId: attributionPlayers.australiaBowler };

      await expectRejectedWithoutMutation(
        fixture,
        createDelivery(attribution),
        400,
      );
    },
  );

  it.each(["strikerPlayerId", "nonStrikerPlayerId", "bowlerPlayerId"])(
    "rejects a malformed %s",
    async (invalidField) => {
      const fixture = await createAttributedFixture();
      const attribution = {
        strikerPlayerId: attributionPlayers.indiaBatter,
        nonStrikerPlayerId: attributionPlayers.indiaSecondBatter,
        bowlerPlayerId: attributionPlayers.australiaBowler,
        [invalidField]: "not-a-uuid",
      };

      await expectRejectedWithoutMutation(
        fixture,
        createDelivery(attribution),
        400,
      );
    },
  );

  it("rejects identical striker and non-striker IDs", async () => {
    const fixture = await createAttributedFixture();

    await expectRejectedWithoutMutation(
      fixture,
      attributeDelivery(
        {},
        attributionPlayers.indiaBatter,
        attributionPlayers.indiaBatter,
        attributionPlayers.australiaBowler,
      ),
      400,
    );
  });

  it("rejects attribution when a player does not exist", async () => {
    const fixture = await createAttributedFixture();

    await expectRejectedWithoutMutation(
      fixture,
      attributeDelivery(
        {},
        attributionPlayers.indiaBatter,
        attributionPlayers.indiaSecondBatter,
        randomUUID(),
      ),
      404,
    );
  });

  it.each(["strikerPlayerId", "nonStrikerPlayerId"])(
    "rejects a %s from the wrong team",
    async (wrongField) => {
      const fixture = await createAttributedFixture();
      const attribution = {
        strikerPlayerId: attributionPlayers.indiaBatter,
        nonStrikerPlayerId: attributionPlayers.indiaSecondBatter,
        bowlerPlayerId: attributionPlayers.australiaBowler,
        [wrongField]: attributionPlayers.australiaBatter,
      };

      await expectRejectedWithoutMutation(
        fixture,
        createDelivery(attribution),
        422,
      );
    },
  );

  it("rejects a bowler from the batting team", async () => {
    const fixture = await createAttributedFixture();

    await expectRejectedWithoutMutation(
      fixture,
      attributeDelivery(
        {},
        attributionPlayers.indiaBatter,
        attributionPlayers.indiaSecondBatter,
        attributionPlayers.indiaBowler,
      ),
      422,
    );
  });

  it.each(["a batter in the bowler position"])(
    "rejects %s",
    async () => {
      const fixture = await createAttributedFixture();

      await expectRejectedWithoutMutation(
        fixture,
        attributeDelivery(
          {},
          attributionPlayers.indiaBatter,
          attributionPlayers.indiaSecondBatter,
          attributionPlayers.australiaBatter,
        ),
        422,
      );
    },
  );

  it.each([
    ["side_a", "England", "Australia"],
    ["side_b", "India", "New Zealand"],
  ])(
    "rejects player attribution when a match team is unsupported",
    async (battingSide, sideAName, sideBName) => {
      const fixture = await createAttributedFixture({
        battingSide,
        sideAName,
        sideBName,
      });

      await expectRejectedWithoutMutation(
        fixture,
        attributeDelivery(
          {},
          attributionPlayers.indiaBatter,
          attributionPlayers.indiaSecondBatter,
          attributionPlayers.australiaBowler,
        ),
        422,
      );
    },
  );

  it("completes an innings at 10 wickets and rejects later deliveries", async () => {
    const fixture = await createFixture({
      innings: { wickets: 9, legalBalls: 5 },
    });

    const result = await recordDelivery({
      ...fixture,
      delivery: createDelivery({ wickets: 1 }),
    });

    expect(result.innings.status).toBe("completed");
    expect(result.innings.wickets).toBe(10);
    expect(result.innings.completedAt).toBeInstanceOf(Date);
    expect(
      await prisma.innings.findUnique({
        where: { id: fixture.inningsId },
        select: { status: true, completedAt: true },
      }),
    ).toMatchObject({
      status: "completed",
      completedAt: expect.any(Date),
    });

    await expectRejectedWithoutMutation(
      fixture,
      createDelivery(),
      409,
    );
  });

  it("completes an innings at 120 legal balls", async () => {
    const fixture = await createFixture({
      innings: { legalBalls: 119 },
    });

    const result = await recordDelivery({
      ...fixture,
      delivery: createDelivery(),
    });

    expect(result.innings).toMatchObject({
      legalBalls: 120,
      overs: "20.0",
      status: "completed",
    });
    expect(result.innings.completedAt).toBeInstanceOf(Date);
  });

  it("rejects a second-innings delivery if the first innings is missing", async () => {
    const matchId = await createMatch();
    const inningsId = await createInnings(matchId, { inningsNo: 2 });
    const fixture = { matchId, inningsId };

    await expectRejectedWithoutMutation(fixture, createDelivery(), 409);
  });

  it("rejects a second-innings delivery if the first innings is not completed", async () => {
    const matchId = await createMatch();
    await createInnings(matchId, { inningsNo: 1, runs: 5 });
    const inningsId = await createInnings(matchId, {
      inningsNo: 2,
      runs: 2,
    });
    const fixture = { matchId, inningsId };

    await expectRejectedWithoutMutation(fixture, createDelivery(), 409);
  });

  it("allows a completed first innings and completes the chase above its total", async () => {
    const matchId = await createMatch();
    await createInnings(matchId, {
      inningsNo: 1,
      status: "completed",
      runs: 5,
    });
    const inningsId = await createInnings(matchId, {
      inningsNo: 2,
      runs: 5,
      legalBalls: 4,
    });

    const result = await recordDelivery({
      matchId,
      inningsId,
      delivery: createDelivery({ batterRuns: 1 }),
    });

    expect(result.innings).toMatchObject({
      runs: 6,
      legalBalls: 5,
      status: "completed",
    });
    expect(result.innings.completedAt).toBeInstanceOf(Date);
  });

  it("does not complete the chase when it only equals the first-innings total", async () => {
    const matchId = await createMatch();
    await createInnings(matchId, {
      inningsNo: 1,
      status: "completed",
      runs: 5,
    });
    const inningsId = await createInnings(matchId, {
      inningsNo: 2,
      runs: 4,
      legalBalls: 4,
    });

    const result = await recordDelivery({
      matchId,
      inningsId,
      delivery: createDelivery({ batterRuns: 1 }),
    });

    expect(result.innings).toMatchObject({
      runs: 5,
      legalBalls: 5,
      status: "in_progress",
      completedAt: null,
    });
  });

  it.each([
    ["invalid match UUID", { matchId: "not-a-uuid" }, createDelivery(), 400],
    ["invalid innings UUID", { inningsId: "not-a-uuid" }, createDelivery(), 400],
    [
      "unsupported delivery kind",
      {},
      createDelivery({ deliveryKind: "bye" }),
      400,
    ],
    ["negative run input", {}, createDelivery({ batterRuns: -1 }), 400],
    ["fractional run input", {}, createDelivery({ extraRuns: 1.5 }), 400],
    [
      "unsafe integer input",
      {},
      createDelivery({ wickets: Number.MAX_SAFE_INTEGER + 1 }),
      400,
    ],
    [
      "individual run over PostgreSQL integer limit",
      {},
      createDelivery({ batterRuns: POSTGRES_INTEGER_MAX + 1 }),
      422,
    ],
  ])("rejects %s without changing database state", async (_label, ids, delivery, statusCode) => {
    const fixture = await createFixture();
    await expectRejectedWithoutMutation(fixture, delivery, statusCode, ids);
  });

  it("rejects an updated score over the PostgreSQL integer limit without mutation", async () => {
    const fixture = await createFixture({
      innings: { runs: POSTGRES_INTEGER_MAX },
    });

    await expectRejectedWithoutMutation(
      fixture,
      createDelivery({ batterRuns: 1 }),
      422,
    );
  });

  it("rejects a delivery that would exceed the 10-wicket innings limit", async () => {
    const fixture = await createFixture({
      innings: { wickets: 9 },
    });

    await expectRejectedWithoutMutation(
      fixture,
      createDelivery({ wickets: 2 }),
      422,
    );
  });

  it("rejects deliveries for a non-live match without mutation", async () => {
    const fixture = await createFixture({
      match: { status: "completed" },
    });

    await expectRejectedWithoutMutation(fixture, createDelivery(), 409);
  });

  it("rejects deliveries for an innings that is not in progress without mutation", async () => {
    const fixture = await createFixture({
      innings: { status: "completed" },
    });

    await expectRejectedWithoutMutation(fixture, createDelivery(), 409);
  });

  it("rejects an innings belonging to another match without changing either fixture", async () => {
    const firstFixture = await createFixture();
    const secondFixture = await createFixture();
    const firstBefore = await snapshot(
      firstFixture.matchId,
      firstFixture.inningsId,
    );
    const secondBefore = await snapshot(
      secondFixture.matchId,
      secondFixture.inningsId,
    );

    await expect(
      recordDelivery({
        matchId: firstFixture.matchId,
        inningsId: secondFixture.inningsId,
        delivery: createDelivery(),
      }),
    ).rejects.toMatchObject({ statusCode: 404 });

    expect(
      await snapshot(firstFixture.matchId, firstFixture.inningsId),
    ).toEqual(firstBefore);
    expect(
      await snapshot(secondFixture.matchId, secondFixture.inningsId),
    ).toEqual(secondBefore);
  });
});
