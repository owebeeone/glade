// WS destination (P2.S4) — connects a Session to a glade node over a websocket
// using Node's built-in WebSocket. Frames are `[FrameType tag][CBOR body]`
// (the frozen wire). Inbound Ops fold into the session; Subscribe is acked by a
// Heads frame, and returns once the zone's replay is in; each op sent is
// answered by an Error frame naming it by hash (answers.ts), and a zone the
// node refuses after its ack is reported through onZoneRefused (F13). Carrier
// detail only — the convergence lives in the Session.

import { Session } from "./session.ts";
import * as codec from "./taut/codec.ts";
import type { SchemaIndex } from "./taut/schema.ts";
import { zoneKey, type Op } from "./store.ts";
import { requireOpShape } from "./shapes.ts";
import { decodeSwmrAction } from "./swmr.ts";
import { Answers, Replays, type OpOutcome, type SubscribeOutcome, type ZoneHeads, type ZoneRefusal } from "./answers.ts";
import { hex } from "./bytes.ts";
import { opHash } from "./hash.ts";

// The node's answers are part of the client API surface — re-export them.
export type { OpOutcome, SubscribeOutcome, ZoneRefusal } from "./answers.ts";

const TAG = {
  Hello: 0, Welcome: 1, Subscribe: 2, Unsubscribe: 3, Ops: 4, Heads: 5,
  ExchangeReq: 6, ExchangeRes: 7, ChannelOpen: 8, ChannelData: 9, ChannelClose: 10,
  Chunk: 11, Error: 12,
} as const;

const MSG_BY_TAG: Record<number, string> = {
  0: "Hello", 1: "Welcome", 2: "Subscribe", 3: "Unsubscribe", 4: "Ops", 5: "Heads",
  6: "ExchangeReq", 7: "ExchangeRes", 8: "ChannelOpen", 9: "ChannelData", 10: "ChannelClose",
  11: "Chunk", 12: "Error",
};

function frame(schema: SchemaIndex, tag: number, message: string, value: unknown): Uint8Array {
  const body = codec.encode(schema, message, value as never);
  const out = new Uint8Array(1 + body.length);
  out[0] = tag;
  out.set(body, 1);
  return out;
}

const MAX_CHANNEL_FRAME_BYTES = 16 * 1024 * 1024;
export interface ChannelRoute {
  share: string;
  gladeId: string;
  channel: string;
  key?: Uint8Array;
}
export type ChannelEvent =
  | ({ type: "open" } & ChannelRoute)
  | { type: "data"; channel: string; data: Uint8Array }
  | { type: "close"; channel: string; reason?: string };

function isChannelTag(tag: number): boolean {
  return tag === TAG.ChannelOpen || tag === TAG.ChannelData || tag === TAG.ChannelClose;
}

function channelEvent(tag: number, value: Record<string, unknown>): ChannelEvent | undefined {
  const { channel, share, glade_id: gladeId, key, data, reason } = value;
  if (typeof channel !== "string") return;
  if (tag === TAG.ChannelOpen && typeof share === "string" && typeof gladeId === "string"
      && (key == null || key instanceof Uint8Array)) {
    return { type: "open", share, gladeId, channel, ...(key != null && { key }) };
  }
  if (tag === TAG.ChannelData && data instanceof Uint8Array) return { type: "data", channel, data };
  if (tag === TAG.ChannelClose && (reason == null || typeof reason === "string")) {
    return { type: "close", channel, ...(reason != null && { reason }) };
  }
}

/** Every op must be one this client carries, before any of them is sent. */
function requireShippable(ops: Op[], operation: string): void {
  for (const op of ops) {
    const shape = requireOpShape(op.shape, operation);
    if (shape === "swmr") {
      decodeSwmrAction(op.payload);
    }
  }
}

/** An inbound directed request routed to this session as the attached provider —
 *  the wire `ExchangeReq` (tag 6), decoded. `corr` MUST be echoed 1:1 in the
 *  answer. Structurally the glial supplier kit's `ExchangeRequest`. */
export interface InboundExchangeReq {
  share: string;
  glade_id: string;
  corr: string;
  payload: Uint8Array;
}

/** The provider's answer to one request, shipped as a tag-7 `ExchangeRes` with
 *  `corr` preserved. Structurally the glial supplier kit's `ExchangeReply`. */
export interface OutboundExchangeRes {
  corr: string;
  ok: boolean;
  payload?: Uint8Array;
  error?: string;
}

export class GladeClient {
  readonly session: Session;
  private schema: SchemaIndex;
  private ws: WebSocket | null = null;
  private pendingConnect?: (error: Error) => void;
  private welcomeAcks: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];

  /** When set, inbound ops are handed here instead of applied to this client's
   *  own session — lets a grip-share binder own the session and folding. */
  onOps?: (ops: Op[]) => void;

  private exCorr = 0;
  private exWaiters = new Map<string, (r: { ok: boolean; payload?: Uint8Array; error?: string }) => void>();

  // Fan-out registries (GLP-0006 P0.S3 supplier seam): a supplier serving
  // several surfaces over one session needs many listeners, so these are Sets
  // returning an unsubscribe — unlike the single `onOps` field (kept for
  // grip-share/demo). The field owns folding when set; listeners are additive.
  private opsListeners = new Set<(ops: Op[]) => void>();
  private exReqHandlers = new Set<(req: InboundExchangeReq) => void>();
  private dropHandlers = new Set<() => void>();
  private channelListeners = new Set<(event: ChannelEvent) => void>();
  private sessionEndListeners = new Set<() => void>();

  // The node answers every op this client sends (GladeSubstrateV1 §6, R1):
  // the ops wait here by hash, and refusals and unplaced ops are told.
  private answers = new Answers();
  /** Subscribes, until each one's answer and replay are in (R5-R7). */
  private replays = new Replays();
  private refusedListeners = new Set<(outcome: OpOutcome) => void>();
  private unplacedListeners = new Set<(outcome: OpOutcome) => void>();
  private zoneRefusedListeners = new Set<(refusal: ZoneRefusal) => void>();
  /** Each zone's next resend of its unplaced ops (W5). */
  private resendTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(schema: SchemaIndex, origin: string, session?: Session) {
    this.schema = schema;
    this.session = session ?? new Session(schema, origin);
  }

  connect(url: string): Promise<void> {
    if (this.ws) return Promise.reject(new Error("glade client: socket already active"));
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
      this.ws = ws;
      this.pendingConnect = reject;
      ws.onopen = () => {
        if (this.ws !== ws) return;
        this.pendingConnect = undefined;
        resolve();
      };
      ws.onerror = () => {
        if (this.ws === ws) this.pendingConnect?.(new Error("websocket error"));
      };
      ws.onmessage = (ev: MessageEvent) => {
        if (this.ws === ws) this.onMessage(new Uint8Array(ev.data as ArrayBuffer));
      };
      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.ended();
        for (const h of [...this.dropHandlers]) h();
      };
    });
  }

  private onMessage(bytes: Uint8Array): void {
    const tag = bytes[0];
    let value: Record<string, unknown>;
    try {
      value = codec.decode(this.schema, MSG_BY_TAG[tag], bytes.slice(1)) as Record<string, unknown>;
    } catch (e) {
      if (isChannelTag(tag)) return;
      // It may have been an ack, so no waiting subscribe can be matched to
      // its answer any more.
      this.notTaken(e);
      return;
    }
    if (isChannelTag(tag)) {
      const event = channelEvent(tag, value);
      if (event) for (const h of [...this.channelListeners]) h(event);
    } else if (tag === TAG.Ops) {
      const ops = value.ops as Op[];
      // Reject the whole batch before session storage or consumer callbacks.
      try {
        for (const op of ops) {
          const shape = requireOpShape(op.shape, "receive");
          if (shape === "swmr") {
            decodeSwmrAction(op.payload);
          }
        }
      } catch (e) {
        this.notTaken(e, new Set(ops.map((op) => zoneKey(op.share, op.glade_id, op.key))));
        return;
      }
      // The `onOps` field keeps its exact contract (grip-share owns folding
      // when set; else the session folds). Op listeners are an additive
      // fan-out for suppliers serving shares — byte-for-byte for the field.
      try {
        if (this.onOps) {
          this.onOps(ops);
        } else {
          this.session.applyRemote(ops);
        }
        for (const h of [...this.opsListeners]) {
          h(ops);
        }
      } finally {
        // What the connection received counts toward its zones' replays (R7),
        // even if a consumer throws on it.
        for (const op of ops) {
          this.reach(op);
        }
      }
    } else if (tag === TAG.Heads) {
      // An accepted subscribe's ack names its zone, a refused one's none (R6).
      const streams = value.streams as ZoneHeads[];
      if (this.replays.ack(streams)) {
        this.caughtUp(streams[0].share, streams[0].glade_id, streams[0].key);
      }
    } else if (tag === TAG.Error) {
      // An op's status names it by hash (R1); an Error with no corr is a
      // refused subscribe's reason (R6), or else refuses zones after their
      // ack (F13).
      if (value.corr !== null) {
        this.onStatus(value.corr as string, value.code as string, value.message as string);
      } else {
        const said = [value.share, value.glade_id, value.code, value.message] as [string, string, string, string];
        if (!this.replays.reason(...said)) {
          this.zonesRefused(this.replays.refusedAfterAck(...said));
        }
      }
    } else if (tag === TAG.Welcome) {
      this.welcomeAcks.shift()?.resolve();
    } else if (tag === TAG.ExchangeReq) {
      // Inbound directed request: this session is the attached provider. The
      // node already routed it here (it decodes-and-drops without a handler),
      // so surface it to every registered provider handler, corr intact.
      const req: InboundExchangeReq = {
        share: value.share as string,
        glade_id: value.glade_id as string,
        corr: value.corr as string,
        payload: value.payload as Uint8Array,
      };
      for (const h of [...this.exReqHandlers]) { h(req); }
    } else if (tag === TAG.ExchangeRes) {
      this.exWaiters.get(value.corr as string)?.({
        ok: value.ok as boolean,
        payload: value.payload as Uint8Array | undefined,
        error: value.error as string | undefined,
      });
      this.exWaiters.delete(value.corr as string);
    }
  }

  /** Send the wire Hello, optionally BINDING this session to a principal
   *  (principals minimal, GLP-0006 P0.S7): the node auto-appends an unknown
   *  principal to dir.principals — identity as data, nothing enforced.
   *  Resolves on the node's Welcome. Entirely optional: sessions that never
   *  call it keep origin-as-identity, byte-for-byte the old behavior.
   *  `resume` advertises only the Session's validated retained chain heads.
   *  Hydrate the Session before calling; default Hello still announces no heads.
   *  This trims replay, not a promise that locally retained edits reached the
   *  server. Callers MUST reconcile acknowledged heads and resend missing tails.
   *  Subscribe.from remains unchanged (R8). */
  hello(principal?: string, options: { resume?: boolean } = {}): Promise<void> {
    this.requireOpen();
    const heads: ZoneHeads[] = [];
    if (options.resume) {
      const zones = new Map<string, { share: string; glade_id: string; key: Uint8Array; tips: Map<string, Op> }>();
      // Session only exposes operations accepted into its contiguous hash chains.
      for (const op of this.session.dump()) {
        const zone = zoneKey(op.share, op.glade_id, op.key);
        let entry = zones.get(zone);
        if (!entry) {
          entry = { share: op.share, glade_id: op.glade_id, key: op.key, tips: new Map() };
          zones.set(zone, entry);
        }
        const old = entry.tips.get(op.origin);
        if (!old || op.seq > old.seq) { entry.tips.set(op.origin, op); }
        this.replays.reach(op);
      }
      for (const zone of zones.values()) {
        heads.push({ share: zone.share, glade_id: zone.glade_id, key: zone.key,
          heads: [...zone.tips.values()].map(op => ({ origin: op.origin, seq: op.seq, hash: opHash(this.schema, op as never) })) });
      }
    }
    return new Promise((resolve, reject) => {
      this.send(frame(this.schema, TAG.Hello, "Hello", {
        session: this.session.origin, protocol: 1,
        principal: principal ?? null, capability: null, heads,
      }));
      this.welcomeAcks.push({ resolve, reject });
    });
  }

  /** Subscribe to a zone-surface (share, gladeId, key); resolves once the
   *  node's ack has come and the zone's replay is in (R7). A refused subscribe
   *  resolves too, as an empty zone. It rejects when no socket is open, or if
   *  the connection ends, or a frame cannot be taken, first. An absent/empty
   *  key is the commons zone. */
  async subscribe(share: string, gladeId: string, key?: Uint8Array): Promise<void> {
    await this.subscribeOutcome(share, gladeId, key);
  }

  /** `subscribe`, resolving with the node's answer as data: the ack's heads,
   *  with their hashes, once the replay is in (R5, R7), or the refusal and its
   *  reason (R6). */
  async subscribeOutcome(share: string, gladeId: string, key?: Uint8Array): Promise<SubscribeOutcome> {
    this.requireOpen();
    return new Promise((resolve, reject) => {
      this.replays.sent(share, gladeId, key ?? new Uint8Array(), resolve, reject);
      this.send(frame(this.schema, TAG.Subscribe, "Subscribe", {
        share, glade_id: gladeId, key: key && key.length ? key : null, from: null,
      }));
    });
  }

  /** Append a local op in a zone (default commons) and ship it to the node. */
  append(share: string, gladeId: string, shape: string, payload: Uint8Array, key?: Uint8Array): Op {
    const op = this.session.append(share, gladeId, shape, payload, key);
    this.ship([op]);
    return op;
  }

  /** Ship already-built ops to the node (the binder appends; the client carries). */
  sendOps(ops: Op[]): void {
    requireShippable(ops, "sendOps");
    this.ship(ops);
  }

  /** `append`, resolving with the node's answer as data (R1, R7). It fails at
   *  once, and appends nothing, when no socket is open. An op held behind one
   *  of its chain not placed resolves at once as not placed, with no answer
   *  from the node: it goes after that op (F6). */
  async appendOutcome(share: string, gladeId: string, shape: string, payload: Uint8Array, key?: Uint8Array): Promise<OpOutcome> {
    this.requireOpen();
    const op = this.session.append(share, gladeId, shape, payload, key);
    return new Promise((resolve) => this.ship([op], [resolve]));
  }

  /** `sendOps`, resolving with the node's answer to each op, in order (R1,
   *  R7), or at once as not placed for an op held behind one of its chain
   *  not placed (F6). It fails at once when no socket is open. */
  async sendOpsOutcome(ops: Op[]): Promise<OpOutcome[]> {
    this.requireOpen();
    requireShippable(ops, "sendOpsOutcome");
    const waiters: Array<(outcome: OpOutcome) => void> = [];
    const outcomes = ops.map((_, i) => new Promise<OpOutcome>((resolve) => {
      waiters[i] = resolve;
    }));
    this.ship(ops, waiters);
    return Promise.all(outcomes);
  }

  /** Report every refusal of an op this client sent; returns an unsubscribe.
   *  A session the client owns also drops the op and its chain's later ops,
   *  while a session a binder owns (the `onOps` field set) is only told. With
   *  no listener, a refusal goes to `console.warn`. */
  onRefused(handler: (outcome: OpOutcome) => void): () => void {
    this.refusedListeners.add(handler);
    return () => this.refusedListeners.delete(handler);
  }

  /** Report, once, each op the node could not place (W5): the client keeps
   *  it and its chain, and sends them again. An op held behind one, or
   *  refused as a gap past one, is reported too, as `unknown_share` (F6).
   *  Returns an unsubscribe. With no listener, it goes to `console.warn`. */
  onUnplaced(handler: (outcome: OpOutcome) => void): () => void {
    this.unplacedListeners.add(handler);
    return () => this.unplacedListeners.delete(handler);
  }

  /** Report each zone the node refused after its subscribe was acked (F13):
   *  an Error naming the zone and no op, as a forwarding node relays its
   *  claim holder's refusal of the read (F5), and the grant re-check pass
   *  sends. The node has ended the subscription: the zone is no longer
   *  `live`, no more of its ops come, and the session keeps what it holds of
   *  it. A subscribe of it still waiting for its replay resolves refused, and
   *  a later subscribe asks the node again. Returns an unsubscribe. With no
   *  listener, a refusal goes to `console.warn`. */
  onZoneRefused(handler: (refusal: ZoneRefusal) => void): () => void {
    this.zoneRefusedListeners.add(handler);
    return () => this.zoneRefusedListeners.delete(handler);
  }

  /** Whether this connection is subscribed to the zone: an ack named it, and
   *  the node has not refused it since (F13). No subscription outlives its
   *  connection. */
  live(share: string, gladeId: string, key?: Uint8Array): boolean {
    return this.replays.live(zoneKey(share, gladeId, key ?? new Uint8Array()));
  }

  /** Register an additional inbound-ops listener (fan-out); returns an
   *  unsubscribe. Complements the single `onOps` field: a supplier serving
   *  several surfaces over one session registers one listener per surface. */
  addOpsListener(handler: (ops: Op[]) => void): () => void {
    this.opsListeners.add(handler);
    return () => this.opsListeners.delete(handler);
  }

  /** Surface inbound directed requests (tag-6 `ExchangeReq`) to a provider
   *  handler; returns an unsubscribe. Pairs with {@link respondExchange} — this
   *  session is THE attached provider once it has Subscribed a declared exchange
   *  surface (`exchange.rs::attach_provider`). */
  onExchangeReq(handler: (req: InboundExchangeReq) => void): () => void {
    this.exReqHandlers.add(handler);
    return () => this.exReqHandlers.delete(handler);
  }

  /** Answer a directed request: ship a tag-7 `ExchangeRes`, `corr` preserved
   *  1:1 (the node relays it to the recorded requester). Failure is data —
   *  pass `ok:false` with an `error`, never hang. */
  respondExchange(res: OutboundExchangeRes): void {
    this.send(frame(this.schema, TAG.ExchangeRes, "ExchangeRes", {
      corr: res.corr,
      ok: res.ok,
      payload: res.payload ?? null,
      error: res.error ?? null,
    }));
  }

  /** Register a link-drop listener (ws close that was NOT a deliberate
   *  `close()`); returns an unsubscribe. Drives supplier reattach-on-drop. */
  onDrop(handler: () => void): () => void {
    this.dropHandlers.add(handler);
    return () => this.dropHandlers.delete(handler);
  }

  /** Observe transient frames in socket order. Opening sends a frame without
   *  waiting for the provider's application acknowledgement. */
  onChannel(listener: (event: ChannelEvent) => void): () => void {
    this.channelListeners.add(listener);
    return () => this.channelListeners.delete(listener);
  }

  /** Observe both deliberate close and socket loss. */
  onSessionEnd(listener: () => void): () => void {
    this.sessionEndListeners.add(listener);
    return () => this.sessionEndListeners.delete(listener);
  }

  openChannel(route: ChannelRoute): void {
    const { share, gladeId, channel, key } = route;
    this.sendChannel(TAG.ChannelOpen, "ChannelOpen", { share, glade_id: gladeId, channel, key });
  }

  sendChannelData(channel: string, data: Uint8Array): void {
    this.sendChannel(TAG.ChannelData, "ChannelData", { channel, data });
  }

  closeChannel(channel: string, reason?: string): void {
    this.sendChannel(TAG.ChannelClose, "ChannelClose", { channel, reason });
  }

  private sendChannel(tag: number, message: string, value: unknown): void {
    this.requireOpen();
    const bytes = frame(this.schema, tag, message, value);
    if (bytes.length > MAX_CHANNEL_FRAME_BYTES) throw new RangeError("Glade channel frame exceeds 16 MiB");
    this.send(bytes);
  }

  /** A directed request/response to a provider (e.g. the echo provider). */
  exchange(share: string, gladeId: string, payload: Uint8Array): Promise<{ ok: boolean; payload?: Uint8Array; error?: string }> {
    const corr = `c${++this.exCorr}`;
    return new Promise((resolve) => {
      this.exWaiters.set(corr, resolve);
      this.send(frame(this.schema, TAG.ExchangeReq, "ExchangeReq", { share, glade_id: gladeId, corr, payload }));
    });
  }

  fold(share: string, gladeId: string, shape: string, key?: Uint8Array): Uint8Array | Uint8Array[] | null {
    return this.session.fold(share, gladeId, shape, key);
  }

  close(): void {
    const ws = this.ws;
    if (!ws) return;
    this.ws = null;
    try { ws.close(); } finally { this.ended(); }
  }

  private send(bytes: Uint8Array): void {
    this.ws?.send(bytes);
  }

  private isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private requireOpen(): void {
    if (!this.isOpen()) {
      throw new Error("glade client: not connected");
    }
  }

  /** Send ops in one frame, and keep each until its status names it (R1). An
   *  op sent with no socket open reaches no node, so it is not kept. One
   *  behind an op of its chain not placed is held, and told as not placed; it
   *  goes after that op when that op is sent again (F6). */
  private ship(ops: Op[], waiters: Array<(outcome: OpOutcome) => void> = []): void {
    if (!this.isOpen()) {
      this.send(frame(this.schema, TAG.Ops, "Ops", { ops, pri: null }));
      return;
    }
    const hashes = ops.map((op) => hex(opHash(this.schema, op as never)));
    const { now, held } = this.answers.toSend(ops, hashes, waiters);
    for (const answered of held) {
      if (answered.unplaced) {
        this.tell(this.unplacedListeners, answered.outcome, "not placed, and kept to send again");
      }
    }
    if (now.length > 0) {
      this.send(frame(this.schema, TAG.Ops, "Ops", { ops: now, pri: null }));
    }
  }

  /** One op's status (R1): a refusal is told, and a session the client owns
   *  drops the op and its chain's tail (answer 4); an op not placed is told
   *  once, and kept to send again (W5). */
  private onStatus(corr: string, code: string, message: string): void {
    const answered = this.answers.status(corr, code, message);
    if (!answered) {
      return;
    }
    // An op sent on this connection and held counts toward its zone's replay,
    // since the node's gap leaves it out (R4, R7).
    if (code === "ok") {
      this.reach(answered.outcome.op);
    }
    if (answered.refused) {
      if (!this.onOps) {
        this.session.refuse(answered.outcome.op);
      }
      this.tell(this.refusedListeners, answered.outcome, "refused");
    }
    if (answered.unplaced) {
      this.tell(this.unplacedListeners, answered.outcome, "not placed, and kept to send again");
    }
    this.pace(answered.zone);
  }

  /** To the listeners, or with none, to the console: the desk then shows it
   *  without a change of its own. */
  private tell(listeners: Set<(outcome: OpOutcome) => void>, o: OpOutcome, what: string): void {
    if (listeners.size === 0) {
      console.warn(`[glade] op ${what}: ${o.code} (${o.op.share}, ${o.op.glade_id}, ${o.op.origin}, seq ${o.op.seq}): ${o.message}`);
      return;
    }
    for (const h of [...listeners]) {
      h(o);
    }
  }

  /** Zones the node refused after their ack (F13), to the listeners, or with
   *  none, to the console, as op refusals are. */
  private zonesRefused(refusals: ZoneRefusal[]): void {
    for (const r of refusals) {
      if (this.zoneRefusedListeners.size === 0) {
        const key = r.key.length > 0 ? `, key ${hex(r.key)}` : "";
        console.warn(`[glade] zone refused after its ack: ${r.code} (${r.share}, ${r.glade_id}${key}): ${r.message}`);
        continue;
      }
      for (const h of [...this.zoneRefusedListeners]) {
        h(r);
      }
    }
  }

  /** Send a zone's unplaced ops again, in their chains' order (W5). */
  private resend(zone: string): void {
    const ops = this.answers.unplacedIn(zone);
    if (ops.length > 0 && this.isOpen()) {
      this.ship(ops);
    }
  }

  /** While a zone has unplaced ops, a timer sends them again on W5's backoff,
   *  but for those whose resend still waits; once none remain, it stops. */
  private pace(zone: string): void {
    const timer = this.resendTimers.get(zone);
    if (!this.answers.hasUnplaced(zone)) {
      clearTimeout(timer);
      this.resendTimers.delete(zone);
    } else if (timer === undefined) {
      this.resendTimers.set(zone, setTimeout(() => {
        this.resendTimers.delete(zone);
        if (this.isOpen()) {
          this.resend(zone);
          this.pace(zone);
        }
      }, this.answers.nextResend(zone)));
    }
  }

  /** An op this connection received, or sent and had answered Ok (R7). */
  private reach(op: Op): void {
    if (this.replays.reach(op)) {
      this.caughtUp(op.share, op.glade_id, op.key);
    }
  }

  /** A subscribe's replay is in (R7): its zone's refused chain resumes
   *  (answer 4), and its unplaced ops go again (W5). */
  private caughtUp(share: string, gladeId: string, key: Uint8Array): void {
    this.session.resume(share, gladeId, key);
    this.resend(zoneKey(share, gladeId, key));
  }

  /** A frame the client could not take goes to the console, and fails the
   *  subscribes it may have answered: those of its zones, or, with none
   *  known, every one waiting. */
  private notTaken(e: unknown, zones?: Set<string>): void {
    const why = `a frame the client could not take: ${e instanceof Error ? e.message : String(e)}`;
    console.warn(`[glade] ${why}`);
    this.replays.fail(why, zones);
  }

  /** The connection ended: its waiting ops' fates are unknown (R7), its
   *  waiting subscribes fail, and no resend runs until a replay on a new one
   *  (W5). */
  private ended(): void {
    const error = new Error("glade client: socket closed");
    this.pendingConnect?.(error);
    this.pendingConnect = undefined;
    for (const ack of this.welcomeAcks.splice(0)) ack.reject(error);
    this.answers.ended();
    this.replays.ended();
    for (const t of this.resendTimers.values()) {
      clearTimeout(t);
    }
    this.resendTimers.clear();
    for (const h of [...this.sessionEndListeners]) h();
  }
}
