import { Timestamp, type Firestore, type DocumentSnapshot } from "firebase-admin/firestore";
import type { ObservationLease } from "../koo/observationRun.js";
import type { KoConnectionState } from "../app/monitoringSession.js";

export type KoReconnectRequest = { id: string; deadlineAt: number };
export type KoReconnectResult = "synchronized" | "deadline" | "observation_ended";
export type KoReconnectSupport = {
  sessionId: string; guildId: string; worldId: string; battleType: string; endsAt: number;
  connectionState?: KoConnectionState;
};

export class KoReconnectControl {
  private readonly runtime;

  constructor(private readonly firestore: Firestore) {
    this.runtime = firestore.doc("koObserverRuns/runtime");
  }

  async publishSupport(lease: ObservationLease, scope: KoReconnectSupport): Promise<void> {
    await this.firestore.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(this.runtime);
      if (!this.owns(snapshot, lease) || snapshot.data()?.activeSessionId !== scope.sessionId) return;
      transaction.update(this.runtime, { reconnectSupport: { ...scope, generation: lease.fenceToken } });
    });
  }

  async claim(lease: ObservationLease): Promise<KoReconnectRequest | undefined> {
    return this.firestore.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(this.runtime);
      const request = snapshot.data()?.reconnectRequest;
      if (!this.owns(snapshot, lease) || request?.generation !== lease.fenceToken || request.status !== "pending" ||
          typeof request.id !== "string" || typeof request.deadlineAt !== "number" ||
          request.deadlineAt <= snapshot.readTime.toMillis()) return undefined;
      transaction.update(this.runtime, { "reconnectRequest.status": "processing" });
      return { id: request.id, deadlineAt: request.deadlineAt };
    });
  }

  async finish(lease: ObservationLease, id: string, result: KoReconnectResult): Promise<KoReconnectResult | "lease_lost"> {
    return this.firestore.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(this.runtime);
      const request = snapshot.data()?.reconnectRequest;
      if (!this.owns(snapshot, lease) || request?.generation !== lease.fenceToken || request.id !== id ||
          request.status !== "processing") return "lease_lost";
      const finalResult = result === "synchronized" && request.deadlineAt <= snapshot.readTime.toMillis() ? "deadline" : result;
      transaction.update(this.runtime, {
        "reconnectRequest.status": finalResult === "synchronized" ? "succeeded" : "failed",
        "reconnectRequest.resultCode": finalResult
      });
      return finalResult;
    });
  }

  private owns(snapshot: DocumentSnapshot, lease: ObservationLease): boolean {
    const runtime = snapshot.data();
    return runtime?.ownerId === lease.ownerId && runtime.fenceToken === lease.fenceToken &&
      runtime.expiresAt instanceof Timestamp && runtime.expiresAt.toMillis() > snapshot.readTime.toMillis();
  }
}
