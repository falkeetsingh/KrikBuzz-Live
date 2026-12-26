import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
} from "@jest/globals";
import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import request from "supertest";
import app from "../../src/app.js";
import prisma from "../../src/config/database.js";
import {
  assertLocalTestDatabase,
  restoreEnvironmentVariable,
  uniqueTestEmail,
} from "../auth/test-support.js";

const JWT_SECRET = `admin-simulate-${randomUUID()}`;
const previousJwtSecret = process.env.JWT_SECRET;
const createdUserIds = new Set();
const createdMatchIds = new Set();
let fan;
let admin;

function tokenFor(user) {
  return jwt.sign({}, JWT_SECRET, {
    algorithm: "HS256",
    subject: user.id,
    expiresIn: "1h",
  });
}

async function createUser(role) {
  const user = await prisma.appUser.create({
    data: {
      email: uniqueTestEmail(`simulate-${role}`),
      passwordHash: "not-a-real-password-hash",
      name: `Sim ${role}`,
      role,
    },
    select: { id: true, role: true },
  });
  createdUserIds.add(user.id);
  return user;
}

async function createMatch({ status = "live", demoFeedId = null } = {}) {
  const match = await prisma.cricketMatch.create({
    data: {
      sideAName: "India",
      sideBName: "Australia",
      status,
      demoFeedId,
      ...(status === "completed" ? { completedAt: new Date() } : {}),
      innings: {
        create: [
          {
            inningsNo: 1,
            battingSide: "side_a",
            status: status === "completed" ? "completed" : "in_progress",
            ...(status === "completed" ? { completedAt: new Date() } : {}),
          },
          {
            inningsNo: 2,
            battingSide: "side_b",
            status: status === "completed" ? "completed" : "in_progress",
            ...(status === "completed" ? { completedAt: new Date() } : {}),
          },
        ],
      },
    },
    include: { innings: { orderBy: { inningsNo: "asc" } } },
  });
  createdMatchIds.add(match.id);
  return match;
}

beforeAll(async () => {
  assertLocalTestDatabase();
  process.env.JWT_SECRET = JWT_SECRET;
  fan = await createUser("fan");
  admin = await createUser("admin");
});

afterAll(async () => {
  try {
    if (createdMatchIds.size > 0) {
      await prisma.ball.deleteMany({
        where: { matchId: { in: [...createdMatchIds] } },
      });
      await prisma.innings.deleteMany({
        where: { matchId: { in: [...createdMatchIds] } },
      });
      await prisma.cricketMatch.deleteMany({
        where: { id: { in: [...createdMatchIds] } },
      });
    }
    if (createdUserIds.size > 0) {
      await prisma.appUser.deleteMany({
        where: { id: { in: [...createdUserIds] } },
      });
    }
  } finally {
    await prisma.$disconnect();
    restoreEnvironmentVariable("JWT_SECRET", previousJwtSecret);
  }
});

describe("POST /api/matches/:id/simulate", () => {
  it("rejects unauthenticated requests with 401", async () => {
    const match = await createMatch();
    const res = await request(app)
      .post(`/api/matches/${match.id}/simulate`)
      .send({
        delivery: { deliveryKind: "legal", batterRuns: 1, extraRuns: 0, wickets: 0 },
      });
    expect(res.status).toBe(401);
  });

  it("rejects fan requests with 403", async () => {
    const match = await createMatch();
    const res = await request(app)
      .post(`/api/matches/${match.id}/simulate`)
      .set("Authorization", `Bearer ${tokenFor(fan)}`)
      .send({
        delivery: { deliveryKind: "legal", batterRuns: 1, extraRuns: 0, wickets: 0 },
      });
    expect(res.status).toBe(403);
  });

  it("rejects demo sentinel, invalid match ID, and invalid payload with 400", async () => {
    const match = await createMatch();
    const auth = `Bearer ${tokenFor(admin)}`;

    const demoRes = await request(app)
      .post("/api/matches/demo/simulate")
      .set("Authorization", auth)
      .send({
        delivery: { deliveryKind: "legal", batterRuns: 0, extraRuns: 0, wickets: 0 },
      });
    expect(demoRes.status).toBe(400);

    const invalidId = await request(app)
      .post("/api/matches/not-a-uuid/simulate")
      .set("Authorization", auth)
      .send({
        delivery: { deliveryKind: "legal", batterRuns: 0, extraRuns: 0, wickets: 0 },
      });
    expect(invalidId.status).toBe(400);

    const invalidDelivery = await request(app)
      .post(`/api/matches/${match.id}/simulate`)
      .set("Authorization", auth)
      .send({
        delivery: { deliveryKind: "bogus", batterRuns: 0, extraRuns: 0, wickets: 0 },
      });
    expect(invalidDelivery.status).toBe(400);
  });

  it("rejects completed matches with 409", async () => {
    const match = await createMatch({ status: "completed" });
    const res = await request(app)
      .post(`/api/matches/${match.id}/simulate`)
      .set("Authorization", `Bearer ${tokenFor(admin)}`)
      .send({
        delivery: { deliveryKind: "legal", batterRuns: 4, extraRuns: 0, wickets: 0 },
      });
    expect(res.status).toBe(409);
  });

  it("rejects demo-managed matches with 409 to protect the running demo simulator", async () => {
    const existingFeed = await prisma.demoFeedState.findUnique({
      where: { id: "demo" },
      select: { currentMatchId: true },
    });
    if (!existingFeed?.currentMatchId) {
      return;
    }
    const res = await request(app)
      .post(`/api/matches/${existingFeed.currentMatchId}/simulate`)
      .set("Authorization", `Bearer ${tokenFor(admin)}`)
      .send({
        delivery: { deliveryKind: "legal", batterRuns: 1, extraRuns: 0, wickets: 0 },
      });
    expect(res.status).toBe(409);
  });

  it("persists deliveries safely for admins, including concurrent requests", async () => {
    const match = await createMatch();
    const auth = `Bearer ${tokenFor(admin)}`;

    const responses = await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        request(app)
          .post(`/api/matches/${match.id}/simulate`)
          .set("Authorization", auth)
          .send({
            inningsId: match.innings[0].id,
            delivery: {
              deliveryKind: index === 0 ? "wide" : "legal",
              batterRuns: index === 0 ? 0 : 2,
              extraRuns: index === 0 ? 1 : 0,
              wickets: 0,
            },
          }),
      ),
    );

    expect(responses.every((res) => res.status === 201)).toBe(true);
    const seqs = responses.map((res) => res.body.ball.matchSeq).sort((a, b) => a - b);
    expect(seqs).toEqual([1, 2, 3, 4]);

    const storedInnings = await prisma.innings.findUnique({
      where: { id: match.innings[0].id },
    });
    expect(storedInnings.runs).toBe(7);
    expect(storedInnings.legalBalls).toBe(3);
  });
});
