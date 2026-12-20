// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// dbus.ts - a small D-Bus client for the session bus (Linux), just what
// desktop-shortcuts.ts needs to talk to the desktop's portal: connect,
// authenticate, call a method, receive signals.
//
// Written here rather than taken from a package: the core stays without a
// dependency for it, and the wire format is short and stable (the D-Bus
// specification: https://dbus.freedesktop.org/doc/dbus-specification.html).
// The apps carry the same client as plain CommonJS (electron/dbus.cjs).
//
// No Electron, so it unit-tests under node --test. Values travel as plain
// JavaScript:
//   y n q i u h d -> number        b -> boolean        s o g -> string
//   x t -> number when it fits, else BigInt (a number or a BigInt to write)
//   a... -> array                  (...) -> array      a{..} -> object
//   v -> written from variant(signature, value), read as the bare value
//==============================================================================

import net from 'node:net';
import path from 'node:path';

/**
 * The bus itself: the name every connection talks to first.
 */
export const BUS_NAME = 'org.freedesktop.DBus';

/**
 * The bus's own object.
 */
export const BUS_PATH = '/org/freedesktop/DBus';

/**
 * The four kinds of messages.
 */
export const MESSAGE = { CALL: 1, RETURN: 2, ERROR: 3, SIGNAL: 4 } as const;

/**
 * Header flag: the sender of a call expects no reply.
 */
const NO_REPLY_EXPECTED = 1;

/**
 * The fields a message's header may carry, by their name in a DBusMessage.
 */
type HeaderFieldName =
  | 'path'
  | 'interface'
  | 'member'
  | 'errorName'
  | 'replySerial'
  | 'destination'
  | 'sender'
  | 'signature';

/**
 * The header fields, by their code on the wire: [name in a message object, the
 * type of its value].
 */
const HEADER_FIELDS: Readonly<Record<number, readonly [HeaderFieldName, string]>> = {
  1: ['path', 'o'],
  2: ['interface', 's'],
  3: ['member', 's'],
  4: ['errorName', 's'],
  5: ['replySerial', 'u'],
  6: ['destination', 's'],
  7: ['sender', 's'],
  8: ['signature', 'g'],
};

/**
 * Every type code's alignment, in bytes.
 */
const ALIGNMENT: Readonly<Record<string, number>> = {
  y: 1,
  b: 4,
  n: 2,
  q: 2,
  i: 4,
  u: 4,
  h: 4,
  x: 8,
  t: 8,
  d: 8,
  s: 4,
  o: 4,
  g: 1,
  a: 4,
  v: 1,
  '(': 8,
  '{': 8,
};

/**
 * A message larger than this is refused (the bus itself allows 128 MiB; what
 * the portal sends is a few hundred bytes).
 */
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

/**
 * How deep containers may nest (the specification's own limit).
 */
const MAX_DEPTH = 64;

/**
 * A value on the bus, as plain JavaScript (see the table in the file header).
 * Deliberately loose: a message's body is checked by whoever reads it.
 */
export type DBusValue = any;

/**
 * A value to write as a variant: its signature (one complete type) and the
 * value.
 */
export interface DBusVariant {
  signature: string;
  value: DBusValue;
}

/**
 * One complete type of a signature: its code, plus `child` for an array,
 * `children` for a struct, `key` + `value` for a dictionary entry.
 */
export interface DBusType {
  code: string;
  child?: DBusType;
  children?: DBusType[];
  key?: DBusType;
  value?: DBusType;
}

/**
 * A message, sent or received. `body` is the array of the values `signature`
 * describes; `serial` is given by the connection when it sends.
 */
export interface DBusMessage {
  type: number;
  serial?: number;
  flags?: number;
  path?: string;
  interface?: string;
  member?: string;
  errorName?: string;
  replySerial?: number;
  destination?: string;
  sender?: string;
  signature?: string;
  body?: DBusValue[];
}

/**
 * A message as it was received: its serial and its body are always there.
 */
export interface DBusReceived extends DBusMessage {
  serial: number;
  flags: number;
  body: DBusValue[];
}

/**
 * A method call to make: a message without its type (always CALL).
 */
export type DBusCall = Omit<DBusMessage, 'type' | 'serial'>;

/**
 * A connection to the session bus (connectSessionBus).
 */
export interface DBusConnection {
  /**
   * This connection's unique name (':1.42').
   */
  name: string;
  /**
   * A method call: resolves to the reply's body (an array), rejects with a
   * DBusError on an error reply, an Error on a time-out or a lost bus.
   */
  call(message: DBusCall, timeoutMs?: number): Promise<DBusValue[]>;
  /**
   * Any message, as it is; its serial is returned.
   */
  send(message: DBusMessage): number;
  /**
   * Every signal received. Returns an unsubscribe.
   */
  onSignal(listener: (message: DBusReceived) => void): () => void;
  /**
   * Method calls made to this connection; a listener returns true when it
   * handles the call. Returns an unsubscribe.
   */
  onCall(listener: (message: DBusReceived) => boolean | void): () => void;
  /**
   * The connection ended (once). Returns an unsubscribe.
   */
  onClose(listener: () => void): () => void;
  /**
   * End it.
   */
  close(): void;
}

/**
 * An error reply of the bus or of the called service: `dbusName` is its D-Bus
 * error name ('org.freedesktop.DBus.Error.UnknownMethod').
 */
export class DBusError extends Error {
  dbusName: string;

  constructor(dbusName: string, message?: string) {
    super(message ? `${dbusName}: ${message}` : dbusName);
    this.name = 'DBusError';
    this.dbusName = dbusName;
  }
}

/**
 * A value to write as a variant: its signature (one complete type) and the
 * value.
 */
export function variant(signature: string, value: DBusValue): DBusVariant {
  return { signature, value };
}

/**
 * A signature ('sa{sv}u') as its list of complete types. Throws on a signature
 * that is not well formed.
 */
export function parseSignature(signature: string): DBusType[] {
  const types: DBusType[] = [];
  let at = 0;
  while (at < signature.length) {
    const [type, next] = parseType(signature, at, 0);
    types.push(type);
    at = next;
  }
  return types;
}

/**
 * One complete type of a signature, starting at `at`: [the type, the index
 * after it].
 */
function parseType(signature: string, at: number, depth: number): [DBusType, number] {
  const code = signature[at];
  if (depth > MAX_DEPTH) throw new Error(`D-Bus signature nested too deep: ${signature}`);
  if (code === 'a') {
    const [child, next] = parseType(signature, at + 1, depth + 1);
    return [{ code, child }, next];
  }
  if (code === '(') {
    const children: DBusType[] = [];
    let next = at + 1;
    while (signature[next] !== ')') {
      if (next >= signature.length) throw new Error(`D-Bus signature not closed: ${signature}`);
      const [child, after] = parseType(signature, next, depth + 1);
      children.push(child);
      next = after;
    }
    if (!children.length) throw new Error(`D-Bus signature with an empty struct: ${signature}`);
    return [{ code, children }, next + 1];
  }
  if (code === '{') {
    const [key, afterKey] = parseType(signature, at + 1, depth + 1);
    const [value, afterValue] = parseType(signature, afterKey, depth + 1);
    if (signature[afterValue] !== '}') {
      throw new Error(`D-Bus signature with a bad dictionary entry: ${signature}`);
    }
    return [{ code, key, value }, afterValue + 1];
  }
  if (code !== undefined && code !== ')' && code !== '}' && ALIGNMENT[code]) {
    return [{ code }, at + 1];
  }
  throw new Error(`D-Bus signature not understood: ${signature}`);
}

/**
 * Writes values in the D-Bus wire format (little-endian), growing its buffer
 * as needed. Alignment counts from the start of the buffer.
 */
class Writer {
  buffer: Buffer = Buffer.alloc(256);
  length = 0;

  /**
   * The bytes written so far.
   */
  bytes(): Buffer {
    return this.buffer.subarray(0, this.length);
  }

  /**
   * Makes room for `size` more bytes and returns where they start.
   */
  reserve(size: number): number {
    const start = this.length;
    if (start + size > this.buffer.length) {
      const bigger = Buffer.alloc(Math.max(this.buffer.length * 2, start + size));
      this.buffer.copy(bigger, 0, 0, start);
      this.buffer = bigger;
    }
    this.length = start + size;
    return start;
  }

  /**
   * Zero padding up to the next multiple of `alignment`.
   */
  align(alignment: number): void {
    const padding = (alignment - (this.length % alignment)) % alignment;
    if (!padding) return;
    const at = this.reserve(padding);
    this.buffer.fill(0, at, at + padding);
  }

  /**
   * A string of the `s` / `o` kind (a 32-bit length) or, with `short`, of the
   * `g` kind (an 8-bit length), then its closing zero byte.
   */
  text(value: unknown, short: boolean): void {
    if (typeof value !== 'string') throw new TypeError('D-Bus string expected');
    const bytes = Buffer.from(value, 'utf8');
    if (bytes.includes(0)) throw new TypeError('D-Bus strings cannot hold a zero byte');
    if (short) {
      if (bytes.length > 255) throw new RangeError('D-Bus signature too long');
      this.number('y', bytes.length);
    } else {
      this.number('u', bytes.length);
    }
    // The text and its closing zero byte.
    const at = this.reserve(bytes.length + 1);
    bytes.copy(this.buffer, at);
    this.buffer[at + bytes.length] = 0;
  }

  /**
   * One value of the given type (from parseSignature).
   */
  write(type: DBusType, value: DBusValue): void {
    const { code } = type;
    if (code === 's' || code === 'o') return this.text(value, false);
    if (code === 'g') return this.text(value, true);
    if (code === 'v') {
      const inner = parseSignature(value.signature);
      if (inner.length !== 1) throw new TypeError('A D-Bus variant holds exactly one type');
      this.text(value.signature, true);
      return this.write(inner[0], value.value);
    }
    if (code === 'a') {
      const child = type.child as DBusType;
      this.align(4);
      const lengthAt = this.reserve(4);
      this.align(ALIGNMENT[child.code]);
      const start = this.length;
      for (const item of arrayItems(child, value)) this.write(child, item);
      this.buffer.writeUInt32LE(this.length - start, lengthAt);
      return undefined;
    }
    if (code === '(') {
      const children = type.children as DBusType[];
      if (!Array.isArray(value) || value.length !== children.length) {
        throw new TypeError('A D-Bus struct is written from an array of its fields');
      }
      this.align(8);
      children.forEach((child, i) => this.write(child, value[i]));
      return undefined;
    }
    if (code === '{') {
      this.align(8);
      this.write(type.key as DBusType, value[0]);
      return this.write(type.value as DBusType, value[1]);
    }
    return this.number(code, value);
  }

  /**
   * One value of a fixed-size type, aligned. The room is reserved BEFORE the
   * buffer is written to: reserving may replace the buffer by a bigger one.
   */
  number(code: string, value: DBusValue): void {
    const size = ALIGNMENT[code];
    this.align(size);
    const at = this.reserve(size);
    const b = this.buffer;
    if (code === 'y') b.writeUInt8(value, at);
    else if (code === 'b') b.writeUInt32LE(value ? 1 : 0, at);
    else if (code === 'n') b.writeInt16LE(value, at);
    else if (code === 'q') b.writeUInt16LE(value, at);
    else if (code === 'i') b.writeInt32LE(value, at);
    else if (code === 'u' || code === 'h') b.writeUInt32LE(value, at);
    else if (code === 'x') b.writeBigInt64LE(BigInt(value), at);
    else if (code === 't') b.writeBigUInt64LE(BigInt(value), at);
    else if (code === 'd') b.writeDoubleLE(value, at);
    else throw new TypeError(`D-Bus type not written: ${code}`);
  }
}

/**
 * The items of an array to write: a dictionary (an array of entries) may come
 * as a plain object, a Map or an array of [key, value] pairs.
 */
function arrayItems(child: DBusType, value: DBusValue): DBusValue[] {
  if (child.code === '{' && !Array.isArray(value)) {
    if (value instanceof Map) return [...value];
    if (value && typeof value === 'object') return Object.entries(value);
  }
  if (!Array.isArray(value)) throw new TypeError('A D-Bus array is written from an array');
  return value;
}

/**
 * Reads values in the D-Bus wire format, in either byte order. Alignment
 * counts from the start of the buffer.
 */
class Reader {
  buffer: Buffer;
  littleEndian: boolean;
  at: number;

  constructor(buffer: Buffer, littleEndian: boolean, at = 0) {
    this.buffer = buffer;
    this.littleEndian = littleEndian;
    this.at = at;
  }

  align(alignment: number): void {
    this.at += (alignment - (this.at % alignment)) % alignment;
  }

  /**
   * Where `size` bytes start, once checked that they are all there.
   */
  take(size: number): number {
    const start = this.at;
    if (start + size > this.buffer.length) throw new RangeError('D-Bus message cut short');
    this.at = start + size;
    return start;
  }

  uint32(): number {
    this.align(4);
    const at = this.take(4);
    return this.littleEndian ? this.buffer.readUInt32LE(at) : this.buffer.readUInt32BE(at);
  }

  /**
   * A string whose length was just read, then its closing zero byte.
   */
  text(length: number): string {
    const start = this.take(length + 1);
    return this.buffer.toString('utf8', start, start + length);
  }

  /**
   * One value of the given type (from parseSignature).
   */
  read(type: DBusType, depth = 0): DBusValue {
    const { code } = type;
    const le = this.littleEndian;
    const b = this.buffer;
    if (depth > MAX_DEPTH) throw new RangeError('D-Bus message nested too deep');
    if (code === 's' || code === 'o') return this.text(this.uint32());
    if (code === 'g') return this.text(b.readUInt8(this.take(1)));
    if (code === 'v') {
      const inner = parseSignature(this.text(b.readUInt8(this.take(1))));
      if (inner.length !== 1) throw new RangeError('D-Bus variant without exactly one type');
      return this.read(inner[0], depth + 1);
    }
    if (code === 'a') {
      const child = type.child as DBusType;
      const length = this.uint32();
      this.align(ALIGNMENT[child.code]);
      const end = this.at + length;
      if (end > b.length) throw new RangeError('D-Bus array cut short');
      const items: DBusValue[] = [];
      while (this.at < end) items.push(this.read(child, depth + 1));
      return child.code === '{' ? Object.fromEntries(items) : items;
    }
    this.align(ALIGNMENT[code]);
    if (code === '(') {
      return (type.children as DBusType[]).map((child) => this.read(child, depth + 1));
    }
    if (code === '{') {
      return [
        this.read(type.key as DBusType, depth + 1),
        this.read(type.value as DBusType, depth + 1),
      ];
    }
    if (code === 'y') return b.readUInt8(this.take(1));
    if (code === 'b') return this.uint32() !== 0;
    if (code === 'u' || code === 'h') return this.uint32();
    let at: number;
    if (code === 'n') return ((at = this.take(2)), le ? b.readInt16LE(at) : b.readInt16BE(at));
    if (code === 'q') return ((at = this.take(2)), le ? b.readUInt16LE(at) : b.readUInt16BE(at));
    if (code === 'i') return ((at = this.take(4)), le ? b.readInt32LE(at) : b.readInt32BE(at));
    if (code === 'd') return ((at = this.take(8)), le ? b.readDoubleLE(at) : b.readDoubleBE(at));
    if (code === 'x') {
      at = this.take(8);
      return plainNumber(le ? b.readBigInt64LE(at) : b.readBigInt64BE(at));
    }
    if (code === 't') {
      at = this.take(8);
      return plainNumber(le ? b.readBigUInt64LE(at) : b.readBigUInt64BE(at));
    }
    throw new RangeError(`D-Bus type not read: ${code}`);
  }
}

/**
 * A 64-bit integer as a plain number when it fits exactly, else as it is.
 */
function plainNumber(big: bigint): number | bigint {
  const n = Number(big);
  return Number.isSafeInteger(n) ? n : big;
}

/**
 * The type of the header fields array, parsed once.
 */
const HEADER_FIELDS_TYPE = parseSignature('a(yv)')[0];

/**
 * A message object as its bytes (`serial` is required here).
 */
export function encodeMessage(message: DBusMessage): Buffer {
  const signature = message.signature || '';
  const values = message.body || [];
  const types = parseSignature(signature);
  if (types.length !== values.length) {
    throw new TypeError(`D-Bus body does not match its signature "${signature}"`);
  }
  const body = new Writer();
  types.forEach((type, i) => body.write(type, values[i]));

  const fields: [number, DBusVariant][] = [];
  for (const [code, [name, type]] of Object.entries(HEADER_FIELDS)) {
    const value = name === 'signature' ? signature : message[name];
    if (value !== undefined && value !== '') fields.push([Number(code), variant(type, value)]);
  }
  const head = new Writer();
  head.number('y', 0x6c); // 'l': little-endian
  head.number('y', message.type);
  head.number('y', message.flags || 0);
  head.number('y', 1); // protocol version
  head.number('u', body.length);
  head.number('u', message.serial);
  head.write(HEADER_FIELDS_TYPE, fields);
  head.align(8);
  return Buffer.concat([head.bytes(), body.bytes()]);
}

/**
 * The first message in `buffer`: { message, length } (length = the bytes it
 * took), or null while it is not all there yet. Throws on bytes that are not a
 * D-Bus message.
 */
export function decodeMessage(buffer: Buffer): { message: DBusReceived; length: number } | null {
  if (buffer.length < 16) return null;
  const littleEndian = buffer[0] === 0x6c;
  if (!littleEndian && buffer[0] !== 0x42) throw new RangeError('Not a D-Bus message');
  const u32 = (at: number) => (littleEndian ? buffer.readUInt32LE(at) : buffer.readUInt32BE(at));
  const bodyLength = u32(4);
  const fieldsLength = u32(12);
  const bodyAt = 16 + fieldsLength + ((8 - (fieldsLength % 8)) % 8);
  const length = bodyAt + bodyLength;
  if (length > MAX_MESSAGE_BYTES) throw new RangeError('D-Bus message too large');
  if (buffer.length < length) return null;

  const message: DBusReceived = { type: buffer[1], flags: buffer[2], serial: u32(8), body: [] };
  const head = new Reader(buffer.subarray(0, bodyAt), littleEndian, 12);
  for (const [code, value] of head.read(HEADER_FIELDS_TYPE) as [number, DBusValue][]) {
    const field = HEADER_FIELDS[code];
    if (field) (message as unknown as Record<string, DBusValue>)[field[0]] = value;
  }
  if (message.signature) {
    // The body starts on a multiple of 8, so it aligns as if it started at 0.
    const body = new Reader(buffer.subarray(bodyAt, length), littleEndian);
    message.body = parseSignature(message.signature).map((type) => body.read(type));
  }
  return { message, length };
}

/**
 * The session bus address of this login session: what the environment names,
 * else the usual socket in the runtime directory (a Unix path, whatever system
 * runs this), else null.
 */
export function sessionBusAddress(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.DBUS_SESSION_BUS_ADDRESS) return env.DBUS_SESSION_BUS_ADDRESS;
  if (env.XDG_RUNTIME_DIR) return `unix:path=${path.posix.join(env.XDG_RUNTIME_DIR, 'bus')}`;
  return null;
}

/**
 * A bus address ('unix:path=/run/user/1000/bus,guid=...', several separated by
 * ';') as the socket paths to try, in order. An abstract socket's path starts
 * with a zero byte (how Node names one). Other transports are skipped.
 */
export function socketPaths(address: string | null | undefined): string[] {
  const paths: string[] = [];
  for (const entry of String(address || '').split(';')) {
    const colon = entry.indexOf(':');
    if (colon < 0 || entry.slice(0, colon) !== 'unix') continue;
    const options: Record<string, string> = {};
    for (const pair of entry.slice(colon + 1).split(',')) {
      const equals = pair.indexOf('=');
      if (equals > 0) options[pair.slice(0, equals)] = unescapeAddress(pair.slice(equals + 1));
    }
    if (options.path) paths.push(options.path);
    else if (options.abstract) paths.push(`\0${options.abstract}`);
  }
  return paths;
}

/**
 * A bus address value with its %XX escapes decoded.
 */
function unescapeAddress(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Connects to the session bus and says hello. Resolves to the connection.
 * `address` defaults to the session's own; rejects when there is no bus to
 * reach or it refuses us.
 */
export function connectSessionBus({
  address = sessionBusAddress(),
  timeoutMs = 5000,
}: { address?: string | null; timeoutMs?: number } = {}): Promise<DBusConnection> {
  const paths = socketPaths(address);
  if (!paths.length) return Promise.reject(new Error('No D-Bus session bus address'));
  return paths
    .reduce<Promise<DBusConnection>>(
      (previous, socketPath) => previous.catch(() => openConnection(socketPath, timeoutMs)),
      Promise.reject(new Error('unreachable')),
    )
    .catch((err: unknown) => {
      throw new Error(`D-Bus session bus not reachable: ${(err as Error | null)?.message}`);
    });
}

/**
 * A call waiting for its reply.
 */
interface PendingCall {
  resolve: (body: DBusValue[]) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * One connection attempt on a socket: the authentication, then the Hello call
 * that gives the connection its name.
 */
function openConnection(socketPath: string, timeoutMs: number): Promise<DBusConnection> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ path: socketPath });
    const pending = new Map<number, PendingCall>();
    const signalListeners = new Set<(message: DBusReceived) => void>();
    const callListeners = new Set<(message: DBusReceived) => boolean | void>();
    const closeListeners = new Set<() => void>();
    let received: Buffer = Buffer.alloc(0);
    let authenticated = false;
    let closed = false;
    let lastSerial = 0;
    let settled = false;

    const settle = (done: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      done();
    };

    function close(reason?: unknown): void {
      if (closed) return;
      closed = true;
      socket.destroy();
      const err = reason instanceof Error ? reason : new Error('D-Bus connection closed');
      for (const call of pending.values()) {
        clearTimeout(call.timer);
        call.reject(err);
      }
      pending.clear();
      settle(() => reject(err));
      for (const listener of closeListeners) listener();
    }

    const connectTimer = setTimeout(
      () => close(new Error('D-Bus connection timed out')),
      timeoutMs,
    );

    function send(message: DBusMessage): number {
      if (closed) throw new Error('D-Bus connection closed');
      const serial = (lastSerial = (lastSerial % 0xffffffff) + 1);
      socket.write(encodeMessage({ ...message, serial }));
      return serial;
    }

    function call(message: DBusCall, callTimeoutMs = 25_000): Promise<DBusValue[]> {
      return new Promise((resolveCall, rejectCall) => {
        let serial: number;
        try {
          serial = send({ ...message, type: MESSAGE.CALL });
        } catch (err) {
          return void rejectCall(err as Error);
        }
        const timer = setTimeout(() => {
          pending.delete(serial);
          rejectCall(new Error(`D-Bus call ${message.member} timed out`));
        }, callTimeoutMs);
        pending.set(serial, { resolve: resolveCall, reject: rejectCall, timer });
      });
    }

    function dispatch(message: DBusReceived): void {
      if (message.type === MESSAGE.SIGNAL) {
        for (const listener of signalListeners) listener(message);
        return;
      }
      if (message.type === MESSAGE.CALL) {
        for (const listener of callListeners) if (listener(message) === true) return;
        if (message.flags & NO_REPLY_EXPECTED) return;
        // Every connection answers a ping; anything else is not ours.
        const ping = message.interface === 'org.freedesktop.DBus.Peer' && message.member === 'Ping';
        send({
          type: ping ? MESSAGE.RETURN : MESSAGE.ERROR,
          errorName: ping ? undefined : 'org.freedesktop.DBus.Error.UnknownMethod',
          replySerial: message.serial,
          destination: message.sender,
        });
        return;
      }
      const waiting = pending.get(message.replySerial ?? -1);
      if (!waiting) return;
      pending.delete(message.replySerial ?? -1);
      clearTimeout(waiting.timer);
      if (message.type === MESSAGE.ERROR) {
        const text = typeof message.body[0] === 'string' ? message.body[0] : '';
        waiting.reject(new DBusError(message.errorName || 'unknown', text));
      } else {
        waiting.resolve(message.body);
      }
    }

    const connection: DBusConnection = {
      name: '',
      call,
      send,
      onSignal: (listener) => (
        signalListeners.add(listener),
        () => void signalListeners.delete(listener)
      ),
      onCall: (listener) => (
        callListeners.add(listener),
        () => void callListeners.delete(listener)
      ),
      onClose: (listener) => (
        closeListeners.add(listener),
        () => void closeListeners.delete(listener)
      ),
      close: () => close(),
    };

    // The authentication is a few text lines; the messages follow BEGIN.
    function authenticate(): void {
      const end = received.indexOf('\r\n');
      if (end < 0) {
        if (received.length > 4096) close(new Error('D-Bus authentication not understood'));
        return;
      }
      const line = received.toString('latin1', 0, end);
      received = received.subarray(end + 2);
      if (!line.startsWith('OK')) return void close(new Error(`D-Bus refused us (${line})`));
      authenticated = true;
      socket.write('BEGIN\r\n');
      call({ destination: BUS_NAME, path: BUS_PATH, interface: BUS_NAME, member: 'Hello' }).then(
        ([name]) => {
          connection.name = name;
          settle(() => resolve(connection));
        },
        (err) => close(err),
      );
    }

    socket.on('connect', () => {
      // A zero byte opens the stream, then we name ourselves by user id (the
      // bus checks it against the socket's own credentials).
      const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
      socket.write(`\0AUTH EXTERNAL ${Buffer.from(String(uid), 'latin1').toString('hex')}\r\n`);
    });
    socket.on('data', (chunk: Buffer) => {
      received = received.length ? Buffer.concat([received, chunk]) : chunk;
      if (!authenticated) authenticate();
      try {
        while (authenticated && !closed) {
          const decoded = decodeMessage(received);
          if (!decoded) break;
          received = received.subarray(decoded.length);
          dispatch(decoded.message);
        }
      } catch (err) {
        close(err);
      }
    });
    socket.on('error', (err) => close(err));
    socket.on('close', () => close());
  });
}
