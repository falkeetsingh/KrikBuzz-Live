import { Router } from "express";
import { readMatchBalls, readMatches } from "./match.controller.js";

const router = Router();

router.get("/", readMatches);
router.get("/:id/balls", readMatchBalls);

export default router;
