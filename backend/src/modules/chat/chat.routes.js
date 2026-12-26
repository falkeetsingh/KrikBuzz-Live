import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware.js";
import { requireRole } from "../../middleware/role.middleware.js";
import {
  postChatMessage,
  readChatMessages,
} from "./chat.controller.js";

const router = Router();

router.post(
  "/:id/chat",
  authenticate,
  requireRole("fan"),
  postChatMessage,
);
router.get("/:id/chat", authenticate, readChatMessages);

export default router;
