import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { sleep } from "./util";

const REQUEST_ID_PATTERN = /^[a-f0-9]{8}$/;
const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export const storedRequestSchema = z.object({
  id: z.string().regex(REQUEST_ID_PATTERN),
  kind: z.enum(["ask", "confirm"]),
  channel: z.literal("telegram"),
  botId: z.string(),
  chatId: z.string(),
  messageId: z.number(),
  label: z.string(),
  question: z.string(),
  options: z.array(z.string()).optional(),
  status: z.enum(["pending", "answered", "approved", "denied"]),
  answer: z.string().optional(),
  answeredAt: z.string().optional(),
  createdAt: z.string(),
  expiresAt: z.string(),
});

export type StoredRequest = z.infer<typeof storedRequestSchema>;

export function isRequestId(value: string): boolean {
  return REQUEST_ID_PATTERN.test(value);
}

export function newRequestId(): string {
  return randomBytes(4).toString("hex");
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined;
}

/** Missing or half-written files read as `undefined`. */
async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (errorCode(error) === "ENOENT" || error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Pending requests live on disk, one file per request, so that every relaykit process
 * (several agent sessions, the CLI) sees the same questions and answers. Whichever process
 * reads a reply from Telegram records it here, and the process that asked picks it up.
 */
export function createRequestStore(home: string, options: { retentionMs?: number } = {}) {
  const requestsDir = join(home, "requests");
  const retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
  let ready: Promise<unknown> | undefined;

  const ensureDirs = () => (ready ??= mkdir(requestsDir, { recursive: true, mode: 0o700 }));
  const requestPath = (id: string) => join(requestsDir, `${id}.json`);
  const offsetPath = (botId: string) => join(home, `telegram-${botId}.offset.json`);

  async function writeJson(path: string, value: unknown) {
    await ensureDirs();
    const temporaryPath = `${path}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });

    // Windows can briefly refuse the rename while another process is reading the file.
    for (let attempt = 1; ; attempt++) {
      try {
        await rename(temporaryPath, path);
        return;
      } catch (error) {
        const code = errorCode(error);
        if (attempt >= 5 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) {
          await rm(temporaryPath, { force: true });
          throw error;
        }
        await sleep(25 * attempt);
      }
    }
  }

  async function get(id: string): Promise<StoredRequest | undefined> {
    if (!isRequestId(id)) {
      return undefined;
    }
    const parsed = storedRequestSchema.safeParse(await readJson(requestPath(id)));
    return parsed.success ? parsed.data : undefined;
  }

  async function readOffset(botId: string): Promise<number | undefined> {
    const parsed = z.object({ offset: z.number() }).safeParse(await readJson(offsetPath(botId)));
    return parsed.success ? parsed.data.offset : undefined;
  }

  return {
    get,
    readOffset,

    async save(request: StoredRequest): Promise<void> {
      await writeJson(requestPath(request.id), storedRequestSchema.parse(request));
    },

    /** All stored requests. Requests older than the retention period are deleted along the way. */
    async list(): Promise<StoredRequest[]> {
      await ensureDirs();
      const names = await readdir(requestsDir);
      const cutoff = Date.now() - retentionMs;
      const requests: StoredRequest[] = [];

      for (const name of names) {
        const id = name.endsWith(".json") ? name.slice(0, -".json".length) : "";
        const request = await get(id);

        if (!request) {
          continue;
        }

        if (Date.parse(request.createdAt) < cutoff) {
          await rm(requestPath(id), { force: true });
          continue;
        }

        requests.push(request);
      }

      return requests;
    },

    /** Offsets only move forward, so two processes writing at once can't rewind each other. */
    async writeOffset(botId: string, offset: number): Promise<void> {
      const current = await readOffset(botId);
      if (current === undefined || offset > current) {
        await writeJson(offsetPath(botId), { offset });
      }
    },
  };
}

export type RequestStore = ReturnType<typeof createRequestStore>;
