import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, type Socket } from 'node:net';
import { test } from 'node:test';
import { clientKey, createHttpService, type HttpOptions } from '../src/transports/http.js';

type Held = { socket: Socket; status: Promise<number | null> };

async function started(options: HttpOptions) {
  const service = createHttpService({ trustProxy: true, ...options });
  let requests = 0;
  service.server.on('request', () => { requests++; });
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  const address = service.server.address();
  assert.ok(address && typeof address !== 'string');
  return { service, port: address.port, requests: () => requests };
}

async function until(condition: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error('Condition was not reached in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// Sends complete headers and only the first bytes of the announced body.
function slowPost(port: number, peer: string): Held {
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => {});
  socket.write([
    'POST /mcp HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Content-Type: application/json',
    'Accept: application/json, text/event-stream', `x-ipvolt-peer: ${peer}`, 'Content-Length: 100', '', '{"jsonrpc"',
  ].join('\r\n'));
  const status = new Promise<number | null>((resolve) => {
    let text = '';
    socket.on('data', (chunk) => {
      text += chunk.toString('latin1');
      const match = /^HTTP\/1\.1 (\d{3})/.exec(text);
      if (match) resolve(Number(match[1]));
    });
    socket.on('close', () => resolve(null));
  });
  return { socket, status };
}

async function post(port: number, peer: string): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: {
    'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': '2025-11-25', 'x-ipvolt-peer': peer,
  }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) });
  await response.arrayBuffer();
  return response.status;
}

async function egress(port: number, peer: string): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${port}/egress?nonce=${'b'.repeat(32)}`, { headers: { 'x-ipvolt-peer': peer } });
  await response.arrayBuffer();
  return response.status;
}

test('admission key: IPv4 as is, IPv6 by /64, IPv4-mapped IPv6 as its IPv4 address', () => {
  assert.equal(clientKey('203.0.113.5'), '203.0.113.5');
  assert.equal(clientKey('2001:db8:1:2::1'), '2001:db8:1:2::/64');
  for (const same of ['2001:0DB8:0001:0002:ffff:ffff:ffff:ffff', '2001:db8:1:2:a:b:c:d', '2001:db8:1:2::', '2001:db8:1:2::203.0.113.9', '2001:db8:1:2::1%eth0']) {
    assert.equal(clientKey(same), '2001:db8:1:2::/64', same);
  }
  assert.notEqual(clientKey('2001:db8:1:3::1'), clientKey('2001:db8:1:2::1'));
  assert.equal(clientKey('::'), '0:0:0:0::/64');
  assert.equal(clientKey('::ffff:203.0.113.5'), '203.0.113.5');
  assert.equal(clientKey('::ffff:cb00:7105'), '203.0.113.5');
  assert.notEqual(clientKey('::ffff:203.0.113.5'), clientKey('::ffff:203.0.113.6'));
  assert.throws(() => clientKey('not an address'));
});

test('admission: slow bodies from one address cannot take every shared slot', async () => {
  const { service, port, requests } = await started({});
  const held = Array.from({ length: 16 }, () => slowPost(port, '198.51.100.20'));
  try {
    await until(() => requests() === 16);
    assert.equal(await post(port, '203.0.113.7'), 200);
    const refused = (await Promise.all(held.slice(4).map((h) => h.status)));
    assert.deepEqual(refused, Array(12).fill(503));
    for (const h of held) h.socket.destroy();
    // The key's in-progress count is released, so the same address is served again.
    let again = 0;
    for (let attempt = 0; attempt < 40 && again !== 200; attempt++) {
      again = await post(port, '198.51.100.20');
      if (again !== 200) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(again, 200);
  } finally {
    for (const h of held) h.socket.destroy();
    await service.close();
  }
});

test('admission: 64 slow requests from one IPv6 /64 leave room for other clients', async () => {
  const { service, port, requests } = await started({});
  const held = Array.from({ length: 64 }, (_, i) => slowPost(port, `2001:db8:77:1::${(i + 1).toString(16)}`));
  try {
    await until(() => requests() === 64);
    const statuses = await Promise.all(held.map((h) => Promise.race([h.status, new Promise((resolve) => setTimeout(() => resolve('held'), 1000))])));
    assert.equal(statuses.filter((status) => status === 'held').length, 4);
    assert.equal(statuses.filter((status) => status === 503).length, 60);
    assert.equal(await post(port, '203.0.113.8'), 200);
    assert.equal(await post(port, '2001:db8:78:1::1'), 200);
  } finally {
    for (const h of held) h.socket.destroy();
    await service.close();
  }
});

test('admission: a body that does not arrive in time is refused without holding a shared slot', async () => {
  const { service, port, requests } = await started({ maxConcurrent: 1, bodyTimeoutMs: 300 });
  const slow = slowPost(port, '198.51.100.30');
  try {
    await until(() => requests() === 1);
    assert.equal(await post(port, '203.0.113.9'), 200);
    const started = Date.now();
    const status = await Promise.race([slow.status, new Promise((resolve) => setTimeout(() => resolve('held'), 2000))]);
    assert.equal(status, 408);
    assert.ok(Date.now() - started < 2000);
  } finally {
    slow.socket.destroy();
    await service.close();
  }
});

test('admission: addresses within one IPv6 /64 share one request budget', async () => {
  const { service, port } = await started({ requestsPerMinute: 3 });
  try {
    assert.equal(await egress(port, '2001:db8:5:6::1'), 200);
    assert.equal(await egress(port, '2001:db8:5:6::2'), 200);
    assert.equal(await egress(port, '2001:db8:5:6:ffff::3'), 200);
    assert.equal(await egress(port, '2001:db8:5:6::4'), 429);
    assert.equal(await egress(port, '2001:db8:5:7::1'), 200);
  } finally {
    await service.close();
  }
});

test('admission: a full client table does not refuse unrelated new clients', async () => {
  const { service, port } = await started({ maxClients: 4 });
  try {
    for (const peer of ['198.51.100.1', '198.51.100.2', '198.51.100.3', '198.51.100.4']) assert.equal(await egress(port, peer), 200);
    assert.equal(await egress(port, '203.0.113.50'), 200);
    assert.equal(await post(port, '203.0.113.51'), 200);
    // Many addresses from one /64 occupy one entry, not the table.
    for (let i = 1; i <= 20; i++) assert.equal(await egress(port, `2001:db8:9:9::${i.toString(16)}`), 200);
    assert.equal(await egress(port, '203.0.113.52'), 200);
  } finally {
    await service.close();
  }
});

test('admission: limits are validated', () => {
  assert.throws(() => createHttpService({ maxConcurrent: 2, maxPerClient: 3 }), /Invalid resource limit/);
  assert.throws(() => createHttpService({ bodyTimeoutMs: 50 }), /Invalid resource limit/);
  assert.throws(() => createHttpService({ maxPerClient: 0 }), /Invalid resource limit/);
});
