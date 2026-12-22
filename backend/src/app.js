import cors from "cors";
import express from "express";
import { errorHandler } from "./middleware/error.middleware.js";
import authRoutes from "./modules/auth/auth.routes.js";

const app = express();

//CORS middleware
app.use(
  cors({
    origin: "http://localhost:5173",
  }),
);

//JSON middleware
app.use(express.json());

//API routes
app.get("/api/health", (req, res) => {
  res.json({ status: "ok" });
});

app.use("/api/auth", authRoutes);

//Error handling middleware
app.use(errorHandler);

export default app;