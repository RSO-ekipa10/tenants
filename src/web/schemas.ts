import { USER_ID_MAX_LENGTH } from "../usecases/support.js";

// JSON schemas of the routes: they check the input and shape the output. They follow contracts/openapi.yaml, and the
// contract tests compare the routes with that file.

const role = { type: "string", enum: ["trader", "tenant-admin"] } as const;
const uuid = { type: "string", format: "uuid" } as const;
const dateTime = { type: "string", format: "date-time" } as const;
const text = { type: "string" } as const;
const nullableText = { type: ["string", "null"] } as const;
// \p{Cc}: control characters, which have no business in a subject and would end up in logs and events.
const userId = { type: "string", minLength: 1, maxLength: USER_ID_MAX_LENGTH, pattern: "^[^\\p{Cc}]+$" } as const;

const fieldError = {
  type: "object",
  properties: { field: text, message: text },
} as const;

export const problemSchema = {
  type: "object",
  properties: {
    type: text,
    title: text,
    status: { type: "integer" },
    detail: text,
    instance: text,
    code: text,
    errors: { type: "array", items: fieldError },
    limit: { type: "integer" },
  },
} as const;

const errorResponses = { "4xx": problemSchema, "5xx": problemSchema } as const;

const tenant = {
  type: "object",
  properties: {
    id: uuid,
    name: text,
    slug: text,
    status: { type: "string", enum: ["active", "suspended"] },
    createdBy: text,
    createdAt: dateTime,
    statusVersion: { type: "integer" },
    suspendedAt: { type: ["string", "null"], format: "date-time" },
    suspendedReason: nullableText,
  },
} as const;

const invite = {
  type: "object",
  properties: { id: uuid, code: text, role, maxUses: { type: "integer" }, expiresAt: dateTime },
} as const;

const openInvite = {
  type: "object",
  properties: { id: uuid, role, usesLeft: { type: "integer" }, expiresAt: dateTime, createdBy: text, createdAt: dateTime },
} as const;

const tenantListItem = { type: "object", properties: { ...tenant.properties, memberCount: { type: "integer" } } } as const;

const member = {
  type: "object",
  properties: { userId: text, role, joinedAt: dateTime },
} as const;

const organization = {
  type: "object",
  properties: { alias: text, tenantId: uuid, name: text, slug: text, role, joinedAt: dateTime, status: { type: "string", enum: ["active", "suspended"] } },
} as const;

const membership = {
  type: "object",
  properties: { tenantId: uuid, userId: text, role, joinedAt: dateTime, updatedAt: dateTime },
} as const;

const pageQuery = {
  type: "object",
  additionalProperties: false,
  properties: {
    limit: { type: "integer", minimum: 1, maximum: 100 },
    cursor: { type: "string", minLength: 1, maxLength: 512 },
  },
} as const;

const pageOf = <Item>(items: Item) => ({ type: "object", properties: { items: { type: "array", items }, nextCursor: nullableText } }) as const;

const tenantIdParams = { type: "object", required: ["id"], properties: { id: uuid } } as const;

export const schemas = {
  createTenant: {
    body: {
      type: "object",
      additionalProperties: false,
      required: ["name", "slug"],
      properties: {
        name: { type: "string", minLength: 1, maxLength: 100 },
        slug: { type: "string", minLength: 3, maxLength: 40, pattern: "^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$" },
      },
    },
    response: { 201: { type: "object", properties: { tenant, membership } }, ...errorResponses },
  },
  listTenants: {
    querystring: { ...pageQuery, properties: { ...pageQuery.properties, status: { type: "string", enum: ["active", "suspended"] } } },
    response: { 200: pageOf(tenantListItem), ...errorResponses },
  },
  suspendTenant: {
    params: tenantIdParams,
    body: {
      type: "object",
      additionalProperties: false,
      required: ["reason"],
      properties: { reason: { type: "string", minLength: 1, maxLength: 500 } },
    },
    response: { 200: tenant, ...errorResponses },
  },
  reactivateTenant: {
    params: tenantIdParams,
    response: { 200: tenant, ...errorResponses },
  },
  getMe: {
    response: {
      200: {
        type: "object",
        properties: {
          userId: text,
          tenantId: nullableText,
          role: { type: ["string", "null"], enum: ["trader", "tenant-admin", null] },
          tenantStatus: { type: ["string", "null"], enum: ["active", "suspended", null] },
          tokenTenantId: nullableText,
          tokenNeedsRefresh: { type: "boolean" },
          identityPending: { type: "boolean" },
        },
      },
      ...errorResponses,
    },
  },
  listMyOrganizations: {
    querystring: pageQuery,
    response: {
      200: { type: "object", properties: { ...pageOf(organization).properties, identityPending: { type: "boolean" } } },
      ...errorResponses,
    },
  },
  createInvite: {
    params: tenantIdParams,
    body: {
      type: "object",
      additionalProperties: false,
      properties: {
        role,
        maxUses: { type: "integer", minimum: 1, maximum: 100 },
        expiresInHours: { type: "integer", minimum: 1, maximum: 720 },
      },
    },
    response: { 201: invite, ...errorResponses },
  },
  listInvites: {
    params: tenantIdParams,
    querystring: pageQuery,
    response: { 200: pageOf(openInvite), ...errorResponses },
  },
  revokeInvite: {
    params: { type: "object", required: ["id", "inviteId"], properties: { id: uuid, inviteId: uuid } },
    response: { 204: { type: "null" }, ...errorResponses },
  },
  listMembers: {
    params: tenantIdParams,
    querystring: { ...pageQuery, properties: { ...pageQuery.properties, role } },
    response: { 200: pageOf(member), ...errorResponses },
  },
  changeMemberRole: {
    params: { type: "object", required: ["id", "userId"], properties: { id: uuid, userId } },
    body: { type: "object", additionalProperties: false, required: ["role"], properties: { role } },
    response: { 200: membership, ...errorResponses },
  },
  shareJoin: {
    body: {
      type: "object",
      additionalProperties: false,
      required: ["token"],
      properties: { token: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" } },
    },
    response: {
      200: { type: "object", properties: { alias: text, tenantId: uuid, name: text, marketId: uuid, role, joined: { type: "boolean" } } },
      ...errorResponses,
    },
  },
  acceptInviteCode: {
    body: {
      type: "object",
      additionalProperties: false,
      required: ["code"],
      properties: { code: { type: "string", minLength: 16, maxLength: 128 } },
    },
    response: { 200: { type: "object", properties: { tenantId: uuid, role } }, ...errorResponses },
  },
  health: {
    response: { 200: { type: "object", properties: { status: text } }, ...errorResponses },
  },
} as const;
