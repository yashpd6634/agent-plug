import type { AskInput, ConfirmInput, NotifyInput } from "./schemas";

export type RequestKind = "ask" | "confirm";

/**
 * - `pending`: no answer yet. Never treat this as approval.
 * - `answered`: an `ask` got a reply (see `answer`).
 * - `approved` / `denied`: the human's decision on a `confirm`.
 * - `expired`: nobody answered before the request expired.
 */
export type ReplyStatus = "pending" | "answered" | "approved" | "denied" | "expired";

export type ReplyResult = {
  requestId: string;
  kind: RequestKind;
  status: ReplyStatus;
  question: string;
  answer?: string;
  answeredAt?: string;
  waitedSeconds?: number;
};

export type NotifyResult = {
  channel: string;
  messageId: number;
  sentAt: string;
};

export type WaitOptions = {
  /** How long to wait for an answer before returning `pending`. 0 returns immediately. */
  waitSeconds: number;
  signal?: AbortSignal;
  onProgress?: (waitedSeconds: number, totalSeconds: number) => void;
};

/** A channel that can reach the human. Telegram is the first; Slack, email and push can implement the same shape. */
export interface Relay {
  readonly channel: string;
  notify(input: NotifyInput): Promise<NotifyResult>;
  ask(input: AskInput, wait: WaitOptions): Promise<ReplyResult>;
  confirm(input: ConfirmInput, wait: WaitOptions): Promise<ReplyResult>;
  checkReply(requestId: string, wait: WaitOptions): Promise<ReplyResult>;
}
