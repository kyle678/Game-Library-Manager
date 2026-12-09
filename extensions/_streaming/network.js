/**
 * Network helpers: which addresses count as "this network", this PC's
 * addresses, and LAN discovery over UDP broadcast.
 *
 * Discovery: a client sends GLMSTREAM? to the broadcast address of each network
 * this PC is on (and to 127.0.0.1, for two copies on one PC). A host with hosting
 * on answers with its name, device id and port. Hosts only answer addresses on
 * a private network, and the answer holds nothing secret.
 */
const dgram = require('dgram');
const net = require('net');
const os = require('os');

const DISCOVERY_MAGIC = 'GLMSTREAM?';
const DISCOVERY_REPLY = 'GLMSTREAM!';

function ipv4ToInt(ip) {
  return ip.split('.').reduce((n, part) => (n << 8) + Number(part), 0) >>> 0;
}

function intToIpv4(n) {
  return [24, 16, 8, 0].map(shift => (n >>> shift) & 255).join('.');
}

function inRange(ip, base, bits) {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((ipv4ToInt(ip) & mask) >>> 0) === ((ipv4ToInt(base) & mask) >>> 0);
}

/**
 * Whether this PC is on a Tailscale network: an adapter named Tailscale, or
 * one with a single 100.64.0.0/10 address (Tailscale gives each device a /32).
 */
function onTailscale() {
  for (const [ifname, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if ((a.family !== 'IPv4' && a.family !== 4) || a.internal || !inRange(a.address, '100.64.0.0', 10)) continue;
      if (/tailscale/i.test(ifname) || a.netmask === '255.255.255.255') return true;
    }
  }
  return false;
}

/**
 * True for loopback, private (RFC 1918), link-local and IPv6 unique-local
 * addresses: the ones a connection from this PC's own network comes from.
 * Also Tailscale's addresses (100.64.0.0/10) while this PC is on Tailscale:
 * the user's own devices, reaching it from elsewhere. Not otherwise: the same
 * range is a carrier's shared address space (CGNAT), which isn't the user's.
 * (Tailscale's IPv6 addresses, fd7a:115c:a1e0::/48, are unique-local already.)
 */
function isPrivateAddress(address) {
  if (typeof address !== 'string') return false;
  let ip = address.trim().toLowerCase();
  if (ip.startsWith('::ffff:') && net.isIPv4(ip.slice(7))) ip = ip.slice(7);
  if (net.isIPv4(ip)) {
    return inRange(ip, '127.0.0.0', 8) || inRange(ip, '10.0.0.0', 8) || inRange(ip, '172.16.0.0', 12)
      || inRange(ip, '192.168.0.0', 16) || inRange(ip, '169.254.0.0', 16)
      || (inRange(ip, '100.64.0.0', 10) && onTailscale());
  }
  if (net.isIPv6(ip)) {
    return ip === '::1' || /^f[cd][0-9a-f]{2}:/.test(ip) || /^fe[89ab][0-9a-f]:/.test(ip);
  }
  return false;
}

/** This PC's IPv4 addresses on its networks (not loopback), with their broadcast addresses. */
function localNetworks() {
  const result = [];
  for (const [ifname, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal) continue;
      const ip = ipv4ToInt(a.address);
      const mask = ipv4ToInt(a.netmask);
      result.push({ ifname, address: a.address, broadcast: intToIpv4((ip | (~mask >>> 0)) >>> 0) });
    }
  }
  return result;
}

/** Answers discovery requests. Returns { close() }; calls onError if the port can't be used. */
function startResponder({ port, getInfo, onError }) {
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  socket.on('error', (err) => {
    onError(err);
    try { socket.close(); } catch { /* already closed */ }
  });
  socket.on('message', (msg, rinfo) => {
    if (msg.length > 256 || msg.toString('utf8') !== DISCOVERY_MAGIC) return;
    if (!isPrivateAddress(rinfo.address)) return;
    const reply = Buffer.from(DISCOVERY_REPLY + JSON.stringify(getInfo()));
    socket.send(reply, rinfo.port, rinfo.address);
  });
  socket.bind(port);
  return {
    close() {
      try { socket.close(); } catch { /* already closed */ }
    },
  };
}

/**
 * Asks the networks for hosts. Resolves after waitMs to
 * [{ deviceId, name, port, address }] (one entry per device id).
 */
function discover({ port, waitMs = 1500, ownDeviceId = null }) {
  return new Promise((resolve) => {
    const found = new Map();
    const socket = dgram.createSocket('udp4');
    const finish = () => {
      try { socket.close(); } catch { /* already closed */ }
      resolve([...found.values()]);
    };
    socket.on('error', () => finish());
    socket.on('message', (msg, rinfo) => {
      const text = msg.toString('utf8');
      if (!text.startsWith(DISCOVERY_REPLY) || msg.length > 1024) return;
      let info;
      try {
        info = JSON.parse(text.slice(DISCOVERY_REPLY.length));
      } catch {
        return;
      }
      if (!info || typeof info.deviceId !== 'string' || !/^[0-9a-f]{32}$/.test(info.deviceId)) return;
      if (info.deviceId === ownDeviceId) return;
      const entry = {
        deviceId: info.deviceId,
        name: String(info.name || 'PC').slice(0, 64),
        port: Number.isInteger(info.port) ? info.port : port,
        address: rinfo.address,
      };
      // Prefer a real network address over loopback when a host answers on both.
      const prev = found.get(entry.deviceId);
      if (!prev || prev.address.startsWith('127.')) found.set(entry.deviceId, entry);
    });
    socket.bind(0, () => {
      socket.setBroadcast(true);
      const targets = new Set(['255.255.255.255', '127.0.0.1', ...localNetworks().map(n => n.broadcast)]);
      const msg = Buffer.from(DISCOVERY_MAGIC);
      for (const target of targets) socket.send(msg, port, target, () => {});
      setTimeout(finish, waitMs);
    });
  });
}

/** Parses "host", "host:port" or "[v6]:port". Returns { host, port } or null. */
function parseAddress(text, defaultPort) {
  const value = String(text || '').trim();
  if (!value || value.length > 255) return null;
  let host = value;
  let port = defaultPort;
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(value);
  if (v6) {
    host = v6[1];
    if (v6[2]) port = Number(v6[2]);
  } else if ((value.match(/:/g) || []).length === 1) {
    [host, port] = [value.split(':')[0], Number(value.split(':')[1])];
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (!net.isIP(host) && !/^[a-z0-9.-]+$/i.test(host)) return null;
  return { host, port };
}

module.exports = { isPrivateAddress, localNetworks, startResponder, discover, parseAddress };
