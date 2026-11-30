import { RelaykitError } from "../errors";
import type { RequestStore } from "../store";
import { ALLOWED_UPDATES, TelegramApiError, type TelegramApi, type TelegramChat } from "./api";

export type DiscoveredChat = {
  chatId: string;
  chatType: string;
  name: string;
};

function chatName(chat: TelegramChat): string {
  if (chat.title) {
    return chat.title;
  }
  const fullName = [chat.first_name, chat.last_name].filter(Boolean).join(" ");
  return fullName || (chat.username ? `@${chat.username}` : String(chat.id));
}

/**
 * Waits for the first message sent to the bot and returns the chat it came from, so the user
 * can copy that chat ID into TELEGRAM_CHAT_ID. Used only during setup, while the user watches.
 */
export async function discoverTelegramChat(params: {
  api: TelegramApi;
  store: RequestStore;
  timeoutSeconds: number;
  signal?: AbortSignal;
}): Promise<DiscoveredChat | undefined> {
  const { api, store, signal } = params;
  const deadline = Date.now() + params.timeoutSeconds * 1000;
  let offset = await store.readOffset(api.botId);

  try {
    for (;;) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0 || signal?.aborted) {
        return undefined;
      }

      const batch = await api.getUpdates(
        {
          offset,
          timeout: Math.min(20, Math.ceil(remainingMs / 1000)),
          allowed_updates: ALLOWED_UPDATES,
        },
        signal,
      );
      offset = batch.nextOffset ?? offset;

      const message = batch.updates.find(
        (update) => update.message && !update.message.from?.is_bot,
      )?.message;

      if (message) {
        const chat: DiscoveredChat = {
          chatId: String(message.chat.id),
          chatType: message.chat.type,
          name: chatName(message.chat),
        };
        await api.sendMessage({
          chat_id: message.chat.id,
          text: `✅ relaykit found this chat. Your chat ID is ${chat.chatId}.\nSet TELEGRAM_CHAT_ID=${chat.chatId} to receive questions and approvals here.`,
        });
        return chat;
      }
    }
  } catch (error) {
    if (error instanceof TelegramApiError && error.errorCode === 409) {
      throw new RelaykitError(
        "telegram_api",
        /webhook/i.test(error.message)
          ? "This bot has a webhook set. Use a separate bot for relaykit, or remove the webhook with deleteWebhook."
          : "Another program is reading this bot's messages (for example a relaykit MCP server waiting for an answer). Stop it and run setup again.",
      );
    }
    throw error;
  } finally {
    if (offset !== undefined) {
      await store.writeOffset(api.botId, offset);
    }
  }
}
