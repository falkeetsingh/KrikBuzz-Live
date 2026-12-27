import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { startServer } from "../../src/server.js";

const controllers = new Set();
const logger = { error: jest.fn(), log: jest.fn() };
const recoveredMatch = {
  state: "active",
  match: { id: "11111111-1111-4111-8111-111111111111" },
};

afterEach(async () => {
  for (const controller of controllers) {
    await controller.shutdown();
  }
  controllers.clear();
  jest.clearAllMocks();
});

describe("HTTP and Socket.IO server lifecycle", () => {
  it("recovers before attaching Socket.IO, then starts the simulator before listening", async () => {
    const order = [];
    const database = { $disconnect: jest.fn(async () => order.push("database")) };
    const socket = {
      io: { path: "/ws" },
      close: jest.fn(async () => order.push("socket")),
    };
    const controller = await startServer({
      port: 0,
      client: database,
      logger,
      recoverDemoMatch: jest.fn(async () => {
        order.push("recovery");
        return recoveredMatch;
      }),
      createSocketServer: jest.fn(() => {
        order.push("socket-attach");
        return socket;
      }),
      startDemoSimulator: jest.fn(async () => {
        order.push("simulator");
        return () => order.push("simulator-stop");
      }),
    });
    controllers.add(controller);

    expect(controller.httpServer.listening).toBe(true);
    expect(order).toEqual(["recovery", "socket-attach", "simulator"]);
    expect(controller.io.path).toBe("/ws");

    await controller.shutdown();
    expect(order).toEqual([
      "recovery",
      "socket-attach",
      "simulator",
      "simulator-stop",
      "socket",
      "database",
    ]);
    expect(controller.httpServer.listening).toBe(false);
  });

  it("transitions a completed recovered match before initializing the feed", async () => {
    let recoveries = 0;
    const recovery = jest.fn(async () => {
      recoveries += 1;
      return recoveries === 1
        ? { state: "completed" }
        : recoveredMatch;
    });
    const transition = jest.fn(async () => {});
    const controller = await startServer({
      port: 0,
      client: { $disconnect: jest.fn(async () => {}) },
      logger,
      recoverDemoMatch: recovery,
      transitionDemoMatch: transition,
      createSocketServer: () => ({
        io: {},
        close: async () => {},
      }),
      startCommentaryProcessor: async () => ({ stop: async () => {} }),
      startDemoSimulator: async () => () => {},
    });
    controllers.add(controller);

    expect(recovery).toHaveBeenCalledTimes(2);
    expect(transition).toHaveBeenCalledTimes(1);
  });

  it("cleans up Socket.IO and the database when simulator startup fails", async () => {
    const socket = { io: {}, close: jest.fn(async () => {}) };
    const database = { $disconnect: jest.fn(async () => {}) };

    await expect(
      startServer({
        port: 0,
        client: database,
        logger,
        recoverDemoMatch: async () => recoveredMatch,
        createSocketServer: () => socket,
        startCommentaryProcessor: async () => ({ stop: async () => {} }),
        startDemoSimulator: async () => {
          throw new Error("simulator initialization failed");
        },
      }),
    ).rejects.toThrow("simulator initialization failed");

    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(database.$disconnect).toHaveBeenCalledTimes(1);
  });

  it("executes shutdown only once when requested concurrently", async () => {
    const stop = jest.fn();
    const close = jest.fn(async () => {});
    const disconnect = jest.fn(async () => {});
    const controller = await startServer({
      port: 0,
      client: { $disconnect: disconnect },
      logger,
      recoverDemoMatch: async () => recoveredMatch,
      createSocketServer: () => ({ io: {}, close }),
      startCommentaryProcessor: async () => ({ stop: async () => {} }),
      startDemoSimulator: async () => stop,
    });
    controllers.add(controller);

    await Promise.all([controller.shutdown(), controller.shutdown()]);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
