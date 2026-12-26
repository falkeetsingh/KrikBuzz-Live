import { afterEach, describe, expect, it } from "@jest/globals";
import { createServer } from "node:http";
import { Server } from "socket.io";
import { createLiveFeed } from "../../../frontend/src/services/live-feed.js";

const testServers = new Set();
const activeFeeds = new Set();

async function createSocketFixture(onConnection) {
  const httpServer = createServer();
  const io = new Server(httpServer, { path: "/ws" });
  io.on("connection", onConnection);
  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", resolve);
  });
  const fixture = {
    io,
    url: `http://127.0.0.1:${httpServer.address().port}`,
    close: () => new Promise((resolve) => io.close(resolve)),
  };
  testServers.add(fixture);
  return fixture;
}

function createStorage() {
  const values = new Map();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
}

function makeEvent(type, seq, overrides = {}) {
  return {
    type,
    seq,
    matchId: "demo",
    actualMatchId: "11111111-1111-4111-8111-111111111111",
    ...(type === "ball"
      ? { ball: { id: `ball-${seq}`, matchSeq: seq, demoFeedSeq: seq } }
      : {
          ballId: `ball-${overrides.ballSeq ?? seq}`,
          ballSeq: overrides.ballSeq ?? seq,
          commentary: `commentary-${seq}`,
        }),
    ...overrides,
  };
}

function createClient(url, storage, token = () => "test-token") {
  const applied = [];
  const feed = createLiveFeed({
    url,
    token,
    matchId: "demo",
    storage,
    transports: ["websocket"],
  });
  feed.subscribe((event) => applied.push(event));
  activeFeeds.add(feed);
  return { feed, applied };
}

async function waitFor(predicate, timeoutMs = 4_000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("Timed out waiting for live-feed client");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(async () => {
  for (const feed of activeFeeds) {
    feed.close();
  }
  activeFeeds.clear();
  const servers = [...testServers];
  testServers.clear();
  await Promise.all(servers.map(({ close }) => close()));
});

describe("frontend live-feed client", () => {
  it("applies duplicate balls once and persists only the applied cursor", async () => {
    let acknowledgements = 0;
    const fixture = await createSocketFixture((socket) => {
      const ball = makeEvent("ball", 1);
      socket.timeout(2_000).emit("feed:event", ball, () => {
        acknowledgements += 1;
        socket.emit("feed:event", ball, () => {
          acknowledgements += 1;
        });
      });
    });
    const storage = createStorage();
    const client = createClient(fixture.url, storage);

    client.feed.connect();
    await waitFor(() => acknowledgements === 2);
    expect(client.applied).toHaveLength(1);
    expect(client.feed.getCursors().ball).toBe(1);
    expect(storage.values.get("krikbuzz-live:demo:ball")).toBe("1");
    client.feed.close();
  });

  it("requests replay after a sequence gap and applies the recovered order", async () => {
    const fixture = await createSocketFixture((socket) => {
      let replaySent = false;
      socket.emit("feed:event", makeEvent("ball", 2), () => {});
      socket.on("feed:sync", () => {
        if (replaySent) {
          return;
        }
        replaySent = true;
        socket.emit("feed:event", makeEvent("ball", 1), () => {});
        socket.emit("feed:event", makeEvent("ball", 2), () => {});
      });
    });
    const client = createClient(fixture.url, createStorage());

    client.feed.connect();
    await waitFor(() => client.feed.getCursors().ball === 2);
    expect(client.applied.map(({ seq }) => seq)).toEqual([1, 2]);
    client.feed.close();
  });

  it("buffers commentary until its associated ball has been applied", async () => {
    const fixture = await createSocketFixture((socket) => {
      let replaySent = false;
      socket.emit(
        "feed:event",
        makeEvent("commentary", 1, { ballSeq: 2 }),
        () => {},
      );
      socket.on("feed:sync", () => {
        if (replaySent) {
          return;
        }
        replaySent = true;
        socket.emit("feed:event", makeEvent("ball", 1), () => {});
        socket.emit("feed:event", makeEvent("ball", 2), () => {});
        socket.emit(
          "feed:event",
          makeEvent("commentary", 1, { ballSeq: 2 }),
          () => {},
        );
      });
    });
    const client = createClient(fixture.url, createStorage());

    client.feed.connect();
    await waitFor(() => client.feed.getCursors().commentary === 1);
    expect(client.applied.map(({ type, seq }) => [type, seq])).toEqual([
      ["ball", 1],
      ["ball", 2],
      ["commentary", 1],
    ]);
    client.feed.close();
  });

  it(
    "refreshes handshake token and independent cursors before automatic reconnect",
    async () => {
      const handshakes = [];
      let tokenValue = "initial-token";
      const fixture = await createSocketFixture((socket) => {
        handshakes.push({
          since: socket.handshake.query.since,
          commentarySince: socket.handshake.query.commentarySince,
          token: socket.handshake.auth.token,
        });
        const seq = handshakes.length;
        if (seq === 1) {
          socket.timeout(3_000).emit("feed:event", makeEvent("ball", 1), (error) => {
            if (error) {
              return;
            }
            socket.timeout(3_000).emit(
              "feed:event",
              makeEvent("commentary", 1, { ballSeq: 1 }),
              (commentaryError) => {
                if (!commentaryError) {
                  tokenValue = "refreshed-token";
                  socket.conn.close();
                }
              },
            );
          });
        } else {
          socket.timeout(3_000).emit(
            "feed:event",
            makeEvent("ball", 2),
            () => {},
          );
        }
      });
      const client = createClient(
        fixture.url,
        createStorage(),
        () => tokenValue,
      );

      client.feed.connect();
      await waitFor(
        () =>
          handshakes.length >= 2 &&
          client.feed.getCursors().ball === 2 &&
          client.feed.getCursors().commentary === 1,
        12_000,
      );
      expect(handshakes.slice(0, 2)).toEqual([
        { since: "0", commentarySince: "0", token: "initial-token" },
        { since: "1", commentarySince: "1", token: "refreshed-token" },
      ]);
      expect(client.applied.map(({ type, seq }) => [type, seq])).toEqual([
        ["ball", 1],
        ["commentary", 1],
        ["ball", 2],
      ]);
      client.feed.close();
    },
    15_000,
  );

  it("keeps applying and acknowledging events in memory when localStorage.setItem throws", async () => {
    const acks = [];
    const fixture = await createSocketFixture((socket) => {
      socket.emit("feed:event", makeEvent("ball", 1), (ack) => {
        acks.push(ack);
      });
    });
    const throwingStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    const client = createClient(fixture.url, throwingStorage);

    client.feed.connect();
    await waitFor(() => acks.length === 1);
    expect(acks[0]).toEqual({ type: "ball", seq: 1 });
    expect(client.feed.getCursors().ball).toBe(1);
    expect(client.applied).toHaveLength(1);
    client.feed.close();
  });

  it("buffers out-of-order commentary without sending an error ack and acks once after its ball arrives", async () => {
    const commentaryAcks = [];
    const fixture = await createSocketFixture((socket) => {
      let sent = false;
      socket.emit(
        "feed:event",
        makeEvent("commentary", 1, { ballSeq: 1 }),
        (ack) => {
          commentaryAcks.push(ack);
        },
      );
      socket.on("feed:sync", () => {
        if (sent) {
          return;
        }
        sent = true;
        socket.emit("feed:event", makeEvent("ball", 1), () => {});
      });
    });
    const client = createClient(fixture.url, createStorage());

    client.feed.connect();
    await waitFor(() => commentaryAcks.length === 1 && client.feed.getCursors().commentary === 1);
    expect(commentaryAcks).toEqual([{ type: "commentary", seq: 1 }]);
    expect(client.applied.map(({ type, seq }) => [type, seq])).toEqual([
      ["ball", 1],
      ["commentary", 1],
    ]);
    client.feed.close();
  });
});
