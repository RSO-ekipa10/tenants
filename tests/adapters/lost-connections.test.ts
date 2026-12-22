import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import type pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { NatsEventPublisher } from "../../src/adapters/nats/nats-event-publisher.js";
import { runMigrations } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore } from "../../src/adapters/postgres/postgres-store.js";
import { databaseUnavailable } from "../../src/adapters/postgres/unavailable.js";
import type { CloudEvent } from "../../src/domain/events.js";
import { RecordingLogger } from "../support/harness.js";

/**
 * A client as the pool hands it out: nobody listens to its errors, so one that is emitted throws. Once the connection
 * is lost every statement fails, as pg's do.
 */
class Client extends EventEmitter {
  readonly statements: string[] = [];
  readonly release = vi.fn<(error?: Error) => void>();
  private isLost = false;

  constructor(private readonly loseAfter?: RegExp) {
    super();
  }

  query(statement: string): Promise<{ rows: unknown[]; rowCount: number }> {
    if (this.isLost) return Promise.reject(new Error("Client has encountered a connection error and is not queryable"));
    this.statements.push(statement);
    if (this.loseAfter?.test(statement)) this.lose();
    return Promise.resolve({ rows: [], rowCount: 0 });
  }

  lose(): void {
    this.isLost = true;
    this.emit("error", new Error("terminating connection due to idle-in-transaction timeout"));
    this.emit("error", new Error("Connection terminated unexpectedly"));
  }
}

const poolOf = (client: Client) => ({ connect: () => Promise.resolve(client), query: () => Promise.reject(new Error("not used")) }) as unknown as pg.Pool;
const failureOf = (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error);

describe("a connection that ends in the middle of the work", () => {
  it("fails the transaction and not the process, and the client never goes out again", async () => {
    const client = new Client();
    const failure = await failureOf(
      new PostgresStore(poolOf(client)).transaction(() => {
        client.lose();
        return Promise.resolve("done");
      }),
    );

    expect(failure).toMatchObject({ message: expect.stringContaining("not queryable") });
    expect(databaseUnavailable(failure)).toBe(true);
    expect(client.statements).toEqual(["BEGIN"]);
    // Released with an error, a client is closed by the pool.
    expect(client.release.mock.calls).toEqual([[expect.objectContaining({ message: expect.stringContaining("idle-in-transaction") })]]);
  });

  it("fails the migrations, which main tries again, on a new connection", async () => {
    const client = new Client(/pg_advisory_lock/);

    expect(await failureOf(runMigrations(poolOf(client), new RecordingLogger()))).toMatchObject({ message: expect.stringContaining("not queryable") });
    expect(client.release.mock.calls).toEqual([[expect.any(Error)]]);
  });

  it("hands a healthy client back for the next one, without a listener left on it", async () => {
    const client = new Client();
    await expect(new PostgresStore(poolOf(client)).transaction(() => Promise.resolve("done"))).resolves.toBe("done");

    expect(client.statements).toEqual(["BEGIN", "COMMIT"]);
    expect(client.release.mock.calls).toEqual([[undefined]]);
    expect(client.listenerCount("error")).toBe(0);
  });
});

describe("a server that goes silent in the middle of the work", () => {
  it("closes the client without a rollback, which would only wait as long again", async () => {
    const client = new Client();
    const silence = new Error("Query read timeout");
    const failure = await failureOf(new PostgresStore(poolOf(client)).transaction(() => Promise.reject(silence)));

    expect(failure).toBe(silence);
    expect(databaseUnavailable(failure)).toBe(true);
    expect(client.statements).toEqual(["BEGIN"]);
    expect(client.release.mock.calls).toEqual([[silence]]);
  });

  it("still rolls back after any other failure, and keeps the client", async () => {
    const client = new Client();
    await failureOf(new PostgresStore(poolOf(client)).transaction(() => Promise.reject(new Error("canceling statement due to statement timeout"))));

    expect(client.statements).toEqual(["BEGIN", "ROLLBACK"]);
    expect(client.release.mock.calls).toEqual([[undefined]]);
  });
});

describe("a broker that takes the connection and stays silent", () => {
  it("fails a publish after the wait, and later ones join the attempt under way", async () => {
    const sockets: Socket[] = [];
    const silent = createServer((socket) => sockets.push(socket.on("error", () => undefined)));
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const { port } = silent.address() as AddressInfo;
    const publisher = new NatsEventPublisher(`nats://127.0.0.1:${port}`, new RecordingLogger(), undefined, 50);
    const publish = () => publisher.publish("chance.tenants.TenantCreated.t1", {} as CloudEvent<unknown>, "event-1");

    const started = Date.now();
    await expect(publish()).rejects.toThrow("timeout");
    await expect(publish()).rejects.toThrow("timeout");
    expect(Date.now() - started).toBeLessThan(2000);
    expect(sockets).toHaveLength(1);

    const attempt = failureOf(publisher.ready());
    sockets.forEach((socket) => socket.destroy());
    await new Promise((resolve) => silent.close(resolve));
    await expect(attempt).resolves.toBeInstanceOf(Error);
  });
});
