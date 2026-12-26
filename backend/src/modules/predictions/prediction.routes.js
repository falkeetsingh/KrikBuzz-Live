import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware.js";
import { requireRole } from "../../middleware/role.middleware.js";
import {
  createPrediction,
  readLeaderboard,
  readMyPrediction,
} from "./prediction.controller.js";

const router = Router();

router.get("/:id/predictions/me", authenticate, readMyPrediction);
router.post(
  "/:id/predictions",
  authenticate,
  requireRole("fan"),
  createPrediction,
);
router.get("/:id/leaderboard", authenticate, readLeaderboard);

export default router;
