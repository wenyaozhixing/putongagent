import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { withLockRetry } from "./atomic-write.js";

const scryptAsync = (password: string | Buffer, salt: string | Buffer, keylen: number, options: ScryptOptions): Promise<Buffer> =>
  new Promise((resolve, reject) => scrypt(password, salt, keylen, options, (error, derived) => (error ? reject(error) : resolve(derived as Buffer))));
const KEY_LENGTH = 64;
const SALT_LENGTH = 16;
/** scrypt cost. ~50ms on a laptop — an unlock should be noticeable but not painful; a per-request
 *  cost would be unacceptable, which is why the HTTP layer trades this one-off for a session token. */
const SCRYPT_COST = 16384;

interface PasswordRecord {
  salt: string;
  hash: string;
  updatedAt: string;
}

type PasswordFile = Record<string, PasswordRecord>;

/**
 * Per-Agent password, **platform-owned**（见 docs/详细设计/09 §8）.
 *
 * It deliberately lives **outside** any Agent workspace (`<agentsRoot>/.platform/passwords.json`):
 * a password is not an Agent asset, so the Agent cannot read, commit or self-evolve it, and a fork
 * never inherits the parent's lock. It is also skipped by `AgentRepository.list()` (dot entries).
 *
 * Only a salted scrypt hash is stored — never the password itself.
 */
export class AgentPasswordStore {
  /** Serializes every read-modify-write so two concurrent `set` calls cannot drop each other's names. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(readonly file: string) {}

  private run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.chain.then(task, task);
    this.chain = next.then(() => undefined, () => undefined);
    return next;
  }

  /** Names with a password set. Used by the HTTP guard and by the Agent list to render lock state. */
  async lockedNames(): Promise<Set<string>> {
    const data = await this.read();
    return new Set(Object.keys(data));
  }

  async isLocked(name: string): Promise<boolean> {
    const data = await this.read();
    return Object.prototype.hasOwnProperty.call(data, name);
  }

  /** Constant-time verification. An Agent without a password is never "verified" — it is simply open. */
  async verify(name: string, password: string): Promise<boolean> {
    const record = (await this.read())[name];
    if (!record) return false;
    const derived = await scryptAsync(password, Buffer.from(record.salt, "base64"), KEY_LENGTH, { N: SCRYPT_COST });
    const expected = Buffer.from(record.hash, "base64");
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  }

  /** Set a password (string) or clear it (`null`). */
  async set(name: string, password: string | null): Promise<void> {
    // Hash before taking the lock: scrypt is ~50ms and holding the write chain would serialize
    // every other Agent's write behind it for no reason.
    const record = password === null ? null : await this.hash(password);
    await this.run(async () => {
      const data = await this.read();
      if (record === null) delete data[name];
      else data[name] = record;
      await this.write(data);
    });
  }

  private async hash(password: string): Promise<PasswordRecord> {
    const salt = randomBytes(SALT_LENGTH);
    const derived = await scryptAsync(password, salt, KEY_LENGTH, { N: SCRYPT_COST });
    return { salt: salt.toString("base64"), hash: derived.toString("base64"), updatedAt: new Date().toISOString() };
  }

  private async read(): Promise<PasswordFile> {
    try {
      const raw = await readFile(this.file, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return {};
      return parsed as PasswordFile;
    } catch (error) {
      // A missing file is the normal "nothing is locked" state. A corrupt one must not brick the
      // platform either: treat it as empty rather than throwing on every request.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") console.warn(`[warn] 读取 Agent 密码文件失败（按“未设置密码”处理）：${error instanceof Error ? error.message : error}`);
      return {};
    }
  }

  private async write(data: PasswordFile): Promise<void> {
    const dir = path.dirname(this.file);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${process.pid}.tmp`;
    // 0600: the file holds password hashes; nothing outside this user needs to read it.
    await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    // 覆盖式 rename：Windows 上目标被别的进程打开时会回 EPERM/EACCES（瞬时），退避重试一下；
    // 临时文件重试前一直在，重试不会丢数据。
    await withLockRetry(async () => rename(temp, this.file));
  }
}
