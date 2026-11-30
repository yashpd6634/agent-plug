import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { z } from "zod";

import { RelaykitError } from "./errors";

export type Env = Record<string, string | undefined>;

export type TelegramConfig = {
  botToken: string;
  chatId: string;
};

/** Where a setting came from. Environment variables override the saved config file. */
export type ConfigSource = "env" | "file";

export type TelegramSettings = {
  configPath: string;
  botToken?: string;
  botTokenSource?: ConfigSource;
  chatId?: string;
  chatIdSource?: ConfigSource;
};

const BOT_TOKEN_PATTERN = /^\d+:[\w-]{20,}$/;
const CHAT_ID_PATTERN = /^-?\d+$/;

const savedTelegramSchema = z.object({
  botToken: z.string().optional(),
  chatId: z.string().optional(),
});

/** Unknown top-level keys are kept, so future channels can live in the same file. */
const configFileSchema = z.looseObject({
  telegram: savedTelegramSchema.optional(),
});

type ConfigFile = z.infer<typeof configFileSchema>;

export function isValidBotToken(value: string): boolean {
  return BOT_TOKEN_PATTERN.test(value);
}

export function isValidChatId(value: string): boolean {
  return CHAT_ID_PATTERN.test(value);
}

/** Directory for relaykit's config and pending requests (shared by every relaykit process). */
export function relaykitHome(env: Env = process.env): string {
  return env.RELAYKIT_HOME?.trim() || join(homedir(), ".relaykit");
}

export function configFilePath(env: Env = process.env): string {
  return join(relaykitHome(env), "config.json");
}

function readConfigFile(path: string): ConfigFile {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return {};
    }
    throw error;
  }

  try {
    return configFileSchema.parse(JSON.parse(text));
  } catch {
    throw new RelaykitError(
      "config_invalid",
      `${path} is not valid relaykit config. Fix it, or delete it and run \`relaykit telegram setup\`.`,
    );
  }
}

/** Writes the config file readable by the current user only. */
function writeConfigFile(path: string, config: ConfigFile): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporaryPath = `${path}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporaryPath, path);
  try {
    // `mode` only applies when a file is created; tighten an older file too.
    chmodSync(path, 0o600);
  } catch {
    // Not supported everywhere (e.g. some Windows file systems). The home directory still protects it.
  }
}

/** Saves Telegram settings. Pass `chatId: undefined` to clear a chat ID that belongs to another bot. */
export function saveTelegramConfig(
  update: { botToken?: string; chatId?: string },
  env: Env = process.env,
): string {
  if (update.botToken !== undefined && !isValidBotToken(update.botToken)) {
    throw new RelaykitError(
      "config_invalid",
      "That doesn't look like a bot token from @BotFather.",
    );
  }
  if (update.chatId !== undefined && !isValidChatId(update.chatId)) {
    throw new RelaykitError("config_invalid", "Chat IDs are numeric, such as 123456789.");
  }

  const path = configFilePath(env);
  const current = readConfigFile(path);
  writeConfigFile(path, { ...current, telegram: { ...current.telegram, ...update } });
  return path;
}

/** Deletes the saved Telegram settings. Returns false if there were none. */
export function removeTelegramConfig(env: Env = process.env): boolean {
  const path = configFilePath(env);
  const { telegram, ...rest } = readConfigFile(path);

  if (!telegram) {
    return false;
  }

  if (Object.keys(rest).length === 0) {
    rmSync(path, { force: true });
  } else {
    writeConfigFile(path, rest);
  }
  return true;
}

/** Resolves each setting from the environment first, then the saved config file. Doesn't validate. */
export function resolveTelegramSettings(env: Env = process.env): TelegramSettings {
  const configPath = configFilePath(env);
  const saved = readConfigFile(configPath).telegram ?? {};
  const settings: TelegramSettings = { configPath };

  const envToken = env.TELEGRAM_BOT_TOKEN?.trim();
  const savedToken = saved.botToken?.trim();
  if (envToken) {
    settings.botToken = envToken;
    settings.botTokenSource = "env";
  } else if (savedToken) {
    settings.botToken = savedToken;
    settings.botTokenSource = "file";
  }

  const envChatId = env.TELEGRAM_CHAT_ID?.trim();
  const savedChatId = saved.chatId?.trim();
  if (envChatId) {
    settings.chatId = envChatId;
    settings.chatIdSource = "env";
  } else if (savedChatId) {
    settings.chatId = savedChatId;
    settings.chatIdSource = "file";
  }

  return settings;
}

function describeSource(
  envName: string,
  label: string,
  source: ConfigSource | undefined,
  path: string,
): string {
  return source === "env" ? envName : `The ${label} saved in ${path}`;
}

export function readTelegramBotToken(env: Env = process.env): string {
  const settings = resolveTelegramSettings(env);

  if (!settings.botToken) {
    throw new RelaykitError(
      "config_missing",
      "No Telegram bot is set up. Run `relaykit telegram setup`, or set TELEGRAM_BOT_TOKEN.",
    );
  }

  if (!isValidBotToken(settings.botToken)) {
    throw new RelaykitError(
      "config_invalid",
      `${describeSource("TELEGRAM_BOT_TOKEN", "bot token", settings.botTokenSource, settings.configPath)} doesn't look like a bot token. It should look like 123456789:AA... (from @BotFather).`,
    );
  }

  return settings.botToken;
}

export function loadTelegramConfig(env: Env = process.env): TelegramConfig {
  const botToken = readTelegramBotToken(env);
  const settings = resolveTelegramSettings(env);

  if (!settings.chatId) {
    throw new RelaykitError(
      "config_missing",
      "No Telegram chat is set up. Run `relaykit telegram setup` and message your bot, or set TELEGRAM_CHAT_ID.",
    );
  }

  if (!isValidChatId(settings.chatId)) {
    throw new RelaykitError(
      "config_invalid",
      `${describeSource("TELEGRAM_CHAT_ID", "chat ID", settings.chatIdSource, settings.configPath)} must be a numeric chat ID such as 123456789. Run \`relaykit telegram setup\` to find it.`,
    );
  }

  return { botToken, chatId: settings.chatId };
}

/** Short name shown on every message so the human knows which project or agent is asking. */
export function defaultLabel(env: Env = process.env): string {
  return env.RELAYKIT_LABEL?.trim() || basename(process.cwd()) || "relaykit";
}

export function readIntegerEnv(
  env: Env,
  name: string,
  fallback: number,
  range: { min: number; max: number },
): number {
  const raw = env[name]?.trim();

  if (!raw) {
    return fallback;
  }

  const value = Number(raw);

  if (!Number.isInteger(value) || value < range.min || value > range.max) {
    throw new RelaykitError(
      "config_invalid",
      `${name} must be a whole number between ${range.min} and ${range.max}.`,
    );
  }

  return value;
}
