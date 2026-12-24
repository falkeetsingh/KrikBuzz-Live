import { createServer } from "node:http";
import app from "./app.js";
import { recoverDemoMatch } from "./modules/matches/demo-recovery.service.js";
import { transitionDemoMatch } from "./modules/matches/demo-match.service.js";
import { startDemoSimulator } from "./modules/matches/demo-simulator.service.js";

const port = process.env.PORT || 5000;
const server = createServer(app);

async function bootstrap() {
  try {
    let recovery = await recoverDemoMatch();

    if (recovery.state === "completed") {
      await transitionDemoMatch();
      recovery = await recoverDemoMatch();
    }

    if (recovery.state !== "active") {
      throw new Error(
        `Demo match recovery returned unexpected state: ${recovery.state}`,
      );
    }

    const stopSimulator = await startDemoSimulator(recovery);
    server.once("close", stopSimulator);

    server.listen(port, () => {
      console.log(
        `KrikBuzz Live server listening on port ${port}; active demo match ${recovery.match.id}`,
      );
    });
  } catch (error) {
    console.error("KrikBuzz Live startup failed:", error);
    process.exit(1);
  }
}

await bootstrap();