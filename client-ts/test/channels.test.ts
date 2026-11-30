import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { GladeClient } from "../src/client.ts";
import { decode, encode } from "../src/taut/codec.ts";
import { loadSchema } from "../src/taut/schema.ts";

const schema = loadSchema(JSON.parse(readFileSync(new URL("../../../taut/corpus/glade.ir.json", import.meta.url), "utf8")));

class TestSocket {
  static OPEN = 1;
  static last: TestSocket;
  readyState = 0;
  sent: Uint8Array[] = [];
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (ev: { data: ArrayBuffer }) => void;
  constructor() { TestSocket.last = this; }
  open() { this.readyState = TestSocket.OPEN; this.onopen?.(); }
  send(bytes: Uint8Array) { this.sent.push(bytes); }
  close() { this.readyState = 3; this.onclose?.(); }
  receive(tag: number, name: string, value: Record<string, unknown>) {
    const payload = encode(schema, name, value);
    this.onmessage?.({ data: Uint8Array.of(tag, ...payload).buffer });
  }
}

function mockSocket(t: { after(cleanup: () => void): void }) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
  Object.defineProperty(globalThis, "WebSocket", { value: TestSocket, configurable: true });
  t.after(() => Object.defineProperty(globalThis, "WebSocket", previous));
}

test("channel API carries the existing CBOR frames and reports connection end", async t => {
  mockSocket(t);
  const client = new GladeClient(schema, "test");
  const notices: unknown[] = [];
  const off = client.onChannel(event => notices.push(event));
  client.onSessionEnd(() => notices.push("ended"));
  client.onDrop(() => notices.push("dropped"));
  assert.throws(() => client.openChannel({ share: "s", gladeId: "g", channel: "a" }), /not connected/);

  const connected = client.connect("ws://127.0.0.1:1");
  const socket = TestSocket.last;
  socket.open();
  await connected;
  const route = { share: "s", gladeId: "g", channel: "a" };
  const bytes = Uint8Array.of(1, 2, 255);
  client.openChannel({ ...route, key: Uint8Array.of(7) });
  client.sendChannelData("a", bytes);
  client.closeChannel("a");

  const [opened, data, closed] = socket.sent;
  assert.deepEqual([...socket.sent.map(frame => frame[0])], [8, 9, 10]);
  assert.deepEqual(decode(schema, "ChannelOpen", opened.slice(1)), {
    share: "s", glade_id: "g", channel: "a", key: Uint8Array.of(7),
  });
  assert.deepEqual(decode(schema, "ChannelData", data.slice(1)), { channel: "a", data: bytes });
  assert.deepEqual(decode(schema, "ChannelClose", closed.slice(1)), { channel: "a", reason: null });
  socket.receive(8, "ChannelOpen", { share: "s", glade_id: "g", channel: "a", key: null });
  socket.receive(8, "ChannelOpen", { share: "s", glade_id: "g", channel: "a", key: "wrong" });
  socket.receive(9, "ChannelData", { channel: "a" });
  socket.receive(9, "ChannelData", { channel: "a", data: "wrong" });
  socket.receive(10, "ChannelClose", { channel: 42 });
  socket.receive(10, "ChannelClose", { channel: "a", reason: 42 });
  socket.receive(9, "ChannelData", { channel: "a", data: bytes });
  socket.receive(10, "ChannelClose", { channel: "a", reason: "finished" });
  assert.deepEqual(notices, [
    { type: "open", ...route },
    { type: "data", channel: "a", data: bytes },
    { type: "close", channel: "a", reason: "finished" },
  ]);
  off();
  socket.receive(9, "ChannelData", { channel: "a", data: bytes });
  client.close();
  socket.receive(9, "ChannelData", { channel: "a", data: bytes });
  socket.close();
  assert.deepEqual(notices.slice(3), ["ended"]);
});

test("stale socket events do not enter a replacement connection", async t => {
  mockSocket(t);
  const client = new GladeClient(schema, "test");
  const first = client.connect("ws://127.0.0.1:1");
  const old = TestSocket.last;
  await assert.rejects(client.connect("ws://127.0.0.1:1"), /already active/);
  old.open();
  await first;
  const notices: unknown[] = [];
  client.onChannel(event => notices.push(event));
  client.onSessionEnd(() => notices.push("ended"));
  client.onDrop(() => notices.push("dropped"));

  const greeting = client.hello();
  const rejected = assert.rejects(greeting, /socket closed/);
  old.close();
  await rejected;
  const second = client.connect("ws://127.0.0.1:1");
  const current = TestSocket.last;
  current.open();
  await second;
  let welcomed = false;
  const welcome = { session: "test", protocol: 1, heads: [] };
  const ready = client.hello().then(() => { welcomed = true; });
  old.receive(1, "Welcome", welcome);
  await Promise.resolve();
  assert.equal(welcomed, false);
  current.receive(1, "Welcome", welcome);
  await ready;
  old.receive(9, "ChannelData", { channel: "channel", data: Uint8Array.of(1) });
  old.close();
  current.receive(10, "ChannelClose", { channel: "channel", reason: null });
  assert.deepEqual(notices, ["ended", "dropped", { type: "close", channel: "channel" }]);
  current.close();
  assert.deepEqual(notices.slice(3), ["ended", "dropped"]);
});

test("closing an opening socket settles connect and an oversized send stays local", async t => {
  mockSocket(t);
  const client = new GladeClient(schema, "test");
  const incomplete = assert.rejects(client.connect("ws://127.0.0.1:1"), /socket closed/);
  client.close();
  await incomplete;
  const connected = client.connect("ws://127.0.0.1:1");
  const socket = TestSocket.last;
  socket.open();
  await connected;
  const limit = 16 * 1024 * 1024;
  assert.throws(() => client.sendChannelData("oversized", new Uint8Array(limit)), /16 MiB/);
  assert.equal(socket.sent.length, 0);
  client.sendChannelData("another", Uint8Array.of(1));
  assert.equal(socket.sent.length, 1);
  client.close();
});
