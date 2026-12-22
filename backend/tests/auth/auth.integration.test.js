import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import request from "supertest";
import app from "../../src/app.js";
import prisma from "../../src/config/database.js";
import {
  assertLocalTestDatabase,
  restoreEnvironmentVariable,
  uniqueTestEmail,
} from "./test-support.js";

const createdUserIds = new Set();
const createdUserEmails = new Set();
const testJwtSecret = `jest-auth-${randomUUID()}`;
const previousJwtSecret = process.env.JWT_SECRET;
const previousJwtExpiresIn = process.env.JWT_EXPIRES_IN;
const publicUserFields = ["email", "id", "name", "role"];
const testPassword = "TestPassword123!";

async function signupAndTrackUser(payload) {
  createdUserEmails.add(payload.email.trim().toLowerCase());
  const response = await request(app).post("/api/auth/signup").send(payload);

  const userId = response.body?.user?.id;
  if (typeof userId === "string") {
    createdUserIds.add(userId);
  }

  return response;
}

function expectPublicUser(user) {
  expect(Object.keys(user).sort()).toEqual(publicUserFields);
  expect(user).not.toHaveProperty("passwordHash");
  expect(user).not.toHaveProperty("password_hash");
}

beforeAll(() => {
  assertLocalTestDatabase();
  process.env.JWT_SECRET = testJwtSecret;
  process.env.JWT_EXPIRES_IN = "1h";
});

afterAll(async () => {
  try {
    if (createdUserEmails.size > 0) {
      const users = await prisma.appUser.findMany({
        where: { email: { in: [...createdUserEmails] } },
        select: { id: true },
      });
      for (const user of users) {
        createdUserIds.add(user.id);
      }
    }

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
      restoreEnvironmentVariable("JWT_EXPIRES_IN", previousJwtExpiresIn);
    }
  }
});

describe("POST /api/auth/signup", () => {
  it("creates a fan account and returns only the token and public user fields", async () => {
    const email = uniqueTestEmail("signup-valid");
    const response = await signupAndTrackUser({
      name: "  Test Fan  ",
      email: ` ${email} `,
      password: testPassword,
    });

    expect(response.status).toBe(201);
    expect(Object.keys(response.body).sort()).toEqual(["token", "user"]);
    expect(typeof response.body.token).toBe("string");
    expectPublicUser(response.body.user);
    expect(response.body.user).toMatchObject({
      name: "Test Fan",
      email,
      role: "fan",
    });

    const tokenPayload = jwt.verify(response.body.token, testJwtSecret);
    expect(tokenPayload.sub).toBe(response.body.user.id);
  });

  it("does not grant admin when the request supplies role admin", async () => {
    const email = uniqueTestEmail("signup-role");
    const response = await signupAndTrackUser({
      name: "Role Test",
      email,
      password: testPassword,
      role: "admin",
    });

    expect(response.status).toBe(201);
    expect(response.body.user.role).toBe("fan");

    const storedUser = await prisma.appUser.findUnique({
      where: { id: response.body.user.id },
      select: { role: true },
    });
    expect(storedUser.role).toBe("fan");
  });

  it("returns 409 for a duplicate email", async () => {
    const email = uniqueTestEmail("signup-duplicate");
    const first = await signupAndTrackUser({
      name: "Duplicate Test",
      email,
      password: testPassword,
    });
    expect(first.status).toBe(201);

    const duplicate = await request(app).post("/api/auth/signup").send({
      name: "Duplicate Test",
      email,
      password: testPassword,
    });

    expect(duplicate.status).toBe(409);
  });

  it("returns 409 for a case-insensitive duplicate email", async () => {
    const email = uniqueTestEmail("signup-case-duplicate");
    const first = await signupAndTrackUser({
      name: "Case Duplicate Test",
      email,
      password: testPassword,
    });
    expect(first.status).toBe(201);

    const duplicate = await request(app).post("/api/auth/signup").send({
      name: "Case Duplicate Test",
      email: ` ${email.toUpperCase()} `,
      password: testPassword,
    });

    expect(duplicate.status).toBe(409);
  });

  it.each([
    ["blank name", { name: "  ", email: uniqueTestEmail("invalid-name"), password: testPassword }],
    ["invalid email", { name: "Test", email: "not-an-email", password: testPassword }],
    ["short password", { name: "Test", email: uniqueTestEmail("invalid-password"), password: "short" }],
  ])("returns 400 for %s", async (_caseName, payload) => {
    const response = await request(app).post("/api/auth/signup").send(payload);
    expect(response.status).toBe(400);
  });

  it("returns 400 when the UTF-8 password exceeds bcrypt's 72-byte limit", async () => {
    const response = await request(app).post("/api/auth/signup").send({
      name: "Test",
      email: uniqueTestEmail("oversized-password"),
      password: "😀".repeat(19),
    });

    expect(response.status).toBe(400);
  });
});

describe("POST /api/auth/login", () => {
  it("accepts normalized email and returns only public user fields", async () => {
    const email = uniqueTestEmail("login-valid");
    const signup = await signupAndTrackUser({
      name: "Login Test",
      email: ` ${email.toUpperCase()} `,
      password: testPassword,
    });
    expect(signup.status).toBe(201);
    expect(signup.body.user.email).toBe(email);

    const response = await request(app).post("/api/auth/login").send({
      email: ` ${email.toUpperCase()} `,
      password: testPassword,
    });

    expect(response.status).toBe(200);
    expect(Object.keys(response.body).sort()).toEqual(["token", "user"]);
    expect(typeof response.body.token).toBe("string");
    expectPublicUser(response.body.user);
    expect(response.body.user).toMatchObject({
      id: signup.body.user.id,
      name: "Login Test",
      email,
      role: "fan",
    });
  });

  it("returns the same generic 401 response for incorrect passwords and unknown emails", async () => {
    const email = uniqueTestEmail("login-failure");
    const signup = await signupAndTrackUser({
      name: "Login Failure Test",
      email,
      password: testPassword,
    });
    expect(signup.status).toBe(201);

    const incorrectPassword = await request(app)
      .post("/api/auth/login")
      .send({ email, password: "IncorrectPassword123!" });
    const unknownEmail = await request(app)
      .post("/api/auth/login")
      .send({
        email: uniqueTestEmail("login-unknown"),
        password: testPassword,
      });

    expect(incorrectPassword.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    expect(incorrectPassword.body).toEqual(unknownEmail.body);
    expect(incorrectPassword.body).toEqual({
      success: false,
      message: "Invalid email or password",
    });
  });
});
