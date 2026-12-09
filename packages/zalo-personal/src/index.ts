import type { DriverContext, ProviderRuntime } from "../../core/src/types";
import { makeRuntime } from "./runtime";
import { client } from "./sdk";

export function createRuntime(ctx: DriverContext): ProviderRuntime {
  return makeRuntime(ctx, client());
}

export { readSession } from "./credentials";
