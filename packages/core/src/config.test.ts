import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  configFilePath,
  loadTelegramConfig,
  readTelegramBotToken,
  removeTelegramConfig,
  resolveTelegramSettings,
  saveTelegramConfig,
} from "./config";
import { RelaykitError } from "./errors";

const TOKEN = "123456789:AAH-example-token-for-tests_0123";
const OTHER_TOKEN = "987654321:BBH-another-token-for-tests_9876";

let home: string;
let env: Record<string, string | undefined>;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "relaykit-config-"));
  env = { RELAYKIT_HOME: home };
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function errorCode(task: () => unknown): string | undefined {
  try {
    task();
  } catch (error) {
    return error instanceof RelaykitError ? error.code : "not a RelaykitError";
  }
  return undefined;
}

describe("saved config", () => {
  test("setup values are saved and loaded", () => {
    saveTelegramConfig({ botToken: TOKEN }, env);
    saveTelegramConfig({ chatId: "4242" }, env);

    expect(loadTelegramConfig(env)).toEqual({ botToken: TOKEN, chatId: "4242" });
    expect(resolveTelegramSettings(env)).toMatchObject({
      botTokenSource: "file",
      chatIdSource: "file",
    });
  });

  test("environment variables override saved values, one by one", () => {
    saveTelegramConfig({ botToken: TOKEN, chatId: "4242" }, env);
    env.TELEGRAM_BOT_TOKEN = OTHER_TOKEN;

    expect(loadTelegramConfig(env)).toEqual({ botToken: OTHER_TOKEN, chatId: "4242" });
    expect(resolveTelegramSettings(env)).toMatchObject({
      botTokenSource: "env",
      chatIdSource: "file",
    });
  });

  test("switching bots can clear the old chat ID", () => {
    saveTelegramConfig({ botToken: TOKEN, chatId: "4242" }, env);
    saveTelegramConfig({ botToken: OTHER_TOKEN, chatId: undefined }, env);

    expect(resolveTelegramSettings(env).chatId).toBeUndefined();
    expect(errorCode(() => loadTelegramConfig(env))).toBe("config_missing");
  });

  test("refuses to save malformed values", () => {
    expect(errorCode(() => saveTelegramConfig({ botToken: "nope" }, env))).toBe("config_invalid");
    expect(errorCode(() => saveTelegramConfig({ chatId: "@me" }, env))).toBe("config_invalid");
  });

  test("keeps unrelated settings in the file", async () => {
    await writeFile(configFilePath(env), JSON.stringify({ slack: { team: "T1" } }));

    saveTelegramConfig({ botToken: TOKEN }, env);
    removeTelegramConfig(env);

    expect(JSON.parse(await readFile(configFilePath(env), "utf8"))).toEqual({
      slack: { team: "T1" },
    });
  });

  test("forget deletes the saved token", () => {
    saveTelegramConfig({ botToken: TOKEN, chatId: "4242" }, env);

    expect(removeTelegramConfig(env)).toBe(true);
    expect(removeTelegramConfig(env)).toBe(false);
    expect(errorCode(() => readTelegramBotToken(env))).toBe("config_missing");
  });

  test.skipIf(process.platform === "win32")("the file is readable by its owner only", async () => {
    saveTelegramConfig({ botToken: TOKEN }, env);

    expect((await stat(configFilePath(env))).mode & 0o777).toBe(0o600);
  });

  test("a corrupt file gives a clear error", async () => {
    await writeFile(configFilePath(env), "{ not json");

    expect(errorCode(() => loadTelegramConfig(env))).toBe("config_invalid");
  });

  test("nothing configured asks the user to run setup", () => {
    expect(() => loadTelegramConfig(env)).toThrow(/relaykit telegram setup/);
  });

  test("error messages never contain the token", () => {
    saveTelegramConfig({ chatId: "4242" }, env);
    env.TELEGRAM_BOT_TOKEN = "123:short";

    expect(() => loadTelegramConfig(env)).toThrow(/^TELEGRAM_BOT_TOKEN doesn't look like/);
    expect(() => loadTelegramConfig(env)).not.toThrow(/123:short/);
  });
});
