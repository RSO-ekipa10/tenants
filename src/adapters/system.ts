import { randomBytes } from "node:crypto";
import { v7 as uuidv7 } from "uuid";
import type { Clock, IdGenerator } from "../usecases/ports.js";

export const systemClock: Clock = { now: () => new Date() };

// The service makes its ids (UUIDv7, time-ordered) instead of the database. An invite code is 24 random bytes,
// 32 characters of base64url.
export const randomIds: IdGenerator = {
  newId: () => uuidv7(),
  newInviteCode: () => randomBytes(24).toString("base64url"),
};
