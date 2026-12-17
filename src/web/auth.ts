import { errors, jwtVerify } from "jose";
import type { JWTPayload, JWTVerifyGetKey } from "jose";
import type { FastifyReply, FastifyRequest } from "fastify";
import { HttpError } from "./problems.js";

export interface AuthOptions {
  issuer: string;
  audience: string;
  /**
   * Finds a token's signing key: the identity provider's JWKS in production, a local key in tests. Failing to get the
   * key set, as opposed to a key id the set lacks, is answered 503: the token may well be fine.
   */
  getKey: JWTVerifyGetKey;
  /** Dot path of the realm roles, e.g. "realm_access.roles"; only platform-admin counts from there. */
  rolesClaim: string;
  /** Dot path of the organization claim, e.g. "organization"; its one entry holds the group "/trader" or "/tenant-admin". */
  tenantClaim: string;
}

export interface AuthContext {
  userId: string;
  /** The realm roles except the tenant roles, plus the tenant role of the organization's group (token contract v2). */
  roles: readonly string[];
  /** The alias of the token's one organization, or null when it names none. */
  tenantId: string | null;
  /** The `email` claim, or null; only share joins read it, and only together with emailVerified. */
  email: string | null;
  /** True only for an `email_verified` claim that is the boolean true. */
  emailVerified: boolean;
}

declare module "fastify" {
  interface FastifyRequest {
    auth: AuthContext | null;
    correlationId: string;
  }
}

// Asymmetric only: neither a shared secret nor "none" can make a token acceptable.
const ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "EdDSA"];

const INVALID_TOKEN = 'Bearer error="invalid_token"';

const unauthorized = (detail: string, challenge = INVALID_TOKEN): HttpError =>
  new HttpError(401, "unauthorized", detail, { "www-authenticate": challenge });

/** How long a client is asked to wait when the signing keys cannot be fetched; the fetch has a timeout of its own. */
export const KEYS_RETRY_AFTER_SECONDS = 5;

const keysUnavailable = (): HttpError =>
  new HttpError(503, "identity_provider_unavailable", "The identity provider's signing keys cannot be fetched, so the token cannot be checked; try again shortly", {
    "retry-after": String(KEYS_RETRY_AFTER_SECONDS),
  });

class SigningKeysUnavailable extends Error {
  constructor(cause: unknown) {
    super("The signing keys cannot be fetched", { cause });
    this.name = "SigningKeysUnavailable";
  }
}

/**
 * Whether the key resolver failed to get the key set, rather than finding the token wrong. jose's remote key set throws
 * JWKSTimeout, JWKSInvalid and its bare JOSEError (a status other than 200, a body that is no JSON); fetch throws a
 * TypeError when the network fails. A key id the set lacks, or holds twice, is a JOSEError subclass and the token's fault.
 */
function failedToGetKeys(error: unknown): boolean {
  if (!(error instanceof errors.JOSEError)) return true;
  return error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid || error.constructor === errors.JOSEError;
}

// Only the resolver is wrapped: the same jose errors from the signature or claim checks are always the token's fault.
const telling = (getKey: JWTVerifyGetKey): JWTVerifyGetKey =>
  async (header, token) => {
    try {
      return await getKey(header, token);
    } catch (error) {
      throw failedToGetKeys(error) ? new SigningKeysUnavailable(error) : error;
    }
  };

/** The token of "Authorization: Bearer <token>": scheme in any case, one space, nothing after the token. */
function bearerToken(header: string | undefined): string {
  if (!header) throw unauthorized("A bearer token is required", "Bearer");
  const token = /^bearer ([^ ]+)$/i.exec(header)?.[1];
  if (token === undefined) throw unauthorized("The Authorization header must be: Bearer <token>", "Bearer");
  return token;
}

const claimAt = (source: unknown, path: string): unknown =>
  path.split(".").reduce<unknown>((node, key) => (typeof node === "object" && node !== null ? (node as Record<string, unknown>)[key] : undefined), source);

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

// Token contract v2 (ADR-059): the tenant role is the group "/tenant-admin" or "/trader" of the token's organization.
// Keycloak would copy a role mapped on such a group into the realm roles of every organization, so the groups have
// none, and a tenant role among the realm roles is ignored.
const ROLE_OF_GROUP: ReadonlyMap<string, string> = new Map([
  ["/tenant-admin", "tenant-admin"],
  ["/trader", "trader"],
]);
const TENANT_ROLES: ReadonlySet<string> = new Set(ROLE_OF_GROUP.values());

/** [alias, groups] of each organization: the claim is an object keyed by alias, a list of aliases or one alias. */
function organizationsOf(claim: unknown): [string, string[]][] {
  if (typeof claim === "string") return [[claim, []]];
  if (Array.isArray(claim)) return strings(claim).map((alias) => [alias, []]);
  if (typeof claim === "object" && claim !== null) return Object.entries(claim).map(([alias, entry]) => [alias, strings(claimAt(entry, "groups"))]);
  return [];
}

function callerOf(payload: JWTPayload, options: AuthOptions): AuthContext {
  if (!payload.sub) throw unauthorized("The token has no subject");
  const organizations = organizationsOf(claimAt(payload, options.tenantClaim));
  if (organizations.length > 1) throw unauthorized("The token belongs to more than one organization");
  const [alias = null, groups = []] = organizations[0] ?? [];
  // Both groups at once name no role.
  const tenantRoles = new Set(groups.flatMap((group) => ROLE_OF_GROUP.get(group) ?? []));
  const realmRoles = strings(claimAt(payload, options.rolesClaim)).filter((role) => !TENANT_ROLES.has(role));
  const email = payload["email"];
  return {
    userId: payload.sub,
    roles: [...realmRoles, ...(tenantRoles.size === 1 ? tenantRoles : [])],
    tenantId: alias,
    email: typeof email === "string" && email.length > 0 ? email : null,
    emailVerified: payload["email_verified"] === true,
  };
}

/** onRequest hook: verifies the bearer token and puts the caller on the request and its logger. */
export function authenticate(options: AuthOptions) {
  const verifyOptions = { issuer: options.issuer, audience: options.audience, algorithms: ALGORITHMS };
  const getKey = telling(options.getKey);
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const token = bearerToken(request.headers.authorization);
    const { payload } = await jwtVerify(token, getKey, verifyOptions).catch((error: unknown) => {
      if (error instanceof SigningKeysUnavailable) {
        request.log.warn({ err: error.cause }, "The signing keys of the identity provider cannot be fetched");
        throw keysUnavailable();
      }
      // The reason only: the token itself never reaches a log line.
      request.log.info({ reason: error instanceof Error ? error.name : "unknown" }, "A token was rejected");
      throw unauthorized("The token is not valid");
    });
    const auth = callerOf(payload, options);
    request.auth = auth;
    request.log = reply.log = request.log.child({ userId: auth.userId, tenantId: auth.tenantId });
  };
}

export function requireAuth(request: FastifyRequest): AuthContext {
  if (request.auth) return request.auth;
  throw unauthorized("A bearer token is required", "Bearer");
}

/**
 * The tenant label of the request metrics: the tenant of the token this service verified, or null. `request.auth` is
 * set only once the token check has passed, so a request with a rejected token or none has no tenant.
 */
export function tenantOfRequest(request: FastifyRequest): string | null {
  return request.auth?.tenantId ?? null;
}

const forbidden = (role: string): HttpError => new HttpError(403, "forbidden", `The ${role} role is required`);

export function requirePlatformAdmin(request: FastifyRequest): void {
  if (!requireAuth(request).roles.includes("platform-admin")) throw forbidden("platform-admin");
}

/**
 * The endpoints of one tenant. A path id other than the token's tenant is a 404, so another tenant's existence stays
 * hidden (plan section 9); the role is checked after that. Returns the tenant id, always the token's.
 */
export function requireTenantAdmin(request: FastifyRequest<{ Params: { id: string } }>): string {
  const { tenantId, roles } = requireAuth(request);
  if (tenantId === null || tenantId.toLowerCase() !== request.params.id.toLowerCase()) {
    throw new HttpError(404, "not_found", "No such resource");
  }
  if (!roles.includes("tenant-admin")) throw forbidden("tenant-admin");
  return tenantId;
}

export type RequestHook = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

// Async hooks: Fastify waits for the promise, and the thrown error becomes the answer.
export const platformAdminHook = (request: FastifyRequest): Promise<void> => Promise.resolve().then(() => requirePlatformAdmin(request));

export const tenantAdminHook = (request: FastifyRequest<{ Params: { id: string } }>): Promise<void> =>
  Promise.resolve().then(() => {
    requireTenantAdmin(request);
  });
