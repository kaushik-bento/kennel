import { z } from "zod";
import {
  AGENT_KINDS,
  APPROVAL_POLICIES,
  ATTENTION_SEVERITIES,
  KENNEL_EVENT_TYPES,
  PERMISSION_MODES,
  SANDBOX_MODES,
} from "./types.js";

export const permissionsSchema = z
  .object({
    permissionMode: z.enum(PERMISSION_MODES).optional(),
    allowedTools: z.array(z.string()).optional(),
    disallowedTools: z.array(z.string()).optional(),
    sandbox: z.enum(SANDBOX_MODES).optional(),
    approvalPolicy: z.enum(APPROVAL_POLICIES).optional(),
    networkAccess: z.boolean().optional(),
  })
  .strict();

export const createSessionSchema = z
  .object({
    repo: z.string().min(1),
    baseBranch: z.string().min(1),
    agent: z.enum(AGENT_KINDS),
    permissions: permissionsSchema.optional(),
    model: z.string().min(1).optional(),
    initialPrompt: z.string().min(1).optional(),
  })
  .strict();

export const sendPromptSchema = z
  .object({
    text: z.string().min(1),
    mode: z.enum(["queue", "steer"]),
    estimateId: z.string().min(1).optional(),
  })
  .strict();

export const finishSchema = z
  .object({
    commitMessage: z.string().min(1),
    openPr: z.boolean().optional(),
  })
  .strict();

export const getEventsSchema = z
  .object({
    sessionId: z.string().min(1),
    after: z.number().int().nonnegative().optional(),
    waitMs: z.number().int().nonnegative().max(60_000).optional(),
    includeRaw: z.boolean().optional(),
    types: z.array(z.enum(KENNEL_EVENT_TYPES)).optional(),
    limit: z.number().int().positive().max(500).optional(),
  })
  .strict();

export const listFlagsSchema = z
  .object({
    sessionId: z.string().min(1).optional(),
    unacknowledgedOnly: z.boolean().optional(),
    minSeverity: z.enum(ATTENTION_SEVERITIES).optional(),
  })
  .strict();

export const estimateTaskSchema = z
  .object({
    brief: z.string().min(1).max(200_000),
    repo: z.string().min(1).optional(),
    agent: z.enum(AGENT_KINDS).optional(),
    k: z.number().int().positive().max(25).optional(),
    sessionId: z.string().min(1).optional(),
    promptId: z.string().min(1).optional(),
  })
  .strict();

export const linkEstimateSchema = z
  .object({
    sessionId: z.string().min(1),
    promptId: z.string().min(1).optional(),
  })
  .strict();

export const backfillEstimatesSchema = z
  .object({
    replace: z.boolean().optional(),
  })
  .strict();
