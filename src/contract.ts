import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

import { heldSchema, historySchema, updateSchema } from "./engine.js";

export const statusSchema = z.object({
  plugins: z.string(),
  clis: z.boolean(),
  self: z.object({
    on: z.boolean(),
    automationId: z.string().nullable(),
    enabled: z.boolean(),
    problem: z.string().nullable(),
  }),
  idleMinutes: z.number(),
  idleForMs: z.number(),
  runningThreads: z.number(),
  lastCheckAt: z.number().nullable(),
  problems: z.array(z.string()),
  installing: updateSchema.nullable(),
  pending: z.array(updateSchema),
  held: z.array(heldSchema),
});
export type Status = z.infer<typeof statusSchema>;

export const rpcContract = defineRpcContract({
  status: {
    input: z.null(),
    output: z.object({ status: statusSchema, history: z.array(historySchema) }),
  },
  check: { input: z.null(), output: z.object({ ok: z.literal(true) }) },
  /** `releaseKey` of every update the user saw. */
  install: { input: z.object({ versions: z.array(z.string()) }), output: z.object({ ok: z.literal(true) }) },
});
