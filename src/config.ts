// Typed configuration from environment variables, checked once at start. A bad or missing setting stops the start
// with one message naming every problem; values are never printed (they may hold passwords).

const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"];

export interface AuthConfig {
  jwksUrl: string;
  issuer: string;
  audience: string;
  /** Dot path of the realm roles, e.g. "realm_access.roles". */
  rolesClaim: string;
  /** Dot path of the organization claim, e.g. "organization". */
  tenantClaim: string;
}

export interface Config {
  /** "local" allows in-memory replacements; any other value (default "production") requires every setting. */
  appEnv: string;
  isLocal: boolean;
  port: number;
  logLevel: string;
  auth: AuthConfig;
  /** How long the admin invite of a new tenant stays usable. */
  adminInviteTtlHours: number;
}

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid configuration:\n- ${problems.join("\n- ")}`);
    this.name = "ConfigError";
  }
}

// A local run verifies tokens as well, against a Keycloak on port 8081.
const LOCAL_AUTH: Readonly<Pick<AuthConfig, "jwksUrl" | "issuer" | "audience">> = {
  jwksUrl: "http://localhost:8081/realms/chance/protocol/openid-connect/certs",
  issuer: "http://localhost:8081/realms/chance",
  audience: "chance",
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];
  const text = (name: string): string | undefined => {
    const value = env[name]?.trim();
    return value ? value : undefined;
  };
  const integer = (name: string, fallback: number, min: number, max: number): number => {
    const raw = text(name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      problems.push(`${name} must be an integer from ${min} to ${max}`);
      return fallback;
    }
    return value;
  };

  const appEnv = text("APP_ENV") ?? "production";
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(appEnv)) problems.push("APP_ENV must be lowercase letters, digits and dashes");
  const isLocal = appEnv === "local";
  /** Production needs the value; a local run falls back to `local`. */
  const required = (name: string, local: string, what: string): string => {
    const value = text(name);
    if (value !== undefined) return value;
    if (!isLocal) problems.push(`${name} is required (${what}); only APP_ENV=local may leave it out`);
    return local;
  };
  const httpUrl = (name: string, value: string): string => {
    const protocol = URL.canParse(value) ? new URL(value).protocol : "";
    if (protocol !== "http:" && protocol !== "https:") problems.push(`${name} must be a URL starting with http:// or https://`);
    return value;
  };

  const logLevel = text("LOG_LEVEL") ?? "info";
  if (!LOG_LEVELS.includes(logLevel)) problems.push(`LOG_LEVEL must be one of: ${LOG_LEVELS.join(", ")}`);

  const auth: AuthConfig = {
    jwksUrl: httpUrl("AUTH_JWKS_URL", required("AUTH_JWKS_URL", LOCAL_AUTH.jwksUrl, "the JWKS URL of the identity provider")),
    issuer: required("AUTH_ISSUER", LOCAL_AUTH.issuer, "the issuer (iss) of the tokens"),
    audience: required("AUTH_AUDIENCE", LOCAL_AUTH.audience, "the audience (aud) of the tokens"),
    rolesClaim: text("AUTH_ROLES_CLAIM") ?? "realm_access.roles",
    tenantClaim: text("AUTH_TENANT_CLAIM") ?? "organization",
  };

  const config: Config = {
    appEnv,
    isLocal,
    port: integer("PORT", 8080, 1, 65535),
    logLevel,
    auth,
    adminInviteTtlHours: integer("INVITE_ADMIN_TTL_HOURS", 168, 1, 720),
  };
  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
