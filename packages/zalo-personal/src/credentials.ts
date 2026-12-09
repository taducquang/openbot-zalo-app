import type { Credentials } from "zca-js";
import { z } from "zod";

// Keep the entire session in one vault entry so a failed save cannot mix accounts.
export const sessionKey = "session";
const entry = z
  .looseObject({ value: z.string(), name: z.string().optional(), key: z.string().optional() })
  .refine((v) => Boolean(v.name || v.key));
const cookies = z.array(entry).min(1);
const schema = z.object({
  imei: z.string().min(1),
  userAgent: z.string().min(1),
  cookie: z.union([cookies, z.object({ url: z.string(), cookies })]),
  language: z.string().optional(),
});
export function readSession(raw: string): Credentials {
  // Browser and tough-cookie entries have different optional attributes. The SDK
  // consumes name/key, value and the original cookie metadata (not a header).
  const parsed = schema.parse(JSON.parse(raw));
  return parsed as Credentials;
}
