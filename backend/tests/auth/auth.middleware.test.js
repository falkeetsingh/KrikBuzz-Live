import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { authenticate } from "../../src/middleware/auth.middleware.js";
import { errorHandler } from "../../src/middleware/error.middleware.js";
import prisma from "../../src/config/database.js";
import {
  assertLocalTestDatabase,
  restoreEnvironmentVariable,
  uniqueTestEmail,
} from "./test-support.js";

const createdUserIds = new Set();
const testJwtSecret = `jest-auth-middleware-${randomUUID()}`;
const previousJwtSecret = process.env.JWT_SECRET;

const app = express();
app.get("/protected", authenticate, (req, res) => {
  res.json({ user: req.user });
});
app.use(errorHandler);

function tokenFor(subject, claims = {}, options = {}) {
  return jwt.sign(claims, testJwtSecret, {
    ...(subject === undefined ? {} : { subject }),
    ...options,
  });
}

async function authenticateWith(token) {
  const requestBuilder = request(app).get("/protected");
  if (token !== undefined) {
    requestBuilder.set("Authorization", `Bearer ${token}`);
  }
  return requestBuilder;
}

beforeAll(() => {
  assertLocalTestDatabase();
  process.env.JWT_SECRET = testJwtSecret;
});

afterAll(async () => {
  try {
    if (createdUserIds.size > 0) {
      await prisma.appUser.deleteMany({
        where: { id: { in: [...createdUserIds] } },
      });
    }
  } finally {
    try {
      await prisma.$disconnect();
    } finally {
      restoreEnvironmentVariable("JWT_SECRET", previousJwtSecret);
    }
  }
});

describe("authenticate middleware", () => {
  it("returns 401 when the Authorization header is missing", async () => {
    const response = await authenticateWith();
    expect(response.status).toBe(401);
  });

  it.each(["Basic token", "Bearer", "Bearer token extra"])(
    "returns 401 for malformed Authorization header %s",
    async (authorization) => {
      const response = await request(app)
        .get("/protected")
        .set("Authorization", authorization);
      expect(response.status).toBe(401);
    },
  );

  it("returns 401 for an invalid JWT", async () => {
    const response = await authenticateWith("invalid.jwt.token");
    expect(response.status).toBe(401);
  });

  it("returns 401 for an expired JWT", async () => {
    const response = await authenticateWith(
      tokenFor(randomUUID(), {}, { expiresIn: -1 }),
    );
    expect(response.status).toBe(401);
  });

  it("returns 401 when the JWT subject is missing", async () => {
    const response = await authenticateWith(tokenFor(undefined, { role: "admin" }));
    expect(response.status).toBe(401);
  });

  it("returns 401 when the JWT subject is not a UUID", async () => {
    const response = await authenticateWith(tokenFor("not-a-uuid"));
    expect(response.status).toBe(401);
  });

  it("returns 401 when the JWT subject has no database user", async () => {
    const response = await authenticateWith(tokenFor(randomUUID()));
    expect(response.status).toBe(401);
  });

  it("loads the current database user and attaches only public fields", async () => {
    const user = await prisma.appUser.create({
      data: {
        email: uniqueTestEmail("middleware-user"),
        name: "Middleware Test",
        passwordHash: "not-a-real-password-hash",
        role: "fan",
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
      },
    });
    createdUserIds.add(user.id);

    const response = await authenticateWith(
      tokenFor(user.id, { role: "admin" }),
    );

    expect(response.status).toBe(200);
    expect(response.body.user).toEqual(user);
    expect(Object.keys(response.body.user).sort()).toEqual([
      "email",
      "id",
      "name",
      "role",
    ]);
    expect(response.body.user.role).toBe("fan");
    expect(response.body.user).not.toHaveProperty("passwordHash");
  });
});
