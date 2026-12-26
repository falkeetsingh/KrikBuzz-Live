import { afterEach, describe, expect, it } from "@jest/globals";
import { createServer } from "node:http";
import { Server } from "socket.io";
import { createLiveFeed } from "../../../frontend/src/services/live-feed.js";

const servers = new Set();
const feeds = new Set();

function createStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
}

async function waitFor(predicate, timeoutMs = 3_000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("Timed out waiting for chat event");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(async () => {
  for (const feed of feeds) {
    feed.close();
  }
  feeds.clear();
  for (const server of servers) {
    await new Promise((resolve) => server.close(resolve));
  }
  servers.clear();
});

describe("createLiveFeed subscribeChat", () => {
  it("delivers chat:message independently without touching ball or commentary cursors", async () => {
    const httpServer = createServer();
    const io = new Server(httpServer, { path: "/ws" });
    servers.add(io);

    let serverSocket;
    io.on("connection", (socket) => {
      serverSocket = socket;
    });

    await new Promise((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(0, "127.0.0.1", resolve);
    });

    const url = `http://127.0.0.1:${httpServer.address().port}`;
    const feedEvents = [];
    const chatEvents = [];
    const feed = createLiveFeed({
      url,
      token: "test-token",
      matchId: "demo",
      storage: createStorage(),
      transports: ["websocket"],
    });
    feeds.add(feed);

    feed.subscribe((event) => feedEvents.push(event));
    const unsubscribeChat = feed.subscribeChat((event) => chatEvents.push(event));
    feed.connect();

    await waitFor(() => Boolean(serverSocket));

    const payload = {
      type: "chat",
      id: "22222222-2222-4222-8222-222222222222",
      matchId: "11111111-1111-4111-8111-111111111111",
      userId: "33333333-3333-4333-8333-333333333333",
      userName: "Fan One",
      text: "Great match!",
      createdAt: "2026-12-26T18:00:00.000Z",
      demoFeedId: "demo",
    };
    serverSocket.emit("chat:message", payload);

    await waitFor(() => chatEvents.length === 1);
    expect(chatEvents[0]).toEqual(payload);
    expect(feedEvents).toHaveLength(0);
    expect(feed.getCursors()).toEqual({ ball: 0, commentary: 0 });

    unsubscribeChat();
    serverSocket.emit("chat:message", { ...payload, id: "44444444-4444-4444-8444-444444444444" });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(chatEvents).toHaveLength(1);
  });
});
