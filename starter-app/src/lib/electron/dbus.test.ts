//==============================================================================
// Unit tests for the app's small D-Bus client (electron/dbus.cjs): the wire
// format on its own, then two connections talking through a real bus.
//==============================================================================

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dbus, HAS_DBUS, startTestBus, type TestBus } from './testBus';

const { MESSAGE, variant, parseSignature, encodeMessage, decodeMessage, socketPaths } = dbus;

/**
 * A message through the encoder then the decoder.
 */
function roundTrip(signature: string, body: unknown[]) {
  const bytes = encodeMessage({
    type: MESSAGE.CALL,
    serial: 7,
    path: '/a/b',
    interface: 'x.Y',
    member: 'Do',
    destination: 'x.y.z',
    signature,
    body,
  });
  const decoded = decodeMessage(bytes);
  expect(decoded.length).toBe(bytes.length);
  return decoded.message;
}

describe('signatures', () => {
  it('splits a signature into its complete types', () => {
    expect(parseSignature('sa{sv}u').map((t: { code: string }) => t.code)).toEqual(['s', 'a', 'u']);
    expect(parseSignature('oa(sa{sv})sa{sv}')).toHaveLength(4);
    expect(parseSignature('')).toEqual([]);
  });

  it('refuses a signature that is not well formed', () => {
    for (const bad of ['a', '(s', '()', '{sv}x}', 'a{s}', 'z', 's)']) {
      expect(() => parseSignature(bad), bad).toThrow();
    }
  });
});

describe('the wire format', () => {
  it('keeps the header fields', () => {
    const m = roundTrip('', []);
    expect(m).toMatchObject({
      type: MESSAGE.CALL,
      serial: 7,
      path: '/a/b',
      interface: 'x.Y',
      member: 'Do',
      destination: 'x.y.z',
      body: [],
    });
  });

  it('keeps every basic type, at every alignment', () => {
    const body = [1, 'é', true, -2, 65535, -70000, 4000000000, 1.5, '/o/p', 'as', false, 255];
    expect(roundTrip('ysbnqiudogby', body).body).toEqual(body);
  });

  it('keeps 64-bit integers: a number when it fits, else a BigInt', () => {
    expect(roundTrip('xt', [-5, 2 ** 40]).body).toEqual([-5, 2 ** 40]);
    expect(roundTrip('t', [2n ** 63n]).body).toEqual([2n ** 63n]);
  });

  it('keeps arrays, structs, dictionaries and variants', () => {
    const shortcuts = [
      ['next', { description: variant('s', 'Next'), preferred_trigger: variant('s', 'CTRL+n') }],
      ['stop', {}],
    ];
    const m = roundTrip('oa(sa{sv})sa{sv}', ['/s', shortcuts, '', { n: variant('u', 3) }]);
    expect(m.body).toEqual([
      '/s',
      [
        ['next', { description: 'Next', preferred_trigger: 'CTRL+n' }],
        ['stop', {}],
      ],
      '',
      { n: 3 },
    ]);
    expect(roundTrip('aay', [[[1, 2], [], [3]]]).body).toEqual([[[1, 2], [], [3]]]);
    expect(roundTrip('v', [variant('a(yv)', [[1, variant('s', 'x')]])]).body).toEqual([[[1, 'x']]]);
  });

  it('keeps a message far larger than the writer starts with', () => {
    const many = Array.from({ length: 300 }, (_, i) => [
      `shortcut-${i}`,
      { description: variant('s', `Action number ${i}`), n: variant('u', i) },
    ]);
    const body = roundTrip('a(sa{sv})s', [many, 'x'.repeat(5000)]).body;
    expect(body[0]).toHaveLength(300);
    expect(body[0][299]).toEqual(['shortcut-299', { description: 'Action number 299', n: 299 }]);
    expect(body[1]).toBe('x'.repeat(5000));
  });

  it('waits for a message that is not all there, and takes one at a time', () => {
    const one = encodeMessage({ type: MESSAGE.SIGNAL, serial: 1, signature: 's', body: ['a'] });
    const two = encodeMessage({ type: MESSAGE.SIGNAL, serial: 2, signature: 's', body: ['b'] });
    expect(decodeMessage(one.subarray(0, 10))).toBeNull();
    expect(decodeMessage(one.subarray(0, one.length - 1))).toBeNull();
    const first = decodeMessage(Buffer.concat([one, two]));
    expect(first.message.body).toEqual(['a']);
    expect(first.length).toBe(one.length);
  });

  it('reads a big-endian message', () => {
    // A signal with the body "hi" (signature s), as a big-endian sender writes
    // it.
    const fields = Buffer.from([8, 1, 0x67, 0, 0, 0, 0, 0]); // (8, variant g "s")
    fields[4] = 1;
    fields[5] = 0x73;
    const head = Buffer.alloc(16);
    head.write('B', 0);
    head[1] = MESSAGE.SIGNAL;
    head[3] = 1;
    head.writeUInt32BE(7, 4);
    head.writeUInt32BE(9, 8);
    head.writeUInt32BE(fields.length - 1, 12);
    const body = Buffer.from([0, 0, 0, 2, 0x68, 0x69, 0]);
    const m = decodeMessage(Buffer.concat([head, fields, body])).message;
    expect(m).toMatchObject({ type: MESSAGE.SIGNAL, serial: 9, signature: 's', body: ['hi'] });
  });

  it('refuses bytes that are not a message, and bodies that do not fit', () => {
    expect(() => decodeMessage(Buffer.alloc(16, 1))).toThrow();
    expect(() => encodeMessage({ type: 1, serial: 1, signature: 'ss', body: ['a'] })).toThrow();
    expect(() => encodeMessage({ type: 1, serial: 1, signature: 's', body: ['a\0b'] })).toThrow();
    expect(() => encodeMessage({ type: 1, serial: 1, signature: 'y', body: [300] })).toThrow();
  });
});

describe('bus addresses', () => {
  it('finds the unix sockets of an address', () => {
    expect(socketPaths('unix:path=/run/user/1000/bus,guid=abc')).toEqual(['/run/user/1000/bus']);
    expect(socketPaths('tcp:host=x,port=1;unix:abstract=/tmp/d%2Dbus;unix:path=/b')).toEqual([
      '\0/tmp/d-bus',
      '/b',
    ]);
    expect(socketPaths('')).toEqual([]);
  });

  it('falls back to the runtime directory', () => {
    expect(dbus.sessionBusAddress({ DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x' })).toBe(
      'unix:path=/x',
    );
    expect(dbus.sessionBusAddress({ XDG_RUNTIME_DIR: '/run/user/7' })).toBe(
      'unix:path=/run/user/7/bus',
    );
    expect(dbus.sessionBusAddress({})).toBeNull();
  });
});

describe.skipIf(!HAS_DBUS)('on a real bus', () => {
  let testBus: TestBus;
  beforeAll(async () => {
    testBus = await startTestBus();
  });
  afterAll(() => testBus.stop());

  const connect = () => dbus.connectSessionBus({ address: testBus.address });

  it('connects and gets a unique name', async () => {
    const a = await connect();
    const b = await connect();
    expect(a.name).toMatch(/^:\d+\.\d+$/);
    expect(b.name).not.toBe(a.name);
    a.close();
    b.close();
  });

  it('calls a method on another connection and gets its reply or its error', async () => {
    const server = await connect();
    const client = await connect();
    server.onCall((m: any) => {
      if (m.member === 'Echo') {
        server.send({
          type: MESSAGE.RETURN,
          replySerial: m.serial,
          destination: m.sender,
          signature: 'sa{sv}',
          body: [`${m.body[0]}!`, { from: variant('s', m.sender) }],
        });
        return true;
      }
      return false;
    });
    const target = { destination: server.name, path: '/t', interface: 'test.T' };
    await expect(
      client.call({ ...target, member: 'Echo', signature: 's', body: ['hey'] }),
    ).resolves.toEqual(['hey!', { from: client.name }]);
    // A call nobody handles gets the standard error; a ping gets an answer.
    await expect(client.call({ ...target, member: 'Nope' })).rejects.toMatchObject({
      dbusName: 'org.freedesktop.DBus.Error.UnknownMethod',
    });
    await expect(
      client.call({ ...target, interface: 'org.freedesktop.DBus.Peer', member: 'Ping' }),
    ).resolves.toEqual([]);
    server.close();
    client.close();
  });

  it('receives the signals it asked the bus for', async () => {
    const sender = await connect();
    const listener = await connect();
    const got: any[] = [];
    listener.onSignal((m: any) => m.interface === 'test.T' && got.push(m));
    await listener.call({
      destination: dbus.BUS_NAME,
      path: dbus.BUS_PATH,
      interface: dbus.BUS_NAME,
      member: 'AddMatch',
      signature: 's',
      body: ["type='signal',interface='test.T'"],
    });
    sender.send({
      type: MESSAGE.SIGNAL,
      path: '/t',
      interface: 'test.T',
      member: 'Ping',
      signature: 'ot',
      body: ['/x', 12],
    });
    await expect.poll(() => got.length).toBe(1);
    expect(got[0]).toMatchObject({ sender: sender.name, member: 'Ping', body: ['/x', 12] });
    sender.close();
    listener.close();
  });

  it('fails its pending calls and tells its listeners when it ends', async () => {
    const server = await connect();
    const client = await connect();
    server.onCall(() => true); // never answers
    let closed = 0;
    client.onClose(() => closed++);
    const call = client.call({
      destination: server.name,
      path: '/t',
      interface: 'x.Y',
      member: 'M',
    });
    client.close();
    await expect(call).rejects.toThrow(/closed/);
    expect(closed).toBe(1);
    expect(() =>
      client.send({ type: MESSAGE.SIGNAL, path: '/t', interface: 'x.Y', member: 'M' }),
    ).toThrow();
    server.close();
  });

  it('times a call out', async () => {
    const server = await connect();
    const client = await connect();
    server.onCall(() => true);
    await expect(
      client.call({ destination: server.name, path: '/t', interface: 'x.Y', member: 'M' }, 50),
    ).rejects.toThrow(/timed out/);
    server.close();
    client.close();
  });

  it('rejects when there is no bus to reach', async () => {
    await expect(dbus.connectSessionBus({ address: 'unix:path=/nonexistent/bus' })).rejects.toThrow(
      /not reachable/,
    );
    await expect(dbus.connectSessionBus({ address: '' })).rejects.toThrow(/No D-Bus/);
  });
});
