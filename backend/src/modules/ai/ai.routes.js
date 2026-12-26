import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware.js";
import { askMatch, readMatchCommentary } from "./ai.controller.js";

const router = Router();

router.get("/:id/commentary", authenticate, readMatchCommentary);
router.post("/:id/ask", authenticate, askMatch);

export default router;
