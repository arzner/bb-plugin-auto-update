import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

import { heldSchema, historySchema, updateSchema } from "./engine.js";

export const statusSchema = z.object({
  plugins: z.string(),
  clis: z.string(),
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

/** One row with a checkbox. */
const choiceSchema = z.object({ id: z.string(), name: z.string(), detail: z.string(), on: z.boolean() });
export type Choice = z.infer<typeof choiceSchema>;

export const choicesSchema = z.object({
  everyPlugin: z.boolean(),
  plugins: z.array(choiceSchema),
  clis: z.array(choiceSchema),
  problems: z.array(z.string()),
});
export type Choices = z.infer<typeof choicesSchema>;

export const rpcContract = defineRpcContract({
  status: {
    input: z.null(),
    output: z.object({ status: statusSchema, history: z.array(historySchema) }),
  },
  choices: { input: z.null(), output: choicesSchema },
  choose: {
    input: z.discriminatedUnion("target", [
      z.object({ target: z.literal("everyPlugin"), on: z.boolean() }),
      z.object({ target: z.enum(["plugin", "cli"]), id: z.string().min(1), on: z.boolean() }),
    ]),
    output: z.object({ ok: z.literal(true) }),
  },
  check: { input: z.null(), output: z.object({ ok: z.literal(true) }) },
  /** `releaseKey` of every update the user saw. */
  install: { input: z.object({ versions: z.array(z.string()) }), output: z.object({ ok: z.literal(true) }) },
});
