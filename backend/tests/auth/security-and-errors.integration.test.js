import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
} from "@jest/globals";
import { randomUUID } from "node:crypto";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import request from "supertest";
import app from "../../src/app.js";
import prisma from "../../src/config/database.js";
import {
  assertLocalTestDatabase,
  restoreEnvironmentVariable,
  uniqueTestEmail,
} from "./test-support.js";

const JWT_SECRET = `sec-errors-${randomUUID()}`;
const previousJwtSecret = process.env.JWT_SECRET;
const previousFrontendOrigins = process.env.FRONTEND_ORIGINS;
const createdUserIds = new Set();

beforeAll(() => {
  assertLocalTestDatabase();
  process.env.JWT_SECRET = JWT_SECRET;
  process.env.FRONTEND_ORIGINS = "http://localhost:5173";
});

afterAll(async () => {
  try {
    if (createdUserIds.size > 0) {
      await prisma.appUser.deleteMany({
        where: { id: { in: [...createdUserIds] } },
      });
    }
  } finally {
    await prisma.$disconnect();
    restoreEnvironmentVariable("JWT_SECRET", previousJwtSecret);
    restoreEnvironmentVariable("FRONTEND_ORIGINS", previousFrontendOrigins);
  }
});

describe("error handling, readiness, and auth hardening", () => {
  it("returns 400 with safe message for malformed JSON payloads", async () => {
    const res = await request(app)
      .post("/api/auth/login")
      .set("Content-Type", "application/json")
      .send("{invalid-json");

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      success: false,
      message: "Invalid JSON payload",
    });
  });

  it("returns 403 for disallowed CORS origins", async () => {
    const res = await request(app)
      .get("/api/health")
      .set("Origin", "https://evil.example.com");

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      success: false,
      message: "Origin is not allowed",
    });
  });

  it("serves liveness at /api/health and readiness at /api/ready", async () => {
    const health = await request(app).get("/api/health");
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ status: "ok" });

    const ready = await request(app).get("/api/ready");
    expect(ready.status).toBe(200);
    expect(ready.body).toEqual({ status: "ready", database: "ok" });
  });

  it("rejects signup names longer than 80 characters with 400", async () => {
    const res = await request(app)
      .post("/api/auth/signup")
      .send({
        name: "A".repeat(81),
        email: uniqueTestEmail("long-name"),
        password: "TestPassword123!",
      });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/80/);
  });

  it("allows login against mixed-case email stored directly in the database", async () => {
    const rawEmail = `MixedCase.${randomUUID()}@Example.COM`;
    const password = "TestPassword123!";
    const passwordHash = await bcrypt.hash(password, 4);
    const user = await prisma.appUser.create({
      data: {
        email: rawEmail,
        name: "Mixed Case",
        passwordHash,
        role: "fan",
      },
      select: { id: true },
    });
    createdUserIds.add(user.id);

    const res = await request(app)
      .post("/api/auth/login")
      .send({ email: rawEmail.toLowerCase(), password });

    expect(res.status).toBe(200);
    expect(res.body.user.id).toBe(user.id);
  });

  it("rejects JWTs signed with an unsupported algorithm (HS512)", async () => {
    const email = uniqueTestEmail("jwt-alg");
    const passwordHash = await bcrypt.hash("TestPassword123!", 4);
    const user = await prisma.appUser.create({
      data: { email, name: "Alg Test", passwordHash, role: "fan" },
      select: { id: true },
    });
    createdUserIds.add(user.id);

    const hs512Token = jwt.sign({}, JWT_SECRET, {
      algorithm: "HS512",
      subject: user.id,
      expiresIn: "1h",
    });

    const match = await prisma.cricketMatch.findFirst({ select: { id: true } });
    if (!match) {
      return;
    }

    const res = await request(app)
      .get(`/api/matches/${match.id}/leaderboard`)
      .set("Authorization", `Bearer ${hs512Token}`);

    expect(res.status).toBe(401);
  });
});
