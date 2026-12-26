import cors from "cors";
import express from "express";
import { isAllowedFrontendOrigin } from "./config/cors.js";
import prisma from "./config/database.js";
import { errorHandler } from "./middleware/error.middleware.js";
import aiRoutes from "./modules/ai/ai.routes.js";
import authRoutes from "./modules/auth/auth.routes.js";
import chatRoutes from "./modules/chat/chat.routes.js";
import matchRoutes from "./modules/matches/match.routes.js";
import predictionRoutes from "./modules/predictions/prediction.routes.js";

const app = express();

//CORS middleware
app.use(
  cors({
    origin(origin, callback) {
      if (isAllowedFrontendOrigin(origin)) {
        return callback(null, true);
      }
      return callback(
        Object.assign(new Error("Origin is not allowed"), { statusCode: 403 }),
      );
    },
  }),
);

//JSON middleware
app.use(express.json());

//API routes
app.get("/api/health", (req, res) => {
  res.json({ status: "ok" });
});

app.get("/api/ready", async (req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return res.json({ status: "ready", database: "ok" });
  } catch {
    return res.status(503).json({ status: "not_ready", database: "unavailable" });
  }
});

app.use("/api/auth", authRoutes);
app.use("/api/matches", matchRoutes);
app.use("/api/matches", predictionRoutes);
app.use("/api/matches", chatRoutes);
app.use("/api/matches", aiRoutes);

//Error handling middleware
app.use(errorHandler);

export default app;