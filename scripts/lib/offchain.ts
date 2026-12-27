import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { concat, getBytes, hexlify, keccak256, randomBytes, toUtf8Bytes } from "ethers";

/**
 * Позаланцюгове сховище (ЛР 2, крок 3).
 *
 * У ланцюг потрапляє лише хеш; файли й описи лежать поза ним. Тут сховище змодельовано
 * файловою системою з адресацією за вмістом (аналог CID в IPFS): ім'я файлу дорівнює його
 * keccak256-хешу. Інтерфейс (save/load/verify) збігається з тим, що знадобиться для IPFS
 * або PostgreSQL, тож у ЛР 3 реалізацію можна замінити, не чіпаючи решти коду.
 */

/** Канонічний JSON: ключі відсортовано, щоб однаковий об'єкт завжди давав однаковий хеш. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/** Випадкова сіль (32 байти), яка зберігається поряд з описом поза ланцюгом. */
export function newSalt(): string {
  return hexlify(randomBytes(32));
}

/** detailsHash = keccak256(canonicalJson(деталі) || salt): розділ 7.3 ЛР 1. */
export function makeDetailsHash(details: unknown, salt: string): string {
  return keccak256(concat([toUtf8Bytes(canonicalJson(details)), getBytes(salt)]));
}

/** Хеш довільного файлу (використовується як proofHash у markDelivered). */
export function hashBytes(bytes: Uint8Array): string {
  return keccak256(bytes);
}

/** SHA-256 файлу (так обчислюється modelHash артефакту моделі). */
export function sha256Hex(bytes: Uint8Array): string {
  return "0x" + createHash("sha256").update(bytes).digest("hex");
}

/** Перевірка цілісності: хеш отриманого файлу має збігатися із записом у ланцюгу. */
export function verifyIntegrity(bytes: Uint8Array, expectedHash: string): boolean {
  return hashBytes(bytes).toLowerCase() === expectedHash.toLowerCase();
}

export interface StoredObject {
  /** Ідентифікатор = keccak256 вмісту (аналог CID). */
  id: string;
  path: string;
}

/** Файлове сховище з адресацією за вмістом. */
export class FileStore {
  constructor(readonly dir: string) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }

  save(content: Uint8Array | string): StoredObject {
    const bytes = typeof content === "string" ? toUtf8Bytes(content) : content;
    const id = hashBytes(bytes);
    const path = join(this.dir, id.slice(2));
    writeFileSync(path, bytes);
    return { id, path };
  }

  load(id: string): Uint8Array {
    return new Uint8Array(readFileSync(join(this.dir, id.slice(2))));
  }

  /** Завантажує файл і звіряє його хеш із очікуваним (зазвичай - із запису в ланцюгу). */
  loadVerified(id: string, expectedHash: string): { ok: boolean; bytes: Uint8Array } {
    const bytes = this.load(id);
    return { ok: verifyIntegrity(bytes, expectedHash), bytes };
  }
}
