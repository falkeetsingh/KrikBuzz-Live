import { createServer } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import app from "./app.js";
import prisma from "./config/database.js";
import { startCommentaryProcessor as startDefaultCommentaryProcessor } from "./modules/ai-commentary/commentary-processor.service.js";
import { recoverDemoMatch } from "./modules/matches/demo-recovery.service.js";
import { transitionDemoMatch } from "./modules/matches/demo-match.service.js";
import { startDemoSimulator } from "./modules/matches/demo-simulator.service.js";
import { createSocketServer } from "./modules/realtime/socket.server.js";

export async function startServer(options = {}) {
  const port = options.port ?? process.env.PORT ?? 5000;
  const logger = options.logger ?? console;
  const client = options.client ?? prisma;
  const recover = options.recoverDemoMatch ?? recoverDemoMatch;
  const transition = options.transitionDemoMatch ?? transitionDemoMatch;
  const startSimulator = options.startDemoSimulator ?? startDemoSimulator;
  const startCommentary =
    options.startCommentaryProcessor ?? startDefaultCommentaryProcessor;
  const attachSocketServer = options.createSocketServer ?? createSocketServer;
  const httpServer = createServer(app);
  let realtime = null;
  let commentaryProcessor = null;
  let stopSimulator = null;
  let simulatorStopped = false;
  let shutdownPromise = null;

  function stopSimulatorOnce() {
    if (simulatorStopped) {
      return;
    }
    simulatorStopped = true;
    stopSimulator?.();
  }

  async function shutdown() {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    shutdownPromise = (async () => {
      const cleanupErrors = [];
      try {
        stopSimulatorOnce();
      } catch (error) {
        cleanupErrors.push(error);
      }
      if (commentaryProcessor) {
        try {
          await commentaryProcessor.stop();
        } catch (error) {
          cleanupErrors.push(error);
        }
        commentaryProcessor = null;
      }
      if (realtime) {
        try {
          await realtime.close();
        } catch (error) {
          cleanupErrors.push(error);
        }
        realtime = null;
      }
      if (httpServer.listening) {
        try {
          await new Promise((resolveClose, rejectClose) => {
            httpServer.close((error) =>
              error ? rejectClose(error) : resolveClose(),
            );
          });
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      try {
        await client.$disconnect();
      } catch (error) {
        cleanupErrors.push(error);
      }
      if (cleanupErrors.length > 0) {
        throw new AggregateError(cleanupErrors, "Server shutdown was incomplete");
      }
    })();
    return shutdownPromise;
  }

  try {
    let recovery = await recover();
    if (recovery.state === "completed") {
      await transition();
      recovery = await recover();
    }
    if (recovery.state !== "active") {
      throw new Error(
        `Demo match recovery returned unexpected state: ${recovery.state}`,
      );
    }

    realtime = attachSocketServer(httpServer);
    commentaryProcessor = await startCommentary({ logger });
    stopSimulator = await startSimulator(recovery);
    httpServer.once("close", stopSimulatorOnce);

    await new Promise((resolveListen, rejectListen) => {
      const onError = (error) => {
        httpServer.off("listening", onListening);
        rejectListen(error);
      };
      const onListening = () => {
        httpServer.off("error", onError);
        resolveListen();
      };
      httpServer.once("error", onError);
      httpServer.once("listening", onListening);
      httpServer.listen(port);
    });

    logger.log(
      `KrikBuzz Live server listening on port ${httpServer.address().port}; active demo match ${recovery.match.id}`,
    );
    return {
      httpServer,
      io: realtime.io,
      recovery,
      shutdown,
    };
  } catch (error) {
    logger.error("KrikBuzz Live startup failed:", error);
    try {
      await shutdown();
    } catch (cleanupError) {
      logger.error("KrikBuzz Live startup cleanup failed:", cleanupError);
    }
    throw error;
  }
}

async function runFromCommandLine() {
  let runningServer;
  try {
    runningServer = await startServer();
  } catch {
    process.exitCode = 1;
    return;
  }

  let shutdownPromise;
  const handleSignal = (signal) => {
    if (!shutdownPromise) {
      shutdownPromise = runningServer.shutdown().catch((error) => {
        console.error(`KrikBuzz Live ${signal} shutdown failed:`, error);
        process.exitCode = 1;
      });
    }
  };
  process.once("SIGINT", () => handleSignal("SIGINT"));
  process.once("SIGTERM", () => handleSignal("SIGTERM"));
}

const invokedPath = process.argv[1]
  ? pathToFileURL(resolve(process.argv[1])).href
  : null;
if (invokedPath === import.meta.url) {
  await runFromCommandLine();
}
