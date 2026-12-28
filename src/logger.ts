import { pino } from "pino";
import type { DestinationStream, Logger } from "pino";
import { traceMixin } from "./adapters/tracing/log.js";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// The shortest invite code a route accepts; no fixed word of a route is this long.
const CODE_MIN_LENGTH = 16;

/**
 * The path of a request as it is logged. Whoever reads an invite code can join its tenant, and codes also arrive where
 * no route expects them (a typo in the path, a wrong prefix), so every long segment that is no UUID is hidden, not only
 * the one after `invites`. A UUID stays there too: it is an invite's id, and no code is one. The query string is left out.
 */
export function loggedUrl(url: string): string {
  const segments = (url.split(/[?#]/, 1)[0] ?? "").split("/");
  return segments
    .map((segment, index) => {
      if (UUID.test(segment)) return segment;
      if (segments[index - 1] === "invites" && segment !== "accept") return ":code";
      return segment.length < CODE_MIN_LENGTH ? segment : ":hidden";
    })
    .join("/");
}

interface LoggedRequest {
  method?: string;
  url?: string;
  headers?: Record<string, unknown>;
  host?: string;
  ip?: string;
  socket?: { remotePort?: number };
}

/** The fields of Fastify's own `req` serializer, with the URL above. */
function serializeRequest(req: LoggedRequest) {
  return {
    method: req.method,
    url: req.url === undefined ? undefined : loggedUrl(req.url),
    version: req.headers?.["accept-version"],
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
  };
}

/**
 * JSON logs; every line names the service and its version, and one written inside a trace the trace (trace_id, span_id).
 * The Authorization header and cookies are redacted wherever a log line could carry them; the web layer binds the
 * request, correlation, tenant and user ids.
 */
export function createLogger(level: string, version: string, destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      base: { service: "tenants", version },
      timestamp: pino.stdTimeFunctions.isoTime,
      mixin: traceMixin,
      redact: {
        paths: ["req.headers.authorization", "req.headers.cookie", "headers.authorization", "authorization", "*.authorization"],
        censor: "[redacted]",
      },
      serializers: {
        req: serializeRequest,
        // The pool hangs the whole client on the error of an idle connection: pages of internals and its cancel key.
        // Node hangs the bytes of a request it cannot parse on that error, which Fastify logs at `trace`.
        err: (error: unknown) => {
          const serialized = pino.stdSerializers.err(error as Error);
          if (error instanceof Error) {
            delete serialized["client"];
            delete serialized["rawPacket"];
          }
          return serialized;
        },
      },
    },
    destination,
  );
}
