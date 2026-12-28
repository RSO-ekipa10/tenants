import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { DiscardPolicy, RetentionPolicy, StorageType, jetstream, jetstreamManager } from "@nats-io/jetstream";
import type { JetStreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { GenericContainer } from "testcontainers";
import type { StartedTestContainer } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NatsEventPublisher, STREAM_NAME } from "../../src/adapters/nats/nats-event-publisher.js";
import { tenantCreatedEvent } from "../../src/domain/events.js";
import { RecordingLogger } from "../support/harness.js";

// The same NATS as in compose.yaml: what a consumer finds in the stream.

let container: StartedTestContainer;
let publisher: NatsEventPublisher;
let url: string;

beforeAll(async () => {
  // The store of the cluster's broker, which all streams share.
  container = await new GenericContainer("nats:2.15.2-alpine")
    .withCopyContentToContainer([{ content: "port: 4222\njetstream { store_dir: /tmp/nats, max_file_store: 1Gi }\n", target: "/etc/nats/test.conf" }])
    .withCommand(["--config", "/etc/nats/test.conf"])
    .withExposedPorts(4222)
    .start();
  url = `nats://${container.getHost()}:${container.getMappedPort(4222)}`;
  publisher = new NatsEventPublisher(url, new RecordingLogger());
});
afterAll(async () => {
  await publisher?.close();
  await container?.stop();
});

const tenant = { id: "00000000-0000-7000-8000-000000000001", name: "Acme", slug: "acme", createdAt: new Date("2026-11-01T10:00:00.000Z") };
const event = (eventId: string) => tenantCreatedEvent(tenant, { eventId, now: tenant.createdAt, correlationId: "corr", causationId: "req" });

/** The broker's own view, over a connection of its own. */
async function onBroker<T>(work: (manager: JetStreamManager) => Promise<T>): Promise<T> {
  const nc = await connect({ servers: url });
  try {
    return await work(await jetstreamManager(nc));
  } finally {
    await nc.close();
  }
}

/** The n-th message of the stream. */
async function stored(seq: number) {
  const message = await onBroker((manager) => manager.streams.getMessage(STREAM_NAME, { seq }));
  return { subject: message?.subject, body: message?.json(), names: message?.header.keys(), id: message?.header.get("Nats-Msg-Id"), traceparent: message?.header.get("traceparent") };
}

describe("a published message", () => {
  const subject = `chance.tenants.TenantCreated.${tenant.id}`;

  it("has the event as its body, and beside it the message id and the trace", async () => {
    const id = "00000000-0000-7000-8000-000000000011";
    const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    await publisher.publish(subject, event(id), id, { traceparent });

    expect(await stored(1)).toEqual({ subject, body: event(id), names: expect.arrayContaining(["Nats-Msg-Id", "traceparent"]), id, traceparent });
  });

  it("has the message id alone when the event has no trace", async () => {
    const id = "00000000-0000-7000-8000-000000000012";
    await publisher.publish(subject, event(id), id);

    expect(await stored(2)).toMatchObject({ body: event(id), names: ["Nats-Msg-Id"], id });
  });
});

describe("the room of the stream", () => {
  const MIB = 1024 * 1024;
  const subject = `chance.tenants.TenantCreated.${tenant.id}`;
  const eventId = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
  const opened: NatsEventPublisher[] = [];
  const publisherWith = (options: ConstructorParameters<typeof NatsEventPublisher>[2]) => {
    const made = new NatsEventPublisher(url, new RecordingLogger(), options);
    opened.push(made);
    return made;
  };

  beforeEach(() => onBroker(async ({ streams }) => (await streams.delete(STREAM_NAME)) && undefined));
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((made) => made.close()));
  });

  it("is reserved for a stream that exists without one, which keeps its messages", async () => {
    // As the version before made it.
    await onBroker(async ({ streams }) => {
      await streams.add({ name: STREAM_NAME, subjects: ["chance.tenants.>"], retention: RetentionPolicy.Limits, storage: StorageType.File });
    });
    const nc = await connect({ servers: url });
    await jetstream(nc).publish(subject, "before");
    await nc.close();

    await publisherWith({ maxMib: 128 }).publish(subject, event(eventId(21)), eventId(21));

    const { config, state } = await onBroker(({ streams }) => streams.info(STREAM_NAME));
    expect(config).toMatchObject({ max_bytes: 128 * MIB, discard: DiscardPolicy.New });
    expect(state.messages).toBe(2);
    expect(await onBroker(async (manager) => (await manager.getAccountInfo()).reserved_storage)).toBe(128 * MIB);
  });

  it("is all that a flood can fill: then it refuses new events, keeps the old ones, and leaves the other streams alone", async () => {
    await onBroker(({ streams }) => streams.add({ name: "OTHER", subjects: ["other.>"], storage: StorageType.File }));
    const small = publisherWith({ maxMib: 1 });
    // Far beyond the size of a real event, to be full after a few.
    const large = { ...event(eventId(30)), data: { filler: "x".repeat(100_000) } };
    let published = 0;
    let refusal: unknown = null;
    while (refusal === null && published < 50) {
      await small.publish(subject, large, eventId(100 + published)).then(
        () => (published += 1),
        (error: unknown) => (refusal = error),
      );
    }

    expect(String(refusal)).toContain("maximum bytes exceeded");
    const { state } = await onBroker(({ streams }) => streams.info(STREAM_NAME));
    expect(state).toMatchObject({ first_seq: 1, messages: published });
    const nc = await connect({ servers: url });
    await expect(jetstream(nc).publish("other.event", "still taken")).resolves.toMatchObject({ stream: "OTHER" });
    await nc.close();

    // More room, and the event that waited goes out.
    await publisherWith({ maxMib: 2 }).publish(subject, large, eventId(100 + published));
    expect((await onBroker(({ streams }) => streams.info(STREAM_NAME))).state.messages).toBe(published + 1);
  });

  it("may be less than the stream holds already: nothing is thrown away, and it takes events again once there is room", async () => {
    const before = publisherWith({ maxMib: 3 });
    const large = { ...event(eventId(40)), data: { filler: "x".repeat(400_000) } };
    for (let n = 0; n < 4; n += 1) await before.publish(subject, large, eventId(200 + n));

    const after = publisherWith({ maxMib: 1 });
    await expect(after.publish(subject, large, eventId(210))).rejects.toThrow("maximum bytes exceeded");
    expect((await onBroker(({ streams }) => streams.info(STREAM_NAME))).state.messages).toBe(4);
    // As the max age does with time.
    await onBroker(({ streams }) => streams.purge(STREAM_NAME, { keep: 1 }));
    await after.publish(subject, large, eventId(210));
  });
});

describe("a broker that comes back with an empty disk", () => {
  /** On a port of the host that stays the same, as the address of a Service does. */
  const brokerOn = (port: number) => new GenericContainer("nats:2.15.2-alpine").withCommand(["--jetstream"]).withExposedPorts({ container: 4222, host: port }).start();

  it("gets its stream back with the event that waits, over the connection there is", async () => {
    const port = await freePort();
    const address = `nats://127.0.0.1:${port}`;
    const subject = `chance.tenants.TenantCreated.${tenant.id}`;
    const logger = new RecordingLogger();
    const lasting = new NatsEventPublisher(address, logger);
    let broker = await brokerOn(port);
    try {
      const [first, waiting] = ["00000000-0000-7000-8000-000000000051", "00000000-0000-7000-8000-000000000052"];
      await lasting.publish(subject, event(first), first);
      await broker.stop();
      broker = await brokerOn(port);

      // As the relay does: always the oldest event, until it is out.
      const failures: unknown[] = [];
      let published = false;
      while (!published && failures.length < 10) {
        await lasting.publish(subject, event(waiting), waiting).then(
          () => (published = true),
          (error: unknown) => failures.push(error),
        );
        await new Promise((resolve) => setTimeout(resolve, 500));
      }

      expect(published, failures.map(String).join(", ")).toBe(true);
      const nc = await connect({ servers: address });
      const { config, state } = await (await jetstreamManager(nc)).streams.info(STREAM_NAME);
      await nc.close();
      expect(state.messages).toBe(1);
      expect(config).toMatchObject({ discard: DiscardPolicy.New, max_bytes: 128 * 1024 * 1024 });
      expect(logger.lines.filter(({ message }) => message?.startsWith("Connected to NATS"))).toHaveLength(1);
    } finally {
      await lasting.close();
      await broker.stop();
    }
  });
});

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}
