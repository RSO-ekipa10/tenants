import { DiscardPolicy, jetstream, jetstreamManager, JetStreamApiCodes, JetStreamApiError, RetentionPolicy, StorageType } from "@nats-io/jetstream";
import type { JetStreamClient } from "@nats-io/jetstream";
import { connect, deadline, headers as messageHeaders, nanos } from "@nats-io/transport-node";
import type { NatsConnection } from "@nats-io/transport-node";
import { SUBJECT_PREFIX } from "../../domain/events.js";
import type { CloudEvent } from "../../domain/events.js";
import type { EventPublisher, Logger } from "../../usecases/ports.js";
import { DEFAULT_STREAM_MAX_MIB, PUBLISHED_RETENTION_MS } from "../retention.js";

export const STREAM_NAME = "TENANTS";
// Within this window JetStream drops a message whose Nats-Msg-Id it has stored already.
const DUPLICATE_WINDOW_MS = 2 * 60_000;
// The relay publishes inside a transaction, which the database ends after 10 s without a statement (createPool). A
// first connection alone may take 20 s; this wait and the client's 5 s for the acknowledgement stay below the limit.
export const CONNECTION_WAIT_MS = 3000;
export const ACKNOWLEDGEMENT_WAIT_MS = 5000;
const CLOSE_WAIT_MS = 2000;
const MIB = 1024 * 1024;

export interface NatsEventPublisherOptions {
  /** The stream's max age; a stream that exists takes a new value at the next connection. */
  maxAgeMs?: number;
  /**
   * The stream's room in the store that all streams share. A full stream refuses new events, which then wait in the
   * outbox: it neither drops an old one that a consumer may not have read nor takes the room of another service.
   */
  maxMib?: number;
  /** How long a publish waits for a connection. */
  connectionWaitMs?: number;
}

interface Connection {
  nc: NatsConnection;
  js: JetStreamClient;
}

const isStreamMissing = (error: unknown): boolean =>
  error instanceof JetStreamApiError && error.apiError().err_code === JetStreamApiCodes.StreamNotFound;

/**
 * Publishes to NATS JetStream (ADR-030). It connects when it is first needed and again once the connection is gone, so
 * the service starts and serves requests while the broker is down; the events wait in the outbox meanwhile. Every new
 * connection creates the stream or brings its limits up to date.
 */
export class NatsEventPublisher implements EventPublisher {
  private connection: Connection | null = null;
  private connecting: Promise<Connection> | null = null;
  private readonly encoder = new TextEncoder();
  private readonly settings: Required<NatsEventPublisherOptions>;

  constructor(
    private readonly url: string,
    private readonly logger: Logger,
    options: NatsEventPublisherOptions = {},
  ) {
    this.settings = { maxAgeMs: PUBLISHED_RETENTION_MS, maxMib: DEFAULT_STREAM_MAX_MIB, connectionWaitMs: CONNECTION_WAIT_MS, ...options };
  }

  /** Fails when there is no connection in time; the attempt to connect goes on, and the next publish joins it. */
  async publish(subject: string, event: CloudEvent<unknown>, messageId: string, headers: Readonly<Record<string, string>> = {}): Promise<void> {
    const { js } = await deadline(this.ready(), this.settings.connectionWaitMs);
    const sent = messageHeaders();
    for (const [name, value] of Object.entries(headers)) sent.set(name, value);
    await js.publish(subject, this.encoder.encode(JSON.stringify(event)), { msgID: messageId, headers: sent, timeout: ACKNOWLEDGEMENT_WAIT_MS });
  }

  /** The open connection, or a new one with the stream in place. One attempt at a time, however many callers wait. */
  ready(): Promise<Connection> {
    if (this.connection !== null && !this.connection.nc.isClosed()) return Promise.resolve(this.connection);
    this.connecting ??= this.open().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  /** Sends what is still buffered, then closes; the client would wait for ever for a broker that hangs. */
  async close(): Promise<void> {
    const open = this.connection;
    this.connection = null;
    if (open !== null && !open.nc.isClosed()) await deadline(open.nc.drain(), CLOSE_WAIT_MS).catch(() => open.nc.close());
  }

  private async open(): Promise<Connection> {
    const nc = await connect({ servers: this.url, name: "tenants", maxReconnectAttempts: -1 });
    try {
      await this.ensureStream(nc);
    } catch (error) {
      await nc.close().catch(() => undefined);
      throw error;
    }
    this.connection = { nc, js: jetstream(nc) };
    this.logger.info({ stream: STREAM_NAME }, "Connected to NATS, the stream is in place");
    return this.connection;
  }

  private async ensureStream(nc: NatsConnection): Promise<void> {
    const streams = (await jetstreamManager(nc)).streams;
    const limits = {
      subjects: [`${SUBJECT_PREFIX}.>`],
      max_age: nanos(this.settings.maxAgeMs),
      max_bytes: this.settings.maxMib * MIB,
      discard: DiscardPolicy.New,
      duplicate_window: nanos(DUPLICATE_WINDOW_MS),
    };
    try {
      await streams.update(STREAM_NAME, limits);
    } catch (error) {
      if (!isStreamMissing(error)) throw error;
      await streams.add({ name: STREAM_NAME, retention: RetentionPolicy.Limits, storage: StorageType.File, ...limits });
    }
  }
}
