/**
 * Reading a PDF that the standard security handler has locked.
 *
 * A protected payslip is CIPHERTEXT on disk: the gross pay, the deductions, the
 * employee's name and the account number are not readable in the file, and a
 * reader will not show a word of it without the password. This module is the
 * other half of that: it takes the document apart the way a reader does, so
 * the product can PROVE that the file it is about to hand an employee really
 * does open with the password it is about to tell them, and so a test can read
 * the payslip back out of the protected bytes.
 *
 * IT FOLLOWS THE STANDARD. ISO 32000-1 Algorithms 1 (the per-object key), 2
 * (the file key), 3 and 4 (the owner and user entries) and 5 and 6 (the
 * authentication of a password). The one place it follows the READERS rather
 * than the letter of the standard is the AES initialisation vector: for the
 * revision-4 handler the IV is the first 16 bytes of the encrypted item, which
 * is what PDFKit writes and what PDF.js, pypdf and MuPDF all read.
 *
 * IT IS NOT A GENERAL PDF READER. It understands the object layout PDFKit
 * writes and nothing else.
 */
import { createDecipheriv, createHash } from 'node:crypto';
import { extractPdfText } from './pdf-text.js';

/**
 * The 32-byte padding string of ISO 32000-1 Algorithm 2 step (a).
 *
 * A password shorter than 32 bytes is padded with it; a longer one is
 * truncated. Every implementation of the standard uses this exact string.
 */
const PADDING = Buffer.from([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);

/** The salt marker of ISO 32000-1 Algorithm 1 step (d). */
const SALT_MARKER = Buffer.from('sAlT', 'latin1');

function md5(data: Buffer): Buffer {
  return createHash('md5').update(data).digest();
}

/**
 * RC4, the cipher of the revision-2 and revision-3 handlers.
 *
 * The arguments are the DATA and the KEY, in that order, which is the order
 * every implementation of the standard uses.
 */
function rc4(data: Buffer, key: Buffer): Buffer {
  const state = new Uint8Array(256);
  for (let index = 0; index < 256; index += 1) state[index] = index;
  let j = 0;
  for (let index = 0; index < 256; index += 1) {
    j = (j + (state[index] ?? 0) + (key[index % key.length] ?? 0)) & 0xff;
    const swap = state[j] ?? 0;
    state[j] = state[index] ?? 0;
    state[index] = swap;
  }
  const out = Buffer.alloc(data.length);
  let i = 0;
  j = 0;
  for (let index = 0; index < data.length; index += 1) {
    i = (i + 1) & 0xff;
    j = (j + (state[i] ?? 0)) & 0xff;
    const swap = state[j] ?? 0;
    state[j] = state[i] ?? 0;
    state[i] = swap;
    const k = ((state[i] ?? 0) + (state[j] ?? 0)) & 0xff;
    out[index] = (data[index] ?? 0) ^ (state[k] ?? 0);
  }
  return out;
}

/** The security handler of a protected PDF, as the `Encrypt` dictionary states it. */
export interface StandardSecurity {
  /** The /V value: 1 (RC4, 40-bit), 2 (RC4, 128-bit) or 4 (AES-128). */
  version: number;
  /** The /R value: 2, 3 or 4. */
  revision: number;
  /** The key length in bits (/Length). */
  keyBits: number;
  /** The /O entry: the owner password, encrypted. */
  ownerEntry: Buffer;
  /** The /U entry: the user password check value. */
  userEntry: Buffer;
  /** The /P entry: the permission bits. */
  permissions: number;
  /** The first element of the file's /ID array. */
  fileId: Buffer;
  /** Whether the metadata streams are encrypted too. */
  encryptMetadata: boolean;
}

/** One indirect object in the file. */
interface RawObject {
  number: number;
  /** The body of the object, as text. */
  body: string;
  /** Where the body starts in the file. */
  start: number;
  /** Where the object ends in the file. */
  end: number;
}

/** The stream of an object: its dictionary, and where its bytes are. */
interface StreamSpan {
  /** The dictionary of the object, up to the `stream` keyword. */
  dictionary: string;
  /** Where the bytes of the stream start in the file. */
  dataStart: number;
  /** How many bytes the stream has. */
  length: number;
}

function objectIndex(bytes: Buffer): RawObject[] {
  const raw = bytes.toString('latin1');
  const objects: RawObject[] = [];
  const pattern = /(\d+) 0 obj\n/g;
  let match = pattern.exec(raw);
  while (match !== null) {
    const number = Number(match[1]);
    const start = match.index + match[0].length;
    const end = raw.indexOf('endobj', start);
    if (end === -1) break;
    objects.push({ number, body: raw.slice(start, end), start, end });
    pattern.lastIndex = end;
    match = pattern.exec(raw);
  }
  return objects;
}

function bodyOf(bytes: Buffer, number: number): string | null {
  const raw = bytes.toString('latin1');
  const match = new RegExp(`(?:^|[^0-9])${number} 0 obj\\n([\\s\\S]*?)\\nendobj`).exec(raw);
  return match ? (match[1] ?? null) : null;
}

function hexOf(body: string, key: string): Buffer | null {
  const match = new RegExp(`/${key}\\s*<([0-9a-fA-F]*)>`).exec(body);
  if (!match) return null;
  return Buffer.from(match[1] ?? '', 'hex');
}

function numberOf(body: string, key: string): number | null {
  const match = new RegExp(`/${key}\\s+(-?\\d+)`).exec(body);
  if (!match) return null;
  return Number(match[1]);
}

/**
 * The security handler of a protected PDF, or null when the document is not
 * protected (or is protected in a way this reader does not implement).
 */
export function readSecurityDictionary(bytes: Buffer): StandardSecurity | null {
  const raw = bytes.toString('latin1');
  const trailerIndex = raw.lastIndexOf('trailer');
  if (trailerIndex === -1) return null;
  const trailerEnd = raw.indexOf('startxref', trailerIndex);
  const trailer = raw.slice(trailerIndex, trailerEnd === -1 ? undefined : trailerEnd);

  const encryptReference = /\/Encrypt\s+(\d+)\s+0\s+R/.exec(trailer);
  if (!encryptReference) return null;
  const idMatch = /\/ID\s*\[\s*<([0-9a-fA-F]*)>\s*<([0-9a-fA-F]*)>\s*\]/.exec(trailer);
  if (!idMatch) return null;

  const dictionary = bodyOf(bytes, Number(encryptReference[1]));
  if (!dictionary) return null;
  if (!/\/Filter\s*\/Standard/.test(dictionary)) return null;

  const version = numberOf(dictionary, 'V');
  const revision = numberOf(dictionary, 'R');
  const keyBits = numberOf(dictionary, 'Length') ?? 40;
  const permissions = numberOf(dictionary, 'P');
  const ownerEntry = hexOf(dictionary, 'O');
  const userEntry = hexOf(dictionary, 'U');
  if (version === null || revision === null || permissions === null) return null;
  if (!ownerEntry || !userEntry) return null;

  return {
    version,
    revision,
    keyBits,
    ownerEntry,
    userEntry,
    permissions,
    fileId: Buffer.from(idMatch[1] ?? '', 'hex'),
    // The metadata streams are encrypted unless the dictionary says otherwise.
    encryptMetadata: !/\/EncryptMetadata\s+false/.test(dictionary),
  };
}

/** The handlers this reader implements. */
function supported(security: StandardSecurity): boolean {
  return security.version === 1 || security.version === 2 || security.version === 4;
}

/**
 * The password, padded or truncated to the 32 bytes of ISO 32000-1
 * Algorithm 2 step (a).
 */
function paddedPassword(password: string): Buffer {
  const bytes = Buffer.from(password, 'latin1');
  const out = Buffer.alloc(32);
  bytes.copy(out, 0, 0, Math.min(bytes.length, 32));
  PADDING.copy(out, Math.min(bytes.length, 32));
  return out;
}

/**
 * The file key: ISO 32000-1 Algorithm 2.
 *
 * It is derived from the password, the owner entry, the permission bits and
 * the file identifier, and for revision 3 and above it is put through MD5
 * fifty more times. Nothing about it is random: the same document and the
 * same password always produce the same key.
 */
export function computeFileKey(security: StandardSecurity, password: string): Buffer {
  return fileKeyOf(security, paddedPassword(password));
}

/** The file key of an already padded password. */
function fileKeyOf(security: StandardSecurity, paddedUserPassword: Buffer): Buffer {
  const permissions = Buffer.alloc(4);
  permissions.writeInt32LE(security.permissions, 0);
  let material = Buffer.concat([
    paddedUserPassword,
    security.ownerEntry,
    permissions,
    security.fileId,
  ]);
  if (security.revision >= 4 && !security.encryptMetadata) {
    material = Buffer.concat([material, Buffer.from([0xff, 0xff, 0xff, 0xff])]);
  }
  const length = security.keyBits / 8;
  let digest = md5(material);
  if (security.revision >= 3) {
    for (let round = 0; round < 50; round += 1) {
      digest = md5(digest.subarray(0, length));
    }
  }
  return digest.subarray(0, length);
}

/**
 * The user entry a password produces: ISO 32000-1 Algorithm 5 (revision 3 and
 * above) and Algorithm 4 (revision 2).
 */
export function computeUserEntry(security: StandardSecurity, fileKey: Buffer): Buffer {
  if (security.revision <= 2) return rc4(PADDING, fileKey);
  let cipher = md5(Buffer.concat([PADDING, security.fileId]));
  let out = rc4(cipher, fileKey);
  for (let round = 1; round <= 19; round += 1) {
    const xorKey = Buffer.from(fileKey.map((byte) => byte ^ round));
    out = rc4(out, xorKey);
  }
  return out;
}

/** Whether a padded password reproduces the user entry of the document. */
function userEntryMatches(security: StandardSecurity, paddedUserPassword: Buffer): boolean {
  const key = fileKeyOf(security, paddedUserPassword);
  const expected = computeUserEntry(security, key);
  const stored = security.userEntry.subarray(0, expected.length);
  if (stored.length !== expected.length) return false;
  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) {
    difference |= (expected[index] ?? 0) ^ (stored[index] ?? 0);
  }
  return difference === 0;
}

/**
 * Whether a password opens the document.
 *
 * This is the check a reader makes: the file key is derived from the
 * password and the result must reproduce the user entry in the `Encrypt`
 * dictionary. A wrong password produces a different key and fails here.
 */
export function passwordOpens(security: StandardSecurity, password: string): boolean {
  return userEntryMatches(security, paddedPassword(password));
}

/**
 * Whether the OWNER password opens the document.
 *
 * ISO 32000-1 Algorithm 7: the owner entry holds the user password, encrypted
 * with a key derived from the owner password, so the owner password is
 * recovered by running the RC4 chain backwards and then authenticating the
 * user password it yields. An owner may open the document without the
 * restrictions the user is under.
 */
export function ownerPasswordOpens(security: StandardSecurity, ownerPassword: string): boolean {
  const length = security.keyBits / 8;
  let digest = md5(paddedPassword(ownerPassword));
  // The key of the owner entry: the hash of the padded owner password, put
  // through MD5 fifty more times for revision 3 and above.
  for (let round = 0; round < (security.revision >= 3 ? 50 : 0); round += 1) {
    digest = md5(digest);
  }
  const key = digest.subarray(0, length);
  let value = security.ownerEntry;
  const rounds = security.revision >= 3 ? 20 : 1;
  for (let round = 0; round < rounds; round += 1) {
    const xorKey = Buffer.from(key.map((byte) => byte ^ round));
    value = rc4(value, xorKey);
  }
  // What came back is the padded USER password.
  return userEntryMatches(security, value);
}

/**
 * The key one object is encrypted with: ISO 32000-1 Algorithm 1.
 *
 * Every object has its own key, derived from the file key and the object's
 * number and generation, so the ciphertext of two objects never repeats.
 */
function objectKey(
  security: StandardSecurity,
  fileKey: Buffer,
  objectNumber: number,
  generation: number,
): Buffer {
  const suffix = Buffer.from([
    objectNumber & 0xff,
    (objectNumber >> 8) & 0xff,
    (objectNumber >> 16) & 0xff,
    generation & 0xff,
    (generation >> 8) & 0xff,
  ]);
  const length = security.keyBits / 8;
  if (security.version <= 2) {
    // RC4: the key is the hash of the file key and the object, truncated.
    return md5(Buffer.concat([fileKey, suffix])).subarray(0, Math.min(16, length + 5));
  }
  // AES-128: the salt marker of ISO 32000-1 Algorithm 1 step (d) is hashed
  // together with the file key and the object, in ONE hash.
  return md5(Buffer.concat([fileKey, suffix, SALT_MARKER])).subarray(0, Math.min(16, length + 5));
}

/** The cipher of a handler: RC4 for revisions 2 and 3, AES-128 for revision 4. */
function isAes(security: StandardSecurity): boolean {
  return security.version >= 4;
}

/** Decrypt one encrypted item: a string or a stream. */
function decrypt(security: StandardSecurity, key: Buffer, data: Buffer): Buffer {
  if (!isAes(security)) return rc4(data, key);
  // AES-128-CBC. The IV is the first 16 bytes of the encrypted item.
  const iv = data.subarray(0, 16);
  const decipher = createDecipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([decipher.update(data.subarray(16)), decipher.final()]);
}

/** Where the bytes of a stream are, and what its dictionary says. */
function streamSpan(raw: string, object: RawObject): StreamSpan | null {
  const marker = object.body.indexOf('stream');
  if (marker === -1) return null;
  const dictionary = object.body.slice(0, marker);
  const lengthMatch = /\/Length\s+(\d+)/.exec(dictionary);
  if (!lengthMatch) return null;
  let dataStart = object.start + marker + 'stream'.length;
  if (raw[dataStart] === '\r') dataStart += 1;
  if (raw[dataStart] === '\n') dataStart += 1;
  return { dictionary, dataStart, length: Number(lengthMatch[1]) };
}

/**
 * The document with its streams decrypted.
 *
 * The strings inside the dictionaries stay encrypted: nothing that reads the
 * text of a payslip needs them, and the file this returns is for READING the
 * document, not for writing it back out.
 */
function decryptStreams(bytes: Buffer, security: StandardSecurity, fileKey: Buffer): Buffer {
  const raw = bytes.toString('latin1');
  const objects = objectIndex(bytes);
  const pieces: Buffer[] = [];
  let cursor = 0;

  for (const object of objects) {
    if (object.start > cursor) {
      pieces.push(Buffer.from(raw.slice(cursor, object.start), 'latin1'));
    }
    const span = streamSpan(raw, object);
    if (!span) {
      pieces.push(Buffer.from(raw.slice(object.start, object.end), 'latin1'));
      cursor = object.end;
      continue;
    }
    const encrypted = bytes.subarray(span.dataStart, span.dataStart + span.length);
    const key = objectKey(security, fileKey, object.number, 0);
    const plain = decrypt(security, key, encrypted);
    const dictionary = span.dictionary.trimEnd().replace(/\/Length\s+\d+/, `/Length ${plain.length}`);
    pieces.push(Buffer.from(`${object.number} 0 obj\n`, 'latin1'));
    pieces.push(Buffer.from(`${dictionary}\nstream\n`, 'latin1'));
    pieces.push(plain);
    pieces.push(Buffer.from('\nendstream\nendobj\n', 'latin1'));
    cursor = object.end;
  }

  if (cursor < raw.length) {
    pieces.push(Buffer.from(raw.slice(cursor), 'latin1'));
  }
  return Buffer.concat(pieces);
}

/**
 * The file key a password opens the document with.
 *
 * The file key belongs to the USER password: the owner password recovers the
 * user password from the owner entry and the file key is derived from that.
 * Null when the password opens nothing.
 */
function fileKeyFor(security: StandardSecurity, password: string): Buffer | null {
  if (passwordOpens(security, password)) return computeFileKey(security, password);
  if (ownerPasswordOpens(security, password)) return ownerFileKey(security, password);
  return null;
}

/**
 * Whether `password` opens the document AND its streams decrypt.
 *
 * This is the check the API makes before it hands a payslip to an employee:
 * a protected file that does not open is worse than an unprotected one.
 */
export function encryptedPdfOpens(bytes: Buffer, password: string): boolean {
  const security = readSecurityDictionary(bytes);
  if (!security || !supported(security)) return false;
  const key = fileKeyFor(security, password);
  if (!key) return false;
  try {
    decryptStreams(bytes, security, key);
    return true;
  } catch {
    return false;
  }
}

/** The file key the OWNER password produces. */
function ownerFileKey(security: StandardSecurity, ownerPassword: string): Buffer {
  const length = security.keyBits / 8;
  let digest = md5(paddedPassword(ownerPassword));
  for (let round = 0; round < (security.revision >= 3 ? 50 : 0); round += 1) {
    digest = md5(digest);
  }
  const key = digest.subarray(0, length);
  let value = security.ownerEntry;
  const rounds = security.revision >= 3 ? 20 : 1;
  for (let round = 0; round < rounds; round += 1) {
    const xorKey = Buffer.from(key.map((byte) => byte ^ round));
    value = rc4(value, xorKey);
  }
  return fileKeyOf(security, value);
}

/**
 * The text of a protected PDF, read with `password`.
 *
 * Null when the password does not open the document, or when the document is
 * protected in a way this reader does not implement.
 */
export function readEncryptedPdfText(bytes: Buffer, password: string): string[] | null {
  const security = readSecurityDictionary(bytes);
  if (!security || !supported(security)) return null;
  const key = fileKeyFor(security, password);
  if (!key) return null;
  try {
    return extractPdfText(decryptStreams(bytes, security, key));
  } catch {
    return null;
  }
}
