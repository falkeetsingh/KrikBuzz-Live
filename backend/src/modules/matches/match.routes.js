import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware.js";
import { requireRole } from "../../middleware/role.middleware.js";
import {
  readMatchBalls,
  readMatches,
  simulateMatchDelivery,
} from "./match.controller.js";

const router = Router();

router.get("/", readMatches);
router.get("/:id/balls", readMatchBalls);
router.post(
  "/:id/simulate",
  authenticate,
  requireRole("admin"),
  simulateMatchDelivery,
);

export default router;
