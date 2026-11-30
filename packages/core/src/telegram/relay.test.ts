import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RelaykitError } from "../errors";
import { createRequestStore } from "../store";
import type { Relay } from "../types";
import type {
  EditMessageTextParams,
  SendMessageParams,
  TelegramApi,
  TelegramCallbackQuery,
  TelegramMessage,
  TelegramUpdate,
} from "./api";
import { createTelegramRelay } from "./relay";

const CHAT_ID = "1001";
const OTHER_CHAT_ID = 2002;
const NO_WAIT = { waitSeconds: 0 };
const SHORT_WAIT = { waitSeconds: 2 };
const human = { id: 7, is_bot: false, first_name: "Human" };
const chat = (id: number) => ({ id, type: "private" });

/** In-memory stand-in for the Telegram Bot API. */
function createFakeTelegram() {
  const sent: SendMessageParams[] = [];
  const edits: EditMessageTextParams[] = [];
  const callbackAnswers: { callback_query_id: string; text?: string }[] = [];
  const reactions: { message_id: number }[] = [];
  let queue: TelegramUpdate[] = [];
  let nextMessageId = 500;
  let nextUpdateId = 1;

  const api: TelegramApi = {
    botId: "42",
    getMe: async () => ({ id: 42, is_bot: true, first_name: "Relay", username: "relay_bot" }),
    sendMessage: async (params) => {
      sent.push(params);
      return {
        message_id: nextMessageId++,
        chat: { id: Number(params.chat_id), type: "private" },
      };
    },
    editMessageText: async (params) => {
      edits.push(params);
      return true;
    },
    answerCallbackQuery: async (params) => {
      callbackAnswers.push(params);
      return true;
    },
    setMessageReaction: async (params) => {
      reactions.push(params);
      return true;
    },
    getUpdates: async (params) => {
      const updates = queue.filter((update) => update.update_id >= (params.offset ?? 0));
      queue = [];
      if (updates.length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { updates };
      }
      return { updates, nextOffset: Math.max(...updates.map((update) => update.update_id)) + 1 };
    },
  };

  return {
    api,
    sent,
    edits,
    callbackAnswers,
    reactions,
    lastSentMessageId: () => nextMessageId - 1,
    sendText(text: string, options: { replyTo?: number; chatId?: number } = {}) {
      const message: TelegramMessage = {
        message_id: 9000 + nextUpdateId,
        chat: chat(options.chatId ?? Number(CHAT_ID)),
        from: human,
        text,
        ...(options.replyTo !== undefined && { reply_to_message: { message_id: options.replyTo } }),
      };
      queue.push({ update_id: nextUpdateId++, message });
    },
    press(messageId: number, data: string, options: { chatId?: number } = {}) {
      const query: TelegramCallbackQuery = {
        id: `cb${nextUpdateId}`,
        from: human,
        message: { message_id: messageId, chat: chat(options.chatId ?? Number(CHAT_ID)) },
        data,
      };
      queue.push({ update_id: nextUpdateId++, callback_query: query });
    },
  };
}

let home: string;
let telegram: ReturnType<typeof createFakeTelegram>;
let relay: Relay;

function makeRelay(options: { requestTtlHours?: number } = {}) {
  return createTelegramRelay({
    botToken: "42:test-token-that-is-not-used-by-the-fake",
    chatId: CHAT_ID,
    label: "demo-project",
    home,
    api: telegram.api,
    store: createRequestStore(home),
    ...options,
  });
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "relaykit-test-"));
  telegram = createFakeTelegram();
  relay = makeRelay();
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("notify", () => {
  test("sends a labelled message without waiting", async () => {
    const result = await relay.notify({ message: "Deploy finished", level: "success" });

    expect(result.channel).toBe("telegram");
    expect(telegram.sent[0]?.text).toBe("✅ demo-project\n\nDeploy finished");
    expect(telegram.sent[0]?.disable_notification).toBe(false);
  });

  test("rejects an empty message", async () => {
    await expect(relay.notify({ message: "   " })).rejects.toThrow();
  });
});

describe("ask", () => {
  test("returns pending with a request ID when nobody answers in time", async () => {
    const result = await relay.ask({ question: "Postgres or SQLite?" }, NO_WAIT);

    expect(result.status).toBe("pending");
    expect(result.requestId).toMatch(/^[a-f0-9]{8}$/);
    expect(result.waitedSeconds).toBe(0);
    expect(telegram.sent[0]?.reply_markup).toEqual({
      force_reply: true,
      input_field_placeholder: "Your answer",
    });
  });

  test("records a reply to the question message", async () => {
    const pending = await relay.ask({ question: "Postgres or SQLite?" }, NO_WAIT);
    telegram.sendText("Postgres", { replyTo: telegram.lastSentMessageId() });

    const result = await relay.checkReply(pending.requestId, SHORT_WAIT);

    expect(result).toMatchObject({ status: "answered", answer: "Postgres", kind: "ask" });
    expect(telegram.reactions).toHaveLength(1);
    expect(telegram.edits[0]?.text).toContain("💬 Postgres");
  });

  test("a plain message answers the only open question", async () => {
    const pending = await relay.ask({ question: "Which port?" }, NO_WAIT);
    telegram.sendText("8080");

    const result = await relay.checkReply(pending.requestId, SHORT_WAIT);

    expect(result).toMatchObject({ status: "answered", answer: "8080" });
  });

  test("a plain message is not guessed when several questions are open", async () => {
    const first = await relay.ask({ question: "First?" }, NO_WAIT);
    const second = await relay.ask({ question: "Second?" }, NO_WAIT);
    telegram.sendText("yes");

    const results = await Promise.all([
      relay.checkReply(first.requestId, { waitSeconds: 1 }),
      relay.checkReply(second.requestId, { waitSeconds: 1 }),
    ]);

    expect(results.map((result) => result.status)).toEqual(["pending", "pending"]);
    expect(telegram.sent.at(-1)?.text).toContain("2 questions are waiting");
  });

  test("an option button records that option", async () => {
    const pending = await relay.ask(
      { question: "Which database?", options: ["Postgres", "SQLite"] },
      NO_WAIT,
    );
    telegram.press(telegram.lastSentMessageId(), `rk:${pending.requestId}:1`);

    const result = await relay.checkReply(pending.requestId, SHORT_WAIT);

    expect(result).toMatchObject({ status: "answered", answer: "SQLite" });
    expect(telegram.callbackAnswers[0]?.text).toBe("Answered: SQLite");
  });

  test("ignores messages from other chats", async () => {
    const pending = await relay.ask({ question: "Which port?" }, NO_WAIT);
    telegram.sendText("6666", { chatId: OTHER_CHAT_ID });

    const result = await relay.checkReply(pending.requestId, { waitSeconds: 1 });

    expect(result.status).toBe("pending");
    expect(telegram.sent).toHaveLength(1);
  });
});

describe("confirm", () => {
  test("approve button approves", async () => {
    const pending = await relay.confirm({ question: "Run the migration?" }, NO_WAIT);
    telegram.press(telegram.lastSentMessageId(), `rk:${pending.requestId}:approve`);

    const result = await relay.checkReply(pending.requestId, SHORT_WAIT);

    expect(result).toMatchObject({ status: "approved", kind: "confirm" });
    expect(telegram.edits[0]?.text).toContain("✅ Approved");
  });

  test("deny button denies", async () => {
    const pending = await relay.confirm({ question: "Force-push main?" }, NO_WAIT);
    telegram.press(telegram.lastSentMessageId(), `rk:${pending.requestId}:deny`);

    expect((await relay.checkReply(pending.requestId, SHORT_WAIT)).status).toBe("denied");
  });

  test("a button press from another chat does not approve", async () => {
    const pending = await relay.confirm({ question: "Delete the bucket?" }, NO_WAIT);
    telegram.press(telegram.lastSentMessageId(), `rk:${pending.requestId}:approve`, {
      chatId: OTHER_CHAT_ID,
    });

    const result = await relay.checkReply(pending.requestId, { waitSeconds: 1 });

    expect(result.status).toBe("pending");
    expect(telegram.callbackAnswers[0]?.text).toBe("This chat isn't allowed to answer.");
  });

  test("a typed reply does not approve", async () => {
    const pending = await relay.confirm({ question: "Deploy?" }, NO_WAIT);
    telegram.sendText("yes", { replyTo: telegram.lastSentMessageId() });

    const result = await relay.checkReply(pending.requestId, { waitSeconds: 1 });

    expect(result.status).toBe("pending");
    expect(telegram.sent.at(-1)?.text).toContain("Approve or Deny");
  });

  test("a second press can't change the decision", async () => {
    const pending = await relay.confirm({ question: "Deploy?" }, NO_WAIT);
    const messageId = telegram.lastSentMessageId();
    telegram.press(messageId, `rk:${pending.requestId}:deny`);
    telegram.press(messageId, `rk:${pending.requestId}:approve`);

    const result = await relay.checkReply(pending.requestId, SHORT_WAIT);
    await relay.checkReply(pending.requestId, { waitSeconds: 1 });

    expect(result.status).toBe("denied");
    expect((await relay.checkReply(pending.requestId, NO_WAIT)).status).toBe("denied");
  });

  test("unanswered requests expire", async () => {
    const expiring = makeRelay({ requestTtlHours: 0 });
    const result = await expiring.confirm({ question: "Deploy?" }, NO_WAIT);

    expect(result.status).toBe("expired");
  });
});

describe("check_reply", () => {
  test("rejects malformed request IDs", async () => {
    await expect(relay.checkReply("../../etc/passwd", NO_WAIT)).rejects.toThrow();
  });

  test("reports unknown request IDs as not found", async () => {
    const error = await relay.checkReply("deadbeef", NO_WAIT).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RelaykitError);
    expect((error as RelaykitError).code).toBe("not_found");
  });

  test("another process can record the answer through the shared store", async () => {
    const pending = await relay.ask({ question: "Which port?" }, NO_WAIT);
    const otherProcess = makeRelay();
    telegram.sendText("3000", { replyTo: telegram.lastSentMessageId() });

    // A different relay instance (as in another agent session) reads the update…
    await otherProcess.checkReply(pending.requestId, SHORT_WAIT);

    // …and the original asker sees the answer without polling Telegram again.
    expect(await relay.checkReply(pending.requestId, NO_WAIT)).toMatchObject({
      status: "answered",
      answer: "3000",
    });
  });
});
