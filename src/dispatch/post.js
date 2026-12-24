import { lookup } from 'node:dns';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';

// Anyone with an account can enter a webhook address, so it must never reach our own machine, our
// hosting company's internal services or a private network. Only public addresses are allowed, and the
// check is made on the very address we connect to: a name could otherwise change between check and use.
const reserved = new BlockList();
for (const [network, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
]) {
  reserved.addSubnet(network, bits, 'ipv4');
}
// These carry an IPv4 address inside, which could be a private one.
for (const [network, bits] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
]) {
  reserved.addSubnet(network, bits, 'ipv6');
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

export function isPublicAddress(address) {
  const version = isIP(address);
  if (version === 4) return !reserved.check(address, 'ipv4');
  return version === 6 && globalV6.check(address, 'ipv6') && !reserved.check(address, 'ipv6');
}

function publicLookup(hostname, options, callback) {
  lookup(hostname, { ...options, all: true }, (err, found) => {
    if (err) return callback(err);
    const addresses = found.filter(({ address }) => isPublicAddress(address));
    if (!addresses.length) return callback(new Error('it is not a public address'));
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

/** Sends a POST to a public https address. Does not follow redirects. Resolves to { status }. */
export function postPublicly(address, { headers, body }) {
  return new Promise((resolve, reject) => {
    const url = new URL(address);
    if (url.protocol !== 'https:') throw new Error('it must start with https://');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(host) && !isPublicAddress(host)) throw new Error('it is not a public address');
    const req = request(url, { method: 'POST', headers, lookup: publicLookup, signal: AbortSignal.timeout(15_000) }, (res) => {
      resolve({ status: res.statusCode });
      res.destroy(); // the answer itself does not matter
    });
    req.on('error', reject);
    req.end(body);
  });
}
