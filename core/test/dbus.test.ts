// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests for the core's small D-Bus client (dbus.ts): the wire format on
// its own, then two connections talking through a real bus.
//==============================================================================

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import {
  BUS_NAME,
  BUS_PATH,
  MESSAGE,
  connectSessionBus,
  decodeMessage,
  encodeMessage,
  parseSignature,
  sessionBusAddress,
  socketPaths,
  variant,
  type DBusReceived,
} from '../src/dbus.ts';
import { HAS_DBUS, startTestBus, until, type TestBus } from './dbus-test-bus.ts';

/**
 * A message through the encoder then the decoder.
 */
function roundTrip(signature: string, body: unknown[]): DBusReceived {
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
  assert.ok(decoded);
  assert.equal(decoded.length, bytes.length);
  return decoded.message;
}

test('a signature splits into its complete types', () => {
  assert.deepEqual(
    parseSignature('sa{sv}u').map((t) => t.code),
    ['s', 'a', 'u'],
  );
  assert.equal(parseSignature('oa(sa{sv})sa{sv}').length, 4);
  assert.deepEqual(parseSignature(''), []);
});

test('a signature that is not well formed is refused', () => {
  for (const bad of ['a', '(s', '()', '{sv}x}', 'a{s}', 'z', 's)']) {
    assert.throws(() => parseSignature(bad), bad);
  }
});

test('the wire format keeps the header fields', () => {
  const m = roundTrip('', []);
  assert.equal(m.type, MESSAGE.CALL);
  assert.equal(m.serial, 7);
  assert.equal(m.path, '/a/b');
  assert.equal(m.interface, 'x.Y');
  assert.equal(m.member, 'Do');
  assert.equal(m.destination, 'x.y.z');
  assert.deepEqual(m.body, []);
});

test('the wire format keeps every basic type, at every alignment', () => {
  const body = [1, 'é', true, -2, 65535, -70000, 4000000000, 1.5, '/o/p', 'as', false, 255];
  assert.deepEqual(roundTrip('ysbnqiudogby', body).body, body);
});

test('64-bit integers: a number when it fits, else a BigInt', () => {
  assert.deepEqual(roundTrip('xt', [-5, 2 ** 40]).body, [-5, 2 ** 40]);
  assert.deepEqual(roundTrip('t', [2n ** 63n]).body, [2n ** 63n]);
});

test('the wire format keeps arrays, structs, dictionaries and variants', () => {
  const shortcuts = [
    ['next', { description: variant('s', 'Next'), preferred_trigger: variant('s', 'CTRL+n') }],
    ['stop', {}],
  ];
  const m = roundTrip('oa(sa{sv})sa{sv}', ['/s', shortcuts, '', { n: variant('u', 3) }]);
  assert.deepEqual(m.body, [
    '/s',
    [
      ['next', { description: 'Next', preferred_trigger: 'CTRL+n' }],
      ['stop', {}],
    ],
    '',
    { n: 3 },
  ]);
  assert.deepEqual(roundTrip('aay', [[[1, 2], [], [3]]]).body, [[[1, 2], [], [3]]]);
  assert.deepEqual(roundTrip('v', [variant('a(yv)', [[1, variant('s', 'x')]])]).body, [[[1, 'x']]]);
});

test('a message far larger than the writer starts with', () => {
  const many = Array.from({ length: 300 }, (_, i) => [
    `shortcut-${i}`,
    { description: variant('s', `Action number ${i}`), n: variant('u', i) },
  ]);
  const body = roundTrip('a(sa{sv})s', [many, 'x'.repeat(5000)]).body;
  assert.equal(body[0].length, 300);
  assert.deepEqual(body[0][299], ['shortcut-299', { description: 'Action number 299', n: 299 }]);
  assert.equal(body[1], 'x'.repeat(5000));
});

test('a message that is not all there waits; one is taken at a time', () => {
  const one = encodeMessage({ type: MESSAGE.SIGNAL, serial: 1, signature: 's', body: ['a'] });
  const two = encodeMessage({ type: MESSAGE.SIGNAL, serial: 2, signature: 's', body: ['b'] });
  assert.equal(decodeMessage(one.subarray(0, 10)), null);
  assert.equal(decodeMessage(one.subarray(0, one.length - 1)), null);
  const first = decodeMessage(Buffer.concat([one, two]));
  assert.ok(first);
  assert.deepEqual(first.message.body, ['a']);
  assert.equal(first.length, one.length);
});

test('a big-endian message is read', () => {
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
  const decoded = decodeMessage(Buffer.concat([head, fields, body]));
  assert.ok(decoded);
  const m = decoded.message;
  assert.equal(m.type, MESSAGE.SIGNAL);
  assert.equal(m.serial, 9);
  assert.equal(m.signature, 's');
  assert.deepEqual(m.body, ['hi']);
});

test('bytes that are not a message, and bodies that do not fit, are refused', () => {
  assert.throws(() => decodeMessage(Buffer.alloc(16, 1)));
  assert.throws(() => encodeMessage({ type: 1, serial: 1, signature: 'ss', body: ['a'] }));
  assert.throws(() => encodeMessage({ type: 1, serial: 1, signature: 's', body: ['a\0b'] }));
  assert.throws(() => encodeMessage({ type: 1, serial: 1, signature: 'y', body: [300] }));
});

test('the unix sockets of a bus address', () => {
  assert.deepEqual(socketPaths('unix:path=/run/user/1000/bus,guid=abc'), ['/run/user/1000/bus']);
  assert.deepEqual(socketPaths('tcp:host=x,port=1;unix:abstract=/tmp/d%2Dbus;unix:path=/b'), [
    '\0/tmp/d-bus',
    '/b',
  ]);
  assert.deepEqual(socketPaths(''), []);
});

test('the session bus address falls back to the runtime directory', () => {
  assert.equal(sessionBusAddress({ DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x' }), 'unix:path=/x');
  assert.equal(sessionBusAddress({ XDG_RUNTIME_DIR: '/run/user/7' }), 'unix:path=/run/user/7/bus');
  assert.equal(sessionBusAddress({}), null);
});

describe('on a real bus', { skip: !HAS_DBUS }, () => {
  let testBus: TestBus;
  before(async () => {
    testBus = await startTestBus();
  });
  after(() => testBus.stop());

  const connect = () => connectSessionBus({ address: testBus.address });

  test('connects and gets a unique name', async () => {
    const a = await connect();
    const b = await connect();
    assert.match(a.name, /^:\d+\.\d+$/);
    assert.notEqual(b.name, a.name);
    a.close();
    b.close();
  });

  test('calls a method on another connection and gets its reply or its error', async () => {
    const server = await connect();
    const client = await connect();
    server.onCall((m) => {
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
    assert.deepEqual(
      await client.call({ ...target, member: 'Echo', signature: 's', body: ['hey'] }),
      ['hey!', { from: client.name }],
    );
    // A call nobody handles gets the standard error; a ping gets an answer.
    await assert.rejects(client.call({ ...target, member: 'Nope' }), {
      dbusName: 'org.freedesktop.DBus.Error.UnknownMethod',
    });
    assert.deepEqual(
      await client.call({ ...target, interface: 'org.freedesktop.DBus.Peer', member: 'Ping' }),
      [],
    );
    server.close();
    client.close();
  });

  test('receives the signals it asked the bus for', async () => {
    const sender = await connect();
    const listener = await connect();
    const got: DBusReceived[] = [];
    listener.onSignal((m) => {
      if (m.interface === 'test.T') got.push(m);
    });
    await listener.call({
      destination: BUS_NAME,
      path: BUS_PATH,
      interface: BUS_NAME,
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
    await until(() => got.length === 1);
    assert.equal(got[0].sender, sender.name);
    assert.equal(got[0].member, 'Ping');
    assert.deepEqual(got[0].body, ['/x', 12]);
    sender.close();
    listener.close();
  });

  test('fails its pending calls and tells its listeners when it ends', async () => {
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
    await assert.rejects(call, /closed/);
    assert.equal(closed, 1);
    assert.throws(() =>
      client.send({ type: MESSAGE.SIGNAL, path: '/t', interface: 'x.Y', member: 'M' }),
    );
    server.close();
  });

  test('times a call out', async () => {
    const server = await connect();
    const client = await connect();
    server.onCall(() => true);
    await assert.rejects(
      client.call({ destination: server.name, path: '/t', interface: 'x.Y', member: 'M' }, 50),
      /timed out/,
    );
    server.close();
    client.close();
  });

  test('rejects when there is no bus to reach', async () => {
    await assert.rejects(
      connectSessionBus({ address: 'unix:path=/nonexistent/bus' }),
      /not reachable/,
    );
    await assert.rejects(connectSessionBus({ address: '' }), /No D-Bus/);
  });
});
