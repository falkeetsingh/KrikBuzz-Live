import cors from "cors";
import express from "express";
import { errorHandler } from "./middleware/error.middleware.js";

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


//Error handling middleware
app.use(errorHandler);

export default app;