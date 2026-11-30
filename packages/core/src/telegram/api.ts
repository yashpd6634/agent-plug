import { z } from "zod";

import { RelaykitError } from "../errors";

const API_BASE = "https://api.telegram.org";
const REQUEST_TIMEOUT_SECONDS = 15;

/** The only update types relaykit reads. */
export const ALLOWED_UPDATES = ["message", "callback_query"];

export class TelegramApiError extends RelaykitError {
  readonly errorCode: number;
  readonly retryAfterSeconds?: number;

  constructor(method: string, errorCode: number, description: string, retryAfterSeconds?: number) {
    super("telegram_api", `Telegram ${method} failed (${errorCode}): ${description}`);
    this.name = "TelegramApiError";
    this.errorCode = errorCode;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

const envelopeSchema = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  description: z.string().optional(),
  error_code: z.number().optional(),
  parameters: z.object({ retry_after: z.number().optional() }).optional(),
});

export const telegramChatSchema = z.object({
  id: z.number(),
  type: z.string(),
  title: z.string().optional(),
  username: z.string().optional(),
  first_name: z.string().optional(),
  last_name: z.string().optional(),
});

export const telegramUserSchema = z.object({
  id: z.number(),
  is_bot: z.boolean(),
  first_name: z.string(),
  username: z.string().optional(),
});

export const telegramMessageSchema = z.object({
  message_id: z.number(),
  chat: telegramChatSchema,
  from: telegramUserSchema.optional(),
  text: z.string().optional(),
  reply_to_message: z.object({ message_id: z.number() }).optional(),
});

export const telegramCallbackQuerySchema = z.object({
  id: z.string(),
  from: telegramUserSchema,
  message: z.object({ message_id: z.number(), chat: telegramChatSchema }).optional(),
  data: z.string().optional(),
});

export const telegramUpdateSchema = z.object({
  update_id: z.number(),
  message: telegramMessageSchema.optional(),
  callback_query: telegramCallbackQuerySchema.optional(),
});

export type TelegramChat = z.infer<typeof telegramChatSchema>;
export type TelegramUser = z.infer<typeof telegramUserSchema>;
export type TelegramMessage = z.infer<typeof telegramMessageSchema>;
export type TelegramCallbackQuery = z.infer<typeof telegramCallbackQuerySchema>;
export type TelegramUpdate = z.infer<typeof telegramUpdateSchema>;

export type ReplyMarkup =
  | { inline_keyboard: { text: string; callback_data: string }[][] }
  | { force_reply: true; input_field_placeholder?: string };

export type SendMessageParams = {
  chat_id: string | number;
  text: string;
  reply_markup?: ReplyMarkup;
  disable_notification?: boolean;
  reply_parameters?: { message_id: number };
};

export type EditMessageTextParams = {
  chat_id: string | number;
  message_id: number;
  text: string;
  reply_markup?: ReplyMarkup;
};

export type GetUpdatesParams = {
  offset?: number;
  /** Long-poll timeout in seconds. */
  timeout: number;
  allowed_updates?: string[];
};

export type UpdateBatch = {
  updates: TelegramUpdate[];
  /** Offset that confirms every update in this batch, including ones relaykit couldn't parse. */
  nextOffset?: number;
};

const updateIdSchema = z.object({ update_id: z.number() });

/** A thin, validated client for the Telegram Bot API methods relaykit uses. */
export function createTelegramApi(botToken: string) {
  const scrub = (text: string) => text.replaceAll(botToken, "<bot-token>");

  async function call<T>(
    method: string,
    params: object,
    schema: z.ZodType<T>,
    options: { signal?: AbortSignal; timeoutSeconds?: number } = {},
  ): Promise<T> {
    const timeout = AbortSignal.timeout((options.timeoutSeconds ?? REQUEST_TIMEOUT_SECONDS) * 1000);
    let response: Response;

    try {
      response = await fetch(`${API_BASE}/bot${botToken}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params),
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      });
    } catch (error) {
      if (options.signal?.aborted) {
        throw error;
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new RelaykitError("network", scrub(`Could not reach Telegram (${method}): ${reason}`), {
        cause: error,
      });
    }

    const body = envelopeSchema.safeParse(await response.json().catch(() => undefined));

    if (!body.success) {
      throw new RelaykitError(
        "telegram_api",
        `Telegram ${method} returned an unexpected response (HTTP ${response.status}).`,
      );
    }

    if (!body.data.ok) {
      throw new TelegramApiError(
        method,
        body.data.error_code ?? response.status,
        scrub(body.data.description ?? "Unknown error"),
        body.data.parameters?.retry_after,
      );
    }

    return schema.parse(body.data.result);
  }

  return {
    /** The numeric part of the token. Identifies the bot without revealing the secret. */
    botId: botToken.split(":")[0] ?? "",

    getMe: (signal?: AbortSignal) => call("getMe", {}, telegramUserSchema, { signal }),

    sendMessage: (params: SendMessageParams) => call("sendMessage", params, telegramMessageSchema),

    editMessageText: (params: EditMessageTextParams) =>
      call("editMessageText", params, z.unknown()),

    answerCallbackQuery: (params: { callback_query_id: string; text?: string }) =>
      call("answerCallbackQuery", params, z.unknown()),

    setMessageReaction: (params: { chat_id: string | number; message_id: number; emoji: string }) =>
      call(
        "setMessageReaction",
        {
          chat_id: params.chat_id,
          message_id: params.message_id,
          reaction: [{ type: "emoji", emoji: params.emoji }],
        },
        z.unknown(),
      ),

    async getUpdates(params: GetUpdatesParams, signal?: AbortSignal): Promise<UpdateBatch> {
      const raw = await call("getUpdates", params, z.array(z.unknown()), {
        signal,
        timeoutSeconds: params.timeout + REQUEST_TIMEOUT_SECONDS,
      });
      const updates: TelegramUpdate[] = [];
      let lastUpdateId: number | undefined;

      for (const item of raw) {
        const id = updateIdSchema.safeParse(item);
        if (!id.success) {
          continue;
        }
        lastUpdateId = Math.max(lastUpdateId ?? id.data.update_id, id.data.update_id);

        // One malformed update must never block the ones after it.
        const update = telegramUpdateSchema.safeParse(item);
        if (update.success) {
          updates.push(update.data);
        }
      }

      return { updates, nextOffset: lastUpdateId === undefined ? undefined : lastUpdateId + 1 };
    },
  };
}

export type TelegramApi = ReturnType<typeof createTelegramApi>;
