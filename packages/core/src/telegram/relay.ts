import { RelaykitError } from "../errors";
import {
  askInputSchema,
  confirmInputSchema,
  notifyInputSchema,
  requestIdSchema,
  type AskInput,
  type ConfirmInput,
  type NotifyInput,
} from "../schemas";
import { createRequestStore, newRequestId, type RequestStore, type StoredRequest } from "../store";
import type { NotifyResult, Relay, ReplyResult, RequestKind, WaitOptions } from "../types";
import { isAbortError, sleep } from "../util";
import {
  ALLOWED_UPDATES,
  createTelegramApi,
  TelegramApiError,
  type ReplyMarkup,
  type TelegramApi,
  type TelegramCallbackQuery,
  type TelegramMessage,
  type TelegramUpdate,
} from "./api";

export type TelegramRelayOptions = {
  botToken: string;
  /** The only chat whose messages and button presses are accepted. */
  chatId: string;
  /** Shown on every message so the human knows which project is asking. */
  label: string;
  /** Directory for the shared request store. */
  home: string;
  /** Unanswered requests expire after this long. Defaults to 24 hours. */
  requestTtlHours?: number;
  /** Overrides for tests. */
  api?: TelegramApi;
  store?: RequestStore;
};

/** Short enough that a waiting tool call notices a cancellation or deadline promptly. */
const MAX_POLL_SECONDS = 20;
const MAX_ANSWER_PREVIEW = 300;
const CALLBACK_PATTERN = /^rk:([a-f0-9]{8}):(approve|deny|\d{1,2})$/;
const LEVEL_ICONS = { info: "ℹ️", success: "✅", warning: "⚠️", error: "❌" } as const;

type RequestView = Pick<StoredRequest, "kind" | "label" | "question">;

function renderQuestion(request: RequestView): string {
  return request.kind === "ask"
    ? `❓ Question · ${request.label}\n\n${request.question}`
    : `⚠️ Approval needed · ${request.label}\n\n${request.question}`;
}

function preview(text: string): string {
  return text.length > MAX_ANSWER_PREVIEW ? `${text.slice(0, MAX_ANSWER_PREVIEW)}…` : text;
}

function isExpired(request: StoredRequest): boolean {
  return request.status === "pending" && Date.parse(request.expiresAt) <= Date.now();
}

function renderClosed(request: StoredRequest): string {
  const outcome =
    request.status === "approved"
      ? "✅ Approved"
      : request.status === "denied"
        ? "❌ Denied"
        : request.status === "answered"
          ? `💬 ${preview(request.answer ?? "")}`
          : "⌛ Expired without an answer";
  return `${renderQuestion(request)}\n\n${outcome}`;
}

function toResult(request: StoredRequest): ReplyResult {
  const result: ReplyResult = {
    requestId: request.id,
    kind: request.kind,
    status: isExpired(request) ? "expired" : request.status,
    question: request.question,
  };
  if (request.answer !== undefined) {
    result.answer = request.answer;
  }
  if (request.answeredAt !== undefined) {
    result.answeredAt = request.answeredAt;
  }
  return result;
}

function isTransient(error: unknown): boolean {
  if (error instanceof TelegramApiError) {
    return error.errorCode === 429 || error.errorCode >= 500;
  }
  return error instanceof RelaykitError && error.code === "network";
}

/** Cosmetic Telegram calls (reactions, hints, edits) must never fail the real work. */
async function bestEffort(task: Promise<unknown>): Promise<void> {
  try {
    await task;
  } catch {
    // Ignored on purpose.
  }
}

export function createTelegramRelay(options: TelegramRelayOptions): Relay {
  const api = options.api ?? createTelegramApi(options.botToken);
  const store = options.store ?? createRequestStore(options.home);
  const { chatId, label } = options;
  const botId = api.botId;
  const ttlMs = (options.requestTtlHours ?? 24) * 60 * 60 * 1000;
  let inflightPoll: Promise<void> | undefined;

  const belongsHere = (request: StoredRequest) =>
    request.botId === botId && request.chatId === chatId;

  const hint = (text: string, replyTo?: number) =>
    bestEffort(
      api.sendMessage({
        chat_id: chatId,
        text,
        ...(replyTo !== undefined && { reply_parameters: { message_id: replyTo } }),
      }),
    );

  async function close(
    request: StoredRequest,
    status: "answered" | "approved" | "denied",
    answer?: string,
  ): Promise<void> {
    const closed: StoredRequest = {
      ...request,
      status,
      answer,
      answeredAt: new Date().toISOString(),
    };
    await store.save(closed);
    // Editing without reply_markup also removes the buttons.
    await bestEffort(
      api.editMessageText({
        chat_id: chatId,
        message_id: request.messageId,
        text: renderClosed(closed),
      }),
    );
  }

  async function handleMessage(message: TelegramMessage): Promise<void> {
    // Only the configured chat may answer. Everything else is dropped without a response.
    if (String(message.chat.id) !== chatId || message.from?.is_bot) {
      return;
    }

    const text = message.text?.trim();
    if (!text) {
      return;
    }

    if (/^\/start\b/.test(text)) {
      await hint(
        "relaykit is connected to this chat. Questions and approvals from your agents will appear here.",
      );
      return;
    }

    const requests = (await store.list()).filter(belongsHere);
    const open = requests.filter((request) => request.status === "pending" && !isExpired(request));
    const replyTo = message.reply_to_message?.message_id;
    let target: StoredRequest | undefined;

    if (replyTo !== undefined) {
      const replied = requests.find((request) => request.messageId === replyTo);
      if (!replied) {
        await hint("That message isn't waiting for an answer.", message.message_id);
        return;
      }
      if (!open.includes(replied)) {
        await hint("That request is already closed.", message.message_id);
        return;
      }
      if (replied.kind === "confirm") {
        await hint("Please use the Approve or Deny button on that message.", message.message_id);
        return;
      }
      target = replied;
    } else {
      const asks = open.filter((request) => request.kind === "ask");
      if (asks.length !== 1) {
        await hint(
          asks.length > 1
            ? `${asks.length} questions are waiting. Reply directly to the one you're answering (swipe left on it, or long-press → Reply).`
            : open.length > 0
              ? "Use the Approve or Deny buttons to answer."
              : "Nothing is waiting for an answer right now.",
        );
        return;
      }
      target = asks[0];
    }

    if (target) {
      await close(target, "answered", text);
      await bestEffort(
        api.setMessageReaction({ chat_id: chatId, message_id: message.message_id, emoji: "👍" }),
      );
    }
  }

  async function handleCallback(query: TelegramCallbackQuery): Promise<void> {
    const reply = (text?: string) =>
      bestEffort(api.answerCallbackQuery({ callback_query_id: query.id, ...(text && { text }) }));

    if (!query.message || String(query.message.chat.id) !== chatId) {
      await reply("This chat isn't allowed to answer.");
      return;
    }

    const match = CALLBACK_PATTERN.exec(query.data ?? "");
    if (!match) {
      await reply();
      return;
    }

    const [, id, action] = match;
    const request = await store.get(id);

    if (!request || !belongsHere(request)) {
      await reply("This request no longer exists.");
      return;
    }

    if (isExpired(request)) {
      await reply("This request expired.");
      await bestEffort(
        api.editMessageText({
          chat_id: chatId,
          message_id: request.messageId,
          text: renderClosed(request),
        }),
      );
      return;
    }

    if (request.status !== "pending") {
      await reply("Already answered.");
      return;
    }

    if (request.kind === "confirm" && (action === "approve" || action === "deny")) {
      const approved = action === "approve";
      await close(request, approved ? "approved" : "denied");
      await reply(approved ? "Approved ✅" : "Denied ❌");
      return;
    }

    const option = request.kind === "ask" ? request.options?.[Number(action)] : undefined;
    if (option === undefined) {
      await reply();
      return;
    }

    await close(request, "answered", option);
    await reply(`Answered: ${preview(option)}`);
  }

  async function handleUpdate(update: TelegramUpdate): Promise<void> {
    try {
      if (update.message) {
        await handleMessage(update.message);
      } else if (update.callback_query) {
        await handleCallback(update.callback_query);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`relaykit: could not handle Telegram update ${update.update_id}: ${reason}`);
    }
  }

  async function runPoll(timeoutSeconds: number, signal?: AbortSignal): Promise<void> {
    const offset = await store.readOffset(botId);
    let batch;

    try {
      batch = await api.getUpdates(
        { offset, timeout: timeoutSeconds, allowed_updates: ALLOWED_UPDATES },
        signal,
      );
    } catch (error) {
      if (error instanceof TelegramApiError && error.errorCode === 409) {
        if (/webhook/i.test(error.message)) {
          throw new RelaykitError(
            "telegram_api",
            "This bot has a webhook set, so relaykit can't read replies. Use a separate bot for relaykit, or remove the webhook with deleteWebhook.",
          );
        }
        // Another relaykit process is reading updates right now. It records answers in the
        // shared store, so back off and check the store again.
        await sleep(500 + Math.random() * 1000, signal);
        return;
      }
      throw error;
    }

    for (const update of batch.updates) {
      await handleUpdate(update);
    }

    if (batch.nextOffset !== undefined) {
      await store.writeOffset(botId, batch.nextOffset);
    }
  }

  /** Concurrent waits in one process share a single getUpdates call. */
  function pollOnce(timeoutSeconds: number, signal?: AbortSignal): Promise<void> {
    inflightPoll ??= runPoll(timeoutSeconds, signal).finally(() => {
      inflightPoll = undefined;
    });
    return inflightPoll;
  }

  async function waitFor(id: string, wait: WaitOptions): Promise<ReplyResult> {
    const startedAt = Date.now();
    const deadline = startedAt + Math.max(0, wait.waitSeconds) * 1000;
    const waited = () => Math.round((Date.now() - startedAt) / 1000);

    for (;;) {
      const request = await store.get(id);

      if (!request || !belongsHere(request)) {
        throw new RelaykitError(
          "not_found",
          `No request "${id}" for this chat. Request IDs come from ask or confirm, and are kept for 7 days.`,
        );
      }

      const result = toResult(request);
      const remainingMs = deadline - Date.now();

      if (result.status !== "pending" || remainingMs <= 0 || wait.signal?.aborted) {
        return result.status === "pending" ? { ...result, waitedSeconds: waited() } : result;
      }

      try {
        await pollOnce(Math.min(MAX_POLL_SECONDS, Math.ceil(remainingMs / 1000)), wait.signal);
      } catch (error) {
        // An abort from another caller sharing the poll just means: poll again.
        if (!isAbortError(error)) {
          if (!isTransient(error)) {
            throw error;
          }
          const retryMs =
            error instanceof TelegramApiError && error.retryAfterSeconds
              ? error.retryAfterSeconds * 1000
              : 2000;
          await sleep(Math.min(retryMs, deadline - Date.now()), wait.signal);
        }
      }

      wait.onProgress?.(waited(), wait.waitSeconds);
    }
  }

  async function createRequest(
    kind: RequestKind,
    question: string,
    buildMarkup: (id: string) => ReplyMarkup,
    footer: string,
    choices?: string[],
  ): Promise<string> {
    const id = newRequestId();
    const view: RequestView = { kind, label, question };
    const sent = await api.sendMessage({
      chat_id: chatId,
      text: `${renderQuestion(view)}\n\n${footer}`,
      reply_markup: buildMarkup(id),
    });
    const createdAt = new Date();

    await store.save({
      id,
      kind,
      channel: "telegram",
      botId,
      chatId,
      messageId: sent.message_id,
      label,
      question,
      ...(choices && { options: choices }),
      status: "pending",
      createdAt: createdAt.toISOString(),
      expiresAt: new Date(createdAt.getTime() + ttlMs).toISOString(),
    });

    return id;
  }

  return {
    channel: "telegram",

    async notify(input: NotifyInput): Promise<NotifyResult> {
      const { message, level, silent } = notifyInputSchema.parse(input);
      const sent = await api.sendMessage({
        chat_id: chatId,
        text: `${LEVEL_ICONS[level]} ${label}\n\n${message}`,
        disable_notification: silent,
      });
      return { channel: "telegram", messageId: sent.message_id, sentAt: new Date().toISOString() };
    },

    async ask(input: AskInput, wait: WaitOptions): Promise<ReplyResult> {
      const parsed = askInputSchema.parse(input);
      const { question } = parsed;
      const choices = parsed.options?.length ? parsed.options : undefined;
      const id = await createRequest(
        "ask",
        question,
        (requestId) =>
          choices
            ? {
                inline_keyboard: choices.map((text, index) => [
                  { text, callback_data: `rk:${requestId}:${index}` },
                ]),
              }
            : { force_reply: true, input_field_placeholder: "Your answer" },
        choices
          ? "↩️ Tap an answer, or reply to this message with your own."
          : "↩️ Reply to this message to answer.",
        choices,
      );
      return waitFor(id, wait);
    },

    async confirm(input: ConfirmInput, wait: WaitOptions): Promise<ReplyResult> {
      const { question } = confirmInputSchema.parse(input);
      const id = await createRequest(
        "confirm",
        question,
        (requestId) => ({
          inline_keyboard: [
            [
              { text: "✅ Approve", callback_data: `rk:${requestId}:approve` },
              { text: "❌ Deny", callback_data: `rk:${requestId}:deny` },
            ],
          ],
        }),
        "Nothing happens until you choose.",
      );
      return waitFor(id, wait);
    },

    async checkReply(requestId: string, wait: WaitOptions): Promise<ReplyResult> {
      return waitFor(requestIdSchema.parse(requestId), wait);
    },
  };
}
