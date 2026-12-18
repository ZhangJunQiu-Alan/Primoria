import assert from "node:assert/strict";
import { once } from "node:events";
import { connect } from "node:net";
import { test } from "node:test";
import { startScriptedOpenAIServer } from "./helpers/scripted-openai-server.mjs";

test("scripted model teardown closes unfinished client connections", { timeout: 5_000 }, async () => {
  const server = await startScriptedOpenAIServer();
  const url = new URL(server.baseUrl);
  const socket = connect({ host: url.hostname, port: Number(url.port) });
  // The server may end the connection with a reset: that closes it too.
  socket.on("error", () => {});
  try {
    await once(socket, "connect");
    // Not events.once: it rejects on the reset's "error" before "close".
    const closed = new Promise((resolve) => socket.once("close", resolve));
    await server.close();
    await closed;
    assert.equal(socket.destroyed, true);
  } finally {
    socket.destroy();
    await server.close();
  }
});
