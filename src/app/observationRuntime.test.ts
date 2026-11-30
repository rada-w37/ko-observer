import assert from "node:assert/strict";
import test from "node:test";
import { ObservationRuntime } from "./observationRuntime.js";
import { observationPolicy } from "./observationPolicy.js";
import { NoopNotificationCoordinator } from "../notifications/application/notificationCoordinator.js";
import { ObservationOwnershipError, type ObservationCheckpoint, type ObservationIdentity, type ObservationLease, type ObservationRunStore } from "../koo/observationRun.js";
import { calculateGuildKoTotals } from "../koo/koAttribution.js";
import type { GvgRealtimeClient, GvgRealtimeClientListener } from "../mentemori/realtimeClient.js";
import { createGuildBattleSubscriptionPayload } from "../mentemori/streamId.js";
import { GVG_CASTLE_STATE } from "../mentemori/types.js";

class MemoryStore implements ObservationRunStore {
  saved?: ObservationCheckpoint;
  writes: number[] = [];
  gate?: Promise<void>;
  renewFailure?: Error;
  releases = 0;
  async acquire() { return { ownerId: "test", fenceToken: 1, validUntil: 60_000 }; }
  async renew(lease: ObservationLease) { if (this.renewFailure) throw this.renewFailure; return lease; }
  async resume(_lease: ObservationLease, identity: ObservationIdentity, participants: Record<string, string>, startedAt: Date) {
    this.saved ??= { schemaVersion: 2, identity, accumulator: { revision: 0, castleStates: [] }, guildNames: {}, participantGuilds: participants, updatedAt: startedAt };
    return { checkpoint: structuredClone(this.saved), resumed: false };
  }
  async commit(_lease: ObservationLease, checkpoint: ObservationCheckpoint, _castleIds?: number[], _publishTotals?: boolean) {
    this.writes.push(checkpoint.accumulator.revision);
    if (this.writes.length === 1) await this.gate;
    this.saved = structuredClone(checkpoint);
  }
  async release() { this.releases++; }
}

class Client {
  private listener?: GvgRealtimeClientListener;
  connected = 0;
  closed = 0;
  addEventListener(listener: GvgRealtimeClientListener) { this.listener = listener; return () => { this.listener = undefined; }; }
  async connect() { this.connected++; this.send(0); }
  disconnect() { this.closed++; }
  drop() { this.listener?.({ type: "disconnected", reason: "test disconnect" }); }
  send(ko: number, phase: number = GVG_CASTLE_STATE.activeDeclared, defense = 100 - ko / 3) {
    const bytes = new Uint8Array(24); const view = new DataView(bytes.buffer);
    view.setUint32(0, 1, true); view.setUint32(4, 111111111, true); view.setUint32(8, 222222222, true);
    view.setUint16(16, defense, true); view.setUint16(18, 100, true); view.setUint8(20, phase); view.setUint16(22, ko, true);
    this.listener?.({ type: "payloadReceived", payload: bytes });
  }
}

function fixture(store = new MemoryStore(), duringSleep: (clock: number, client: Client) => void = () => {}, signal?: AbortSignal,
  durationMs = 500, publishIntervalMs = 100, reconnectControl?: ConstructorParameters<typeof ObservationRuntime>[0]["reconnectControl"],
  shutdownTimeoutMs = 100) {
  let clock = 0;
  const client = new Client(); const logs: string[] = [];
  const runtime = new ObservationRuntime({
    scope: { battleType: "guildBattle", subscriptionType: "guildBattle", worldId: "1037", guildId: reconnectControl ? "111111111037" : null, classId: null, worldGroupId: null, blockId: null },
    payload: createGuildBattleSubscriptionPayload("1037"), store, notifications: new NoopNotificationCoordinator(), runId: "test", durationMs,
    createClient: () => client as unknown as GvgRealtimeClient,
    monotonicNow: () => clock, now: () => new Date(Date.parse("2026-11-02T11:44:59.950Z") + clock),
    sleep: async (ms) => { clock += ms; if (clock === 50) client.send(3); duringSleep(clock, client); }, signal,
    policy: { ...observationPolicy, publishIntervalMs, renewIntervalMs: 100, progressIntervalMs: 50, shutdownTimeoutMs },
    log: (message) => logs.push(message),
    reconnectControl,
  });
  return { runtime, store, client, logs };
}

test("logs a correlated manual reconnect and preserves accrued KO", async () => {
  let offered = false;
  const { runtime, store, logs, client } = fixture(new MemoryStore(), () => {}, undefined, 500, 100, {
    publishSupport: async () => {},
    claim: async () => {
      if (offered) return undefined;
      offered = true;
      return { id: "manual-id", deadlineAt: Date.parse("2026-11-02T11:45:10Z") };
    },
    finish: async (_lease, id, result) => {
      assert.equal(id, "manual-id");
      assert.equal(result, "synchronized");
      return result;
    },
  });
  await runtime.run();
  const reconnects = logs.filter((line) => line.includes("ko_reconnect "))
    .map((line) => JSON.parse(line.split("ko_reconnect ")[1]));
  assert.deepEqual(reconnects.map((entry) => [entry.event, entry.requestId, entry.runId]),
    [["claimed", "manual-id", "test"], ["started", "manual-id", "test"], ["finished", "manual-id", "test"]]);
  assert.equal(reconnects[2].resultCode, "synchronized");
  assert.equal(client.connected, 2);
  assert.equal(calculateGuildKoTotals(store.saved!.accumulator.castleStates).get("111111111037")?.totalVictimKoCount, 3);
});

test("retries support registration and publishes current socket changes", async () => {
  const states: (string | undefined)[] = [];
  const { runtime, logs } = fixture(new MemoryStore(), (clock, client) => {
    if (clock === 350) client.drop();
  }, undefined, 2500, 100, {
    publishSupport: async (_lease, support) => {
      states.push(support.connectionState);
      if (states.length === 1) throw new Error("transient failure");
    },
    claim: async () => undefined,
    finish: async (_lease, _id, result) => result,
  });
  await runtime.run();
  assert.deepEqual(states, ["reconnecting", "connected", "disconnected", "reconnecting", "connected"]);
  assert.ok(logs.some((line) => line.includes('"resultCode":"publish_support"')));
});

test("finishes the final save and releases ownership while reconnect control is unresolved", async () => {
  const store = new MemoryStore();
  const commit = store.commit.bind(store);
  let finishClaim!: (value: undefined) => void;
  const claim = new Promise<undefined>((resolve) => { finishClaim = resolve; });
  store.commit = async (lease, checkpoint, castleIds, publishTotals) => {
    if (checkpoint.accumulator.revision > 2) await new Promise((resolve) => setTimeout(resolve, 200));
    await commit(lease, checkpoint, castleIds, publishTotals);
  };
  const { runtime } = fixture(store, (clock, client) => {
    if (clock === 500) client.send(6);
  }, undefined, 500, 1000, {
    publishSupport: async () => {}, claim: () => claim,
    finish: async (_lease, _id, result) => result,
  }, 300);
  try {
    await runtime.run();
    assert.equal(store.releases, 1);
    assert.equal(calculateGuildKoTotals(store.saved!.accumulator.castleStates).get("111111111037")?.totalVictimKoCount, 6);
  } finally {
    finishClaim(undefined);
  }
});

test("receiving and attribution continue while a save is pending; latest total is finally committed", async () => {
  const store = new MemoryStore();
  let release!: () => void;
  store.gate = new Promise<void>((resolve) => { release = resolve; });
  const { runtime, client, logs } = fixture(store, (clock, source) => {
    if (clock === 200) source.send(6);
    if (clock === 250) source.send(9);
    if (clock === 300) { assert.deepEqual(store.writes, [2]); release(); }
  });
  await runtime.run();
  assert.ok(logs.some((line) => line.includes("revision=4") && line.includes("committedRevision=0")));
  assert.ok(logs.some((line) => line.includes("summary") && line.includes("attributedKo=9") && line.includes("pendingKo=0..0")));
  assert.equal(calculateGuildKoTotals(store.saved!.accumulator.castleStates).get("111111111037")?.totalVictimKoCount, 9);
  assert.equal(store.saved!.accumulator.revision, 4);
  assert.equal(client.closed, 1); assert.equal(store.releases, 1);
});

test("ownership loss stops the receiver and does not claim a successful run", async () => {
  const store = new MemoryStore(); store.renewFailure = new ObservationOwnershipError("owner changed");
  const { runtime, client, logs } = fixture(store);
  await assert.rejects(runtime.run(), /owner changed/);
  assert.equal(client.closed, 1);
  assert.ok(logs.some((line) => line.includes("outcome=failed")));
  assert.ok(logs.some((line) => line.includes("outcome=failed received=2")));
});

test("counterattack frames cannot credit unverified guild sides; normal attribution resumes after a baseline", async () => {
  const { runtime, store, logs } = fixture(new MemoryStore(), (clock, client) => {
    if (clock === 100) client.send(0, GVG_CASTLE_STATE.activeCounterattack, 99);
    if (clock === 150) client.send(1, GVG_CASTLE_STATE.activeCounterattack, 98);
    if (clock === 200) client.send(4, GVG_CASTLE_STATE.activeCounterattackSuccessful, 97);
    if (clock === 250) client.send(7, GVG_CASTLE_STATE.activeDeclared, 96);
    if (clock === 300) client.send(10, GVG_CASTLE_STATE.activeDeclared, 95);
  });
  await runtime.run();
  const [castle] = store.saved!.accumulator.castleStates;
  assert.equal(castle.defenseVictimKoTotal, 6);
  assert.equal(castle.modelMismatchCount, 0);
  assert.ok(logs.some((line) => line.includes('"transitions":["counterattack_baseline"]')));
});

test("cancellation stops ingress and still flushes already processed observations", async () => {
  const controller = new AbortController();
  const { runtime, client, store } = fixture(new MemoryStore(), (clock) => { if (clock === 150) controller.abort(); }, controller.signal);
  await assert.rejects(runtime.run(), /cancelled/);
  assert.equal(client.closed, 1);
  assert.equal(calculateGuildKoTotals(store.saved!.accumulator.castleStates).get("111111111037")?.totalVictimKoCount, 3);
});

test("already-cancelled startup never acquires ownership or opens a socket", async () => {
  const controller = new AbortController(); controller.abort();
  const store = new MemoryStore(); store.acquire = async () => { assert.fail("must not acquire"); };
  const { runtime, client } = fixture(store, () => {}, controller.signal);
  await assert.rejects(runtime.run(), /cancelled before startup/);
  assert.equal(client.closed, 0);
});

test("stopping during ownership acquisition releases the lease without rebuilding views", async (context) => {
  for (const reason of ["cancelled", "duration reached"]) await context.test(reason, async () => {
    const controller = new AbortController();
    const store = new MemoryStore();
    let finishAcquire!: (lease: ObservationLease) => void;
    store.acquire = () => new Promise((resolve) => { finishAcquire = resolve; });
    store.resume = async () => { assert.fail("must not rebuild views after stopping"); };
    const { runtime, client } = fixture(store, () => {}, controller.signal);
    const running = runtime.run();
    controller.abort(reason);
    finishAcquire({ ownerId: "test", fenceToken: 1, validUntil: 60_000 });
    await assert.rejects(running, /cancelled/);
    assert.equal(store.releases, 1);
    assert.equal(client.connected, 0);
    assert.deepEqual(store.writes, []);
  });
});

test("stopping during resume does not open a socket or publish more data", async () => {
  const controller = new AbortController();
  const store = new MemoryStore();
  const resume = store.resume.bind(store);
  store.resume = async (...args) => {
    const resumed = await resume(...args);
    controller.abort("cancelled");
    return resumed;
  };
  const { runtime, client, logs } = fixture(store, () => {}, controller.signal);
  await assert.rejects(runtime.run(), /cancelled/);
  assert.equal(store.releases, 1);
  assert.equal(client.connected, 0);
  assert.deepEqual(store.writes, []);
  assert.ok(!logs.some((line) => line.includes("session=")));
});

test("final save failure is logged separately while preserving the cancellation error", async () => {
  const controller = new AbortController();
  const store = new MemoryStore();
  const saveFailure = Object.assign(new Error("final save rejected"), { code: 7 });
  let saveAttempts = 0;
  store.commit = async () => { saveAttempts++; throw saveFailure; };
  const { runtime, logs } = fixture(store, (clock) => { if (clock === 50) controller.abort(); }, controller.signal);
  await assert.rejects(runtime.run(), /Observation cancelled/);
  assert.equal(saveAttempts, 1);
  const cleanupLog = logs.find((line) => line.includes("Observation cleanup failed"));
  assert.ok(cleanupLog?.includes("final save rejected"));
  assert.ok(cleanupLog?.includes('"code":7'));
  assert.ok(logs.some((line) => line.includes("outcome=failed")));
});


test("confirmed changes reach both public projections in the next five-second save", async () => {
  const store = new MemoryStore();
  let time = 0;
  const saves: Array<{ time: number; total: number; castles?: number[]; publishTotals?: boolean }> = [];
  const commit = store.commit.bind(store);
  store.commit = async (lease, checkpoint, castles, publishTotals) => {
    saves.push({ time, total: checkpoint.accumulator.castleStates[0].defenseVictimKoTotal, castles, publishTotals });
    await commit(lease, checkpoint, castles, publishTotals);
  };
  const { runtime, logs } = fixture(store, (clock, client) => {
    time = clock;
    if (clock === 1000) client.send(6);
    if (clock === 2000) client.send(9);
    if (clock === 6000) client.send(12);
  }, undefined, 10100, 5000);
  await runtime.run();
  assert.deepEqual(saves.map(({ total, castles, publishTotals }) => ({ total, castles, publishTotals })), [
    { total: 9, castles: [1], publishTotals: true }, { total: 12, castles: [1], publishTotals: true },
  ]);
  assert.ok(saves[0].time >= 5000 && saves[0].time <= 5050);
  assert.ok(saves[1].time >= 10000 && saves[1].time <= 10050);
  const completed = logs.filter((line) => line.includes("Observation save completed"));
  assert.equal(completed.length, 2);
  assert.match(completed[0], /"revision":4,"elapsedMs":\d+,"castleIds":\[1\],"publishTotals":true/);
});
