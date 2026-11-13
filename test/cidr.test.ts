import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ipInCidrs, parseCidr, parseCidrList, parseIpv4 } from '../src/core/cidr.js';

test('parseIpv4 accepte une adresse valide', () => {
  assert.equal(parseIpv4('192.168.1.10'), 0xc0a8010a);
  assert.equal(parseIpv4('0.0.0.0'), 0);
  assert.equal(parseIpv4('255.255.255.255'), 0xffffffff);
});

test('parseIpv4 refuse les formats douteux', () => {
  for (const bad of [
    '',
    '192.168.1',
    '192.168.1.1.1',
    '256.1.1.1',
    '192.168.01.1', // zéro en tête
    '192.168.1.-1',
    '192.168.1.1 ',
    '0x7f.0.0.1',
    '1e2.0.0.1',
    '::1',
    'localhost',
  ]) {
    assert.equal(parseIpv4(bad), null, bad);
  }
});

test('parseCidr refuse les plages invalides', () => {
  for (const bad of ['192.168.1.0', '192.168.1.0/33', '192.168.1.5/24', '192.168.1.0/', 'a/24']) {
    assert.throws(() => parseCidr(bad), /Plage invalide/, bad);
  }
});

test('parseCidrList exige au moins une plage', () => {
  assert.throws(() => parseCidrList(' , '), /Aucune plage/);
  assert.equal(parseCidrList('192.168.1.0/24, 192.168.0.0/24').length, 2);
});

test('ipInCidrs : appartenance au réseau local', () => {
  const lan = parseCidrList('192.168.1.0/24');
  assert.equal(ipInCidrs('192.168.1.1', lan), true);
  assert.equal(ipInCidrs('192.168.1.254', lan), true);
  assert.equal(ipInCidrs('::ffff:192.168.1.20', lan), true);
  assert.equal(ipInCidrs('192.168.0.1', lan), false);
  assert.equal(ipInCidrs('192.168.2.1', lan), false);
  assert.equal(ipInCidrs('8.8.8.8', lan), false);
  assert.equal(ipInCidrs('127.0.0.1', lan), false);
});

test('ipInCidrs refuse tout ce qui n’est pas une adresse IPv4', () => {
  const lan = parseCidrList('192.168.1.0/24');
  for (const bad of ['', '::1', 'fe80::1', '192.168.1.1, 8.8.8.8', '192.168.1.1/24', 'unknown']) {
    assert.equal(ipInCidrs(bad, lan), false, bad);
  }
});

test('ipInCidrs : plusieurs plages (évolution vers 192.168.0.0/24)', () => {
  const both = parseCidrList('192.168.1.0/24,192.168.0.0/24');
  assert.equal(ipInCidrs('192.168.0.7', both), true);
  assert.equal(ipInCidrs('192.168.1.7', both), true);
  assert.equal(ipInCidrs('192.168.3.7', both), false);
});
