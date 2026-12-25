import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { GenericContainer } from "testcontainers";
import type { StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NatsEventPublisher, STREAM_NAME } from "../../src/adapters/nats/nats-event-publisher.js";
import { tenantCreatedEvent } from "../../src/domain/events.js";
import { RecordingLogger } from "../support/harness.js";

// The same NATS as in compose.yaml: what a consumer finds in the stream.

let container: StartedTestContainer;
let publisher: NatsEventPublisher;
let url: string;

beforeAll(async () => {
  container = await new GenericContainer("nats:2.15.2-alpine").withCommand(["--jetstream"]).withExposedPorts(4222).start();
  url = `nats://${container.getHost()}:${container.getMappedPort(4222)}`;
  publisher = new NatsEventPublisher(url, new RecordingLogger());
});
afterAll(async () => {
  await publisher?.close();
  await container?.stop();
});

const tenant = { id: "00000000-0000-7000-8000-000000000001", name: "Acme", slug: "acme", createdAt: new Date("2026-11-01T10:00:00.000Z") };
const event = (eventId: string) => tenantCreatedEvent(tenant, { eventId, now: tenant.createdAt, correlationId: "corr", causationId: "req" });

/** The n-th message of the stream. */
async function stored(seq: number) {
  const nc = await connect({ servers: url });
  try {
    const message = await (await jetstreamManager(nc)).streams.getMessage(STREAM_NAME, { seq });
    return { subject: message?.subject, body: message?.json(), names: message?.header.keys(), id: message?.header.get("Nats-Msg-Id"), traceparent: message?.header.get("traceparent") };
  } finally {
    await nc.close();
  }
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
