import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { codedError } from "./errors.js";

interface ScryptParameters {
  N: number;
  r: number;
  p: number;
  maxmem: number;
}

export interface PasswordRecord {
  algorithm: "scrypt";
  salt: string;
  hash: string;
  params?: ScryptParameters;
}

const MiB = 1024 * 1024;
const KEY_BYTES = 64;
const SALT_BYTES = 16;
// Records predating explicit params must still verify using the old settings.
const legacy: ScryptParameters = { N: 16_384, r: 8, p: 1, maxmem: 64 * MiB };
const current: ScryptParameters = { N: 32_768, r: 8, p: 3, maxmem: 64 * MiB };

export function normalizePassword(value: unknown, confirmation: unknown): string {
  if (typeof value !== "string" || value.length < 10 || value.length > 128) {
    throw codedError(400, "PASSWORD_INVALID", "密码长度应为 10 到 128 个字符");
  }
  if (value !== confirmation) throw codedError(400, "PASSWORD_MISMATCH", "两次输入的密码不一致");
  return value;
}

function validBytes(value: unknown, size: number): value is string {
  if (typeof value !== "string" || value.length !== Math.ceil(size / 3) * 4) return false;
  const bytes = Buffer.from(value, "base64");
  return bytes.length === size && bytes.toString("base64") === value;
}

function validParameters(params: ScryptParameters): boolean {
  if (!params || typeof params !== "object") return false;
  const { N, r, p, maxmem } = params;
  return Number.isSafeInteger(N) && N >= legacy.N && N <= 1_048_576 && (N & (N - 1)) === 0
    && Number.isSafeInteger(r) && r >= 1 && r <= 32
    && Number.isSafeInteger(p) && p >= 1 && p <= 16
    && Number.isSafeInteger(maxmem) && maxmem >= 32 * MiB && maxmem <= 512 * MiB
    && maxmem > 128 * N * r;
}

export function isPasswordRecord(value: unknown): value is PasswordRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<PasswordRecord>;
  return record.algorithm === "scrypt" && validBytes(record.salt, SALT_BYTES) && validBytes(record.hash, KEY_BYTES)
    && (record.params === undefined || validParameters(record.params));
}

export function needsPasswordUpgrade(record: PasswordRecord): boolean {
  const params = record.params ?? legacy;
  // Only migrate a known previous default. Keep independently tuned costs.
  return params.N === legacy.N && params.r === legacy.r && params.p === legacy.p;
}

function derive(password: string, salt: Buffer, options: ScryptParameters): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_BYTES, options, (error, key) => error ? reject(error) : resolve(key));
  });
}

interface Waiting {
  memory: number;
  resume(): void;
}

/** Bound both libuv work and retained login requests across source IPs.
 * A historical high-memory record may run alone, without concurrent work. */
export class PasswordService {
  readonly #derive: typeof derive;
  readonly #waiting: Waiting[] = [];
  #running = 0;
  #memory = 0;

  constructor(deriveKey = derive) {
    this.#derive = deriveKey;
  }

  #dispatch(): void {
    while (this.#running < 2 && this.#waiting.length) {
      const first = this.#waiting[0]!;
      if (this.#running && this.#memory + first.memory > 128 * MiB) return;
      this.#waiting.shift();
      this.#running++;
      this.#memory += first.memory;
      first.resume();
    }
  }

  async #key(password: string, salt: Buffer, options: ScryptParameters): Promise<Buffer> {
    if (this.#waiting.length >= 16) throw codedError(503, "AUTH_BUSY", "认证请求过多，请稍后重试");
    const memory = options.maxmem;
    await new Promise<void>(resume => {
      this.#waiting.push({ memory, resume });
      this.#dispatch();
    });
    try {
      return await this.#derive(password, salt, options);
    } catch (error) {
      throw Object.assign(codedError(503, "AUTH_UNAVAILABLE", "认证服务暂不可用，请稍后重试"), { cause: error });
    } finally {
      this.#running--;
      this.#memory -= memory;
      this.#dispatch();
    }
  }

  async create(password: string): Promise<PasswordRecord> {
    const salt = randomBytes(SALT_BYTES);
    const hash = await this.#key(password, salt, current);
    return {
      algorithm: "scrypt",
      salt: salt.toString("base64"),
      hash: hash.toString("base64"),
      params: { ...current },
    };
  }

  async verify(password: unknown, record: PasswordRecord): Promise<boolean> {
    if (typeof password !== "string" || !password || password.length > 128) return false;
    const actual = await this.#key(password, Buffer.from(record.salt, "base64"), record.params ?? legacy);
    const expected = Buffer.from(record.hash, "base64");
    return expected.length === actual.length && timingSafeEqual(actual, expected);
  }
}
