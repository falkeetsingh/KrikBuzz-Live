import { describe, expect, it } from "@jest/globals";
import express from "express";
import request from "supertest";
import { errorHandler } from "../../src/middleware/error.middleware.js";
import { requireRole } from "../../src/middleware/role.middleware.js";

function createRoleTestApp(user) {
  const app = express();
  app.use(express.json());
  app.post(
    "/protected",
    (req, res, next) => {
      if (user) {
        req.user = user;
      }
      next();
    },
    requireRole("admin"),
    (req, res) => res.sendStatus(204),
  );
  app.post(
    "/multi-role",
    (req, res, next) => {
      if (user) {
        req.user = user;
      }
      next();
    },
    requireRole("admin", "fan"),
    (req, res) => res.sendStatus(204),
  );
  app.use(errorHandler);
  return app;
}

describe("requireRole middleware", () => {
  it("returns 401 when req.user is missing", async () => {
    const response = await request(createRoleTestApp(null)).post("/protected");
    expect(response.status).toBe(401);
  });

  it("returns 403 when a fan accesses an admin-only route", async () => {
    const response = await request(
      createRoleTestApp({ id: "fan-id", role: "fan" }),
    ).post("/protected");
    expect(response.status).toBe(403);
  });

  it("allows an admin to access an admin-only route", async () => {
    const response = await request(
      createRoleTestApp({ id: "admin-id", role: "admin" }),
    ).post("/protected");
    expect(response.status).toBe(204);
  });

  it("allows any one of multiple configured roles", async () => {
    const response = await request(
      createRoleTestApp({ id: "fan-id", role: "fan" }),
    ).post("/multi-role");
    expect(response.status).toBe(204);
  });

  it("uses req.user.role rather than request-body role or token claims", async () => {
    const response = await request(
      createRoleTestApp({ id: "fan-id", role: "fan" }),
    )
      .post("/protected")
      .set("Authorization", "Bearer an-unverified-admin-token")
      .send({ role: "admin" });

    expect(response.status).toBe(403);
  });
});
