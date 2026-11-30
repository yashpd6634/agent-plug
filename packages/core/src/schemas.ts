import { z } from "zod";

export const notifyLevels = ["info", "success", "warning", "error"] as const;

/** Telegram allows 4096 characters per message; leave room for the header and the recorded answer. */
const messageText = z.string().trim().min(1).max(3500);

export const notifyInputSchema = z.object({
  message: messageText.describe("What to tell the human. Keep it short and self-contained."),
  level: z
    .enum(notifyLevels)
    .default("info")
    .describe("Sets the icon: info, success, warning or error."),
  silent: z
    .boolean()
    .default(false)
    .describe("Deliver without a notification sound. Use for low-priority updates."),
});

export const askInputSchema = z.object({
  question: messageText.describe(
    "The question, with enough context to answer it from a phone without seeing your screen.",
  ),
  options: z
    .array(z.string().trim().min(1).max(64))
    .max(8)
    .optional()
    .describe("Suggested answers, shown as buttons. The human can still type a different answer."),
});

export const confirmInputSchema = z.object({
  question: messageText.describe(
    "The action that needs approval and what it will affect, e.g. 'Run the migration that drops the legacy_orders table on production?'",
  ),
});

export const requestIdSchema = z
  .string()
  .trim()
  .regex(/^[a-f0-9]{8}$/, "Request IDs are 8 hex characters, as returned by ask or confirm.");

export type NotifyLevel = (typeof notifyLevels)[number];
export type NotifyInput = z.input<typeof notifyInputSchema>;
export type AskInput = z.input<typeof askInputSchema>;
export type ConfirmInput = z.input<typeof confirmInputSchema>;
