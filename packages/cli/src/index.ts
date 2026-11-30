#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";

import { Command, InvalidArgumentError, Option } from "commander";

import {
  createRequestStore,
  createTelegramApi,
  createTelegramRelay,
  defaultLabel,
  discoverTelegramChat,
  isValidBotToken,
  loadTelegramConfig,
  notifyLevels,
  relaykitHome,
  removeTelegramConfig,
  resolveTelegramSettings,
  RelaykitError,
  saveTelegramConfig,
  TelegramApiError,
  toRelaykitError,
  type ConfigSource,
  type NotifyLevel,
  type ReplyResult,
} from "@yashpd6634/relaykit-core";

const VERSION = "0.1.0";

/** Exit codes, so scripts can branch: `relaykit confirm "Deploy?" && ./deploy.sh` */
const EXIT = { ok: 0, error: 1, noReply: 2, denied: 3 } as const;

const program = new Command()
  .name("relaykit")
  .description("Reach a human from scripts and AI agents, and wait for the answer.")
  .version(VERSION)
  .option("--json", "print results as JSON")
  .option(
    "--label <name>",
    "name shown on messages (default: RELAYKIT_LABEL or the current folder)",
  )
  .showHelpAfterError()
  .addHelpText(
    "after",
    `
Get started:
  relaykit telegram setup    connect your own Telegram bot (saves its token and your chat ID)

Environment (overrides the saved setup):
  TELEGRAM_BOT_TOKEN   bot token from @BotFather
  TELEGRAM_CHAT_ID     your chat ID with the bot
  RELAYKIT_LABEL       name shown on messages
  RELAYKIT_HOME        where config and pending requests live (default ~/.relaykit)

Exit codes for ask, confirm and check-reply:
  0 answered or approved   1 error   2 no reply yet   3 denied`,
  );

type GlobalOptions = { json?: boolean; label?: string };

const globals = () => program.opts<GlobalOptions>();

function print(value: unknown, human: string | undefined, stream: "stdout" | "stderr" = "stdout") {
  if (globals().json) {
    console.log(JSON.stringify(value));
  } else if (human !== undefined) {
    (stream === "stdout" ? console.log : console.error)(human);
  }
}

function parseSeconds(value: string): number {
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < 0) {
    throw new InvalidArgumentError("Expected a whole number of seconds (0 or more).");
  }
  return seconds;
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/** Ctrl+C stops waiting and prints the request ID, so the answer can still be collected later. */
function interruptSignal(): AbortSignal {
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  return controller.signal;
}

function createRelay() {
  return createTelegramRelay({
    ...loadTelegramConfig(),
    label: globals().label?.trim() || defaultLabel(),
    home: relaykitHome(),
  });
}

function finishReply(result: ReplyResult) {
  switch (result.status) {
    case "answered":
      print(result, result.answer);
      process.exitCode = EXIT.ok;
      return;
    case "approved":
      print(result, "Approved.", "stderr");
      process.exitCode = EXIT.ok;
      return;
    case "denied":
      print(result, "Denied.", "stderr");
      process.exitCode = EXIT.denied;
      return;
    case "expired":
      print(result, `Request ${result.requestId} expired without a reply.`, "stderr");
      process.exitCode = EXIT.noReply;
      return;
    case "pending":
      print(
        result,
        `No reply yet. Check later with: relaykit check-reply ${result.requestId}`,
        "stderr",
      );
      process.exitCode = EXIT.noReply;
  }
}

const waitOption = (defaultSeconds: number) =>
  new Option("-w, --wait <seconds>", "how long to wait for the answer (0 = don't wait)")
    .argParser(parseSeconds)
    .default(defaultSeconds);

program
  .command("notify")
  .description("send a one-way message")
  .argument("<message...>", "message text")
  .addOption(
    new Option("-l, --level <level>", "icon to show").choices(notifyLevels).default("info"),
  )
  .option("--silent", "deliver without a notification sound")
  .action(async (words: string[], options: { level: NotifyLevel; silent?: boolean }) => {
    const result = await createRelay().notify({
      message: words.join(" "),
      level: options.level,
      silent: options.silent ?? false,
    });
    print(result, undefined);
  });

program
  .command("ask")
  .description("ask a question and print the answer")
  .argument("<question...>", "question text")
  .option("-o, --option <answer>", "suggested answer shown as a button (repeatable)", collect, [])
  .addOption(waitOption(300))
  .action(async (words: string[], options: { option: string[]; wait: number }) => {
    finishReply(
      await createRelay().ask(
        { question: words.join(" "), options: options.option },
        { waitSeconds: options.wait, signal: interruptSignal() },
      ),
    );
  });

program
  .command("confirm")
  .description("ask for approval; exits 0 only if approved")
  .argument("<question...>", "what needs approval")
  .addOption(waitOption(300))
  .action(async (words: string[], options: { wait: number }) => {
    finishReply(
      await createRelay().confirm(
        { question: words.join(" ") },
        { waitSeconds: options.wait, signal: interruptSignal() },
      ),
    );
  });

program
  .command("check-reply")
  .description("check the answer to an earlier ask or confirm")
  .argument("<requestId>", "ID printed when the request had no reply yet")
  .addOption(waitOption(0))
  .action(async (requestId: string, options: { wait: number }) => {
    finishReply(
      await createRelay().checkReply(requestId, {
        waitSeconds: options.wait,
        signal: interruptSignal(),
      }),
    );
  });

/** Reads a line from the terminal without echoing it, for secrets such as the bot token. */
async function promptSecret(question: string): Promise<string> {
  let muted = false;
  const output = new Writable({
    write(chunk, encoding, callback) {
      if (!muted) {
        process.stderr.write(chunk, encoding);
      }
      callback();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  rl.on("SIGINT", () => {
    rl.close();
    process.stderr.write("\n");
    process.exit(130);
  });

  try {
    const answer = rl.question(question);
    muted = true;
    return (await answer).trim();
  } finally {
    muted = false;
    rl.close();
    process.stderr.write("\n");
  }
}

type TokenChoice = { token: string; source: "flag" | "prompt" | ConfigSource };

async function chooseBotToken(flag: string | undefined): Promise<TokenChoice> {
  if (flag?.trim()) {
    return { token: flag.trim(), source: "flag" };
  }

  const settings = resolveTelegramSettings();
  if (settings.botToken && settings.botTokenSource) {
    return { token: settings.botToken, source: settings.botTokenSource };
  }

  if (!process.stdin.isTTY) {
    throw new RelaykitError(
      "config_missing",
      "No bot token given. Run setup in a terminal to be prompted, or pass --token.",
    );
  }

  console.error("Create a bot by messaging @BotFather on Telegram (send /newbot).");
  return { token: await promptSecret("Paste its bot token (hidden): "), source: "prompt" };
}

function describeSource(source?: ConfigSource): string {
  return source === "env" ? "from environment" : source === "file" ? "saved" : "not set";
}

const telegram = program.command("telegram").description("connect and manage your Telegram bot");

telegram
  .command("setup")
  .description("connect your own Telegram bot: checks the token, finds your chat and saves both")
  .option(
    "--token <token>",
    "bot token from @BotFather (omit it to be prompted, which keeps it out of shell history)",
  )
  .addOption(waitOption(120))
  .action(async (options: { token?: string; wait: number }) => {
    const { token, source } = await chooseBotToken(options.token);

    if (!isValidBotToken(token)) {
      throw new RelaykitError(
        "config_invalid",
        "That doesn't look like a bot token. It should look like 123456789:AA... (from @BotFather).",
      );
    }

    const api = createTelegramApi(token);
    const bot = await api.getMe().catch((error: unknown) => {
      if (error instanceof TelegramApiError && error.errorCode === 401) {
        throw new RelaykitError(
          "config_invalid",
          "Telegram rejected this bot token. Copy it again from @BotFather.",
        );
      }
      throw error;
    });
    const handle = bot.username ? `@${bot.username}` : bot.first_name;

    let configPath: string | undefined;
    if (source === "env") {
      console.error(`Using TELEGRAM_BOT_TOKEN from the environment (not saved). Bot: ${handle}`);
    } else {
      // A chat ID belongs to one bot, so switching bots clears the old one.
      const switching = resolveTelegramSettings().botToken !== token;
      configPath = saveTelegramConfig(
        switching ? { botToken: token, chatId: undefined } : { botToken: token },
      );
      console.error(`Connected to ${handle}. Token saved to ${configPath}`);
    }

    if (bot.username) {
      console.error(
        `\nNow open https://t.me/${bot.username} and send it any message (for example /start).`,
      );
    }
    console.error(`Waiting up to ${options.wait}s…`);

    const chat = await discoverTelegramChat({
      api,
      store: createRequestStore(relaykitHome()),
      timeoutSeconds: options.wait,
      signal: interruptSignal(),
    });

    if (!chat) {
      print(
        { ok: false, bot: bot.username ?? null },
        "No message arrived. Run `relaykit telegram setup` again and message the bot.",
        "stderr",
      );
      process.exitCode = EXIT.noReply;
      return;
    }

    configPath = saveTelegramConfig({ chatId: chat.chatId });
    print(
      { ok: true, bot: bot.username ?? null, ...chat, configPath },
      `\nFound your ${chat.chatType} chat "${chat.name}" (chat ID ${chat.chatId}). Saved to ${configPath}\n\nYou're set. Try: relaykit notify "Hello from relaykit"\nMCP clients need no token in their config: just run relaykit-mcp.`,
    );
    if (chat.chatType !== "private") {
      console.error(
        "\nNote: anyone in a group chat can answer. Use a private chat with the bot for approvals.",
      );
    }
  });

telegram
  .command("status")
  .description("show which bot and chat relaykit will use")
  .action(async () => {
    const settings = resolveTelegramSettings();
    let bot: string | undefined;
    let tokenProblem: string | undefined;
    if (settings.botToken) {
      try {
        const me = await createTelegramApi(settings.botToken).getMe();
        bot = me.username ? `@${me.username}` : me.first_name;
      } catch (error) {
        tokenProblem = toRelaykitError(error).message;
      }
    }

    const ready = bot !== undefined && settings.chatId !== undefined;
    print(
      {
        ready,
        configPath: settings.configPath,
        bot: bot ?? null,
        botTokenSource: settings.botTokenSource ?? null,
        chatId: settings.chatId ?? null,
        chatIdSource: settings.chatIdSource ?? null,
        ...(tokenProblem && { error: tokenProblem }),
      },
      [
        `Bot:     ${bot ?? (tokenProblem ? `problem: ${tokenProblem}` : "not set")}${settings.botToken ? ` (${describeSource(settings.botTokenSource)})` : ""}`,
        `Chat ID: ${settings.chatId ?? "not set"}${settings.chatId ? ` (${describeSource(settings.chatIdSource)})` : ""}`,
        `Config:  ${settings.configPath}`,
        ready ? "\nReady." : "\nNot ready. Run `relaykit telegram setup`.",
      ].join("\n"),
    );
    process.exitCode = ready ? EXIT.ok : EXIT.error;
  });

telegram
  .command("forget")
  .description("delete the saved bot token and chat ID from this computer")
  .action(() => {
    const removed = removeTelegramConfig();
    print(
      { removed },
      removed ? "Removed the saved Telegram bot token and chat ID." : "Nothing was saved.",
      "stderr",
    );
  });

await program.parseAsync(process.argv).catch((error: unknown) => {
  const { code, message } = toRelaykitError(error);
  if (globals().json) {
    console.log(JSON.stringify({ ok: false, error: { code, message } }));
  } else {
    console.error(`relaykit: ${message}`);
  }
  process.exitCode = EXIT.error;
});
