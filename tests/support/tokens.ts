import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { JWTVerifyGetKey } from "jose";

export const ISSUER = "http://localhost:8081/realms/test";
export const AUDIENCE = "chance-test";
export const KEY_ID = "test-key";

export interface TokenOptions {
  sub?: string;
  /**
   * Shorthand of token contract v2: "trader" and "tenant-admin" become that group in every organization of
   * `organization`; any other role, such as "platform-admin", is a realm role.
   */
  roles?: string[];
  /** More groups of each organization, on top of those from `roles`. */
  groups?: string[];
  /** Realm roles exactly as given, tenant roles included (to prove they count for nothing). */
  realmAccessRoles?: string[];
  /**
   * A list of aliases goes out the way Keycloak's group mapper writes it: an object keyed by alias with the groups.
   * An object keyed by alias goes out as given, an entry without groups gets them. A string goes out as it is.
   */
  organization?: string[] | Record<string, unknown> | string;
  /** Merged in last, as they are: a token of a shape Keycloak would not send. */
  claims?: Record<string, unknown>;
  issuer?: string;
  audience?: string;
  /** Seconds from now; negative means expired already. */
  expiresIn?: number;
  /** The key id in the header; KEY_ID, the one jwks() publishes, by default. */
  kid?: string;
}

const GROUP_OF: ReadonlyMap<string, string> = new Map([
  ["trader", "/trader"],
  ["tenant-admin", "/tenant-admin"],
]);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function organizationClaim({ organization, roles = [], groups = [] }: TokenOptions): unknown {
  const all = [...roles.flatMap((role) => GROUP_OF.get(role) ?? []), ...groups];
  if (Array.isArray(organization)) return Object.fromEntries(organization.map((alias) => [alias, { groups: all }]));
  if (isObject(organization)) {
    return Object.fromEntries(Object.entries(organization).map(([alias, entry]) => [alias, isObject(entry) && "groups" in entry ? entry : { ...(isObject(entry) ? entry : {}), groups: all }]));
  }
  return organization;
}

/** A local key pair: the tokens are really signed and verified; only the JWKS download is left out (jwks() is its body). */
export async function createTestKeys() {
  const trusted = await generateKeyPair("RS256");
  const stranger = await generateKeyPair("RS256");
  const getKey: JWTVerifyGetKey = () => Promise.resolve(trusted.publicKey);

  async function sign(options: TokenOptions = {}, key = trusted.privateKey): Promise<string> {
    const realmRoles = [...(options.roles ?? []).filter((role) => !GROUP_OF.has(role)), ...(options.realmAccessRoles ?? [])];
    const claims: Record<string, unknown> = { realm_access: { roles: realmRoles } };
    if (options.organization !== undefined) claims["organization"] = organizationClaim(options);
    return new SignJWT({ ...claims, ...options.claims })
      .setProtectedHeader({ alg: "RS256", kid: options.kid ?? KEY_ID })
      .setSubject(options.sub ?? "user-1")
      .setIssuer(options.issuer ?? ISSUER)
      .setAudience(options.audience ?? AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + (options.expiresIn ?? 300))
      .sign(key);
  }

  /** Signed with a key the service does not trust. */
  const signWithOtherKey = (options: TokenOptions = {}) => sign(options, stranger.privateKey);

  /** What a key server publishes for the trusted key. */
  const jwks = async () => ({ keys: [{ ...(await exportJWK(trusted.publicKey)), kid: KEY_ID, alg: "RS256", use: "sig" }] });

  return { getKey, sign, signWithOtherKey, jwks };
}
