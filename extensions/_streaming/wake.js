/**
 * Waking a sleeping host (Wake-on-LAN), for Game Streaming and Remote Desktop.
 *
 * Host side:
 *   wakeAddress(localAddress)  the network card a client reached this PC on:
 *                              { mac, address, netmask, wifi } (told to paired
 *                              clients, so they can wake it later)
 *   isLocked()                 Windows is showing its sign-in screen
 *   checkHost()                can this PC be woken, and does it ask for
 *                              sign-in after waking? For the Settings page.
 *   stayAwake(owner, on)       keep the PC from sleeping while clients are
 *                              connected (after a wake by a magic packet,
 *                              Windows sleeps again after 2 minutes otherwise)
 * Client side:
 *   sendMagicPacket(wake)      broadcast a magic packet for a saved host
 *
 * Nothing here unlocks the PC or handles a password: a locked PC is reported,
 * not opened.
 */
const dgram = require('dgram');
const os = require('os');
const { execFile } = require('child_process');

const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;
const WOL_PORTS = [9, 7];

const ipv4ToInt = ip => ip.split('.').reduce((n, part) => (n << 8) + Number(part), 0) >>> 0;
const intToIpv4 = n => [24, 16, 8, 0].map(shift => (n >>> shift) & 255).join('.');
const plainIpv4 = address => String(address || '').replace(/^::ffff:/i, '');

/** The card behind this PC's address `localAddress`, or null. */
function wakeAddress(localAddress) {
  const ip = plainIpv4(localAddress);
  for (const [ifname, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if ((a.family !== 'IPv4' && a.family !== 4) || a.internal || a.address !== ip) continue;
      const mac = String(a.mac || '').toLowerCase();
      if (!MAC_RE.test(mac) || mac === '00:00:00:00:00:00') return null; // a tunnel (VPN) has none
      return { mac, address: a.address, netmask: a.netmask, wifi: /wi-?fi|wlan|wireless/i.test(ifname) };
    }
  }
  return null;
}

function cleanWake(wake) {
  if (!wake || typeof wake !== 'object') return null;
  const mac = String(wake.mac || '').toLowerCase();
  if (!MAC_RE.test(mac)) return null;
  const ok = s => typeof s === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(s);
  return {
    mac,
    address: ok(wake.address) ? wake.address : null,
    netmask: ok(wake.netmask) ? wake.netmask : null,
    wifi: wake.wifi === true,
  };
}

/** Where to send a host's magic packet: its network's broadcast address, and everyone's. */
function packetTargets(wake) {
  const out = new Set();
  if (broadcastOf(wake)) out.add(broadcastOf(wake));
  // The same broadcast from each of this PC's own networks, in case the host's moved.
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if ((a.family !== 'IPv4' && a.family !== 4) || a.internal) continue;
      out.add(intToIpv4((ipv4ToInt(a.address) | (~ipv4ToInt(a.netmask) >>> 0)) >>> 0));
    }
  }
  out.add('255.255.255.255');
  return [...out];
}

/** The broadcast address of a saved host's network, or null. */
function broadcastOf(wake) {
  if (!wake || !wake.address || !wake.netmask) return null;
  return intToIpv4((ipv4ToInt(wake.address) | (~ipv4ToInt(wake.netmask) >>> 0)) >>> 0);
}

/** Broadcast a magic packet (6 x FF, then the card's address 16 times). Resolves to the count sent. */
function sendMagicPacket(wakeInfo) {
  const wake = cleanWake(wakeInfo);
  if (!wake) return Promise.reject(new Error("This PC doesn't know how to wake that one yet. Connect to it once while it's awake."));
  const mac = Buffer.from(wake.mac.replace(/:/g, ''), 'hex');
  const packet = Buffer.alloc(6 + 16 * 6, 0xff);
  for (let i = 0; i < 16; i++) mac.copy(packet, 6 + i * 6);
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    let sent = 0;
    let failed = null;
    socket.on('error', (err) => {
      socket.close();
      reject(err);
    });
    socket.bind(0, () => {
      socket.setBroadcast(true);
      const targets = packetTargets(wake);
      let left = targets.length * WOL_PORTS.length;
      for (const host of targets) {
        for (const port of WOL_PORTS) {
          socket.send(packet, port, host, (err) => {
            if (err) failed = err;
            else sent += 1;
            if (--left === 0) {
              socket.close();
              if (sent === 0) reject(failed || new Error('Could not send the wake message'));
              else resolve(sent);
            }
          });
        }
      }
    });
  });
}

/** True when Windows shows its lock or sign-in screen. */
function isLocked() {
  try {
    const { powerMonitor } = require('electron');
    return powerMonitor.getSystemIdleState(1) === 'locked';
  } catch {
    return false;
  }
}

let blocker = null;
const wanting = new Set(); // owners (one per extension) that need the PC awake
/**
 * Keep the PC from sleeping while any owner wants it (on), or drop this
 * owner's wish (off). The screen may still turn off.
 */
function stayAwake(owner, on) {
  if (on) wanting.add(owner);
  else wanting.delete(owner);
  try {
    const { powerSaveBlocker } = require('electron');
    if (wanting.size > 0 && blocker === null) blocker = powerSaveBlocker.start('prevent-app-suspension');
    if (wanting.size === 0 && blocker !== null) {
      powerSaveBlocker.stop(blocker);
      blocker = null;
    }
  } catch {
    blocker = null;
  }
}

function run(file, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      resolve(err ? null : String(stdout || ''));
    });
  });
}

const deviceList = text => (text || '').split(/\r?\n/).map(s => s.trim()).filter(s => s && s !== 'NONE');
/** Device names compared without a "#2" or "(001)" on the end. */
const deviceKey = name => String(name || '').toLowerCase().replace(/\s*(#\d+|\(\d+\))\s*$/, '').trim();

/**
 * Can this PC be woken over the network? {
 *   adapters: [{ name, description, wifi, armed, able }]   connected physical cards
 *   canWake, signInOnWake (true/false/null), sleepStates: string|null, problems: [text]
 * }
 */
async function checkHost() {
  const ps = 'Get-NetAdapter -Physical | Where-Object Status -eq "Up" | Select-Object Name,InterfaceDescription,MediaType | ConvertTo-Json -Compress';
  const [adaptersJson, armedText, ableText, lockText] = await Promise.all([
    run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps]),
    run('powercfg.exe', ['/devicequery', 'wake_armed']),
    run('powercfg.exe', ['/devicequery', 'wake_programmable']),
    run('powercfg.exe', ['/qh', 'SCHEME_CURRENT', 'SUB_NONE', 'CONSOLELOCK']),
  ]);
  let raw = [];
  try {
    const parsed = JSON.parse(adaptersJson || '[]');
    raw = Array.isArray(parsed) ? parsed : [parsed];
  } catch { /* none */ }
  const armed = new Set(deviceList(armedText).map(deviceKey));
  const able = new Set(deviceList(ableText).map(deviceKey));
  const adapters = raw.filter(a => a && typeof a.InterfaceDescription === 'string').map((a) => {
    const description = a.InterfaceDescription;
    const key = deviceKey(description);
    return {
      name: String(a.Name || ''),
      description,
      wifi: /802\.11|wireless|wi-?fi/i.test(`${a.MediaType} ${a.Name} ${description}`),
      armed: armed.has(key),
      able: able.has(key) || armed.has(key),
    };
  });
  let signInOnWake = null;
  const ac = /Current AC Power Setting Index:\s*0x([0-9a-f]+)/i.exec(lockText || '');
  if (ac) signInOnWake = parseInt(ac[1], 16) !== 0;

  const problems = [];
  const wired = adapters.filter(a => !a.wifi);
  const usable = adapters.filter(a => a.armed);
  if (adapters.length === 0) {
    problems.push('No connected network card was found.');
  } else if (usable.length === 0) {
    for (const a of adapters) {
      if (a.wifi) {
        problems.push(`${a.name} (${a.description}) is Wi-Fi. Waking over Wi-Fi rarely works: connect this PC with a network cable.`);
      } else if (a.able) {
        problems.push(`${a.name} (${a.description}) may not wake this PC. In Device Manager, open it, and on Power Management tick "Allow this device to wake the computer" and "Only allow a magic packet to wake the computer".`);
      } else {
        problems.push(`${a.name} (${a.description}) can't wake this PC with its current driver. Install the driver from the card's or the motherboard's maker (it adds "Wake on Magic Packet"), then tick "Allow this device to wake the computer" in Device Manager.`);
      }
    }
    if (wired.length > 0) problems.push('Wake on LAN may also need turning on in the BIOS (often called "Wake on LAN" or "Resume by PCI-E device").');
  }
  return { adapters, canWake: usable.length > 0, signInOnWake, problems };
}

module.exports = { wakeAddress, cleanWake, broadcastOf, sendMagicPacket, isLocked, stayAwake, checkHost };
