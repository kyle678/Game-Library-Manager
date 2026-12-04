const dns = require('dns').promises;
const net = require('net');
const os = require('os');
const path = require('path');

// Talks to a local Ollama server. The model may only answer with Steam's genre
// names (passed in as allowedGenres, from ctx.genres.steam), so AI-detected
// genres line up with the ones read from Steam.

const DEFAULT_PORT = 11434;
const REQUEST_TIMEOUT_MS = 120000; // first request may need to load the model

const SYSTEM_PROMPT =
  'You classify PC games into store genres. Answer with JSON only. ' +
  'Use only genres from the allowed list and pick the 1-4 that fit best. ' +
  'If the program is not a game (a launcher, tool or client app), ' +
  'set is_game to false and genres to [].';

/**
 * Ollama's address: the configured one, else OLLAMA_HOST (as Ollama itself
 * reads it), else the default local port.
 */
function resolveEndpoint(configured) {
  let raw = (configured || process.env.OLLAMA_HOST || '').trim();
  if (!raw) raw = `http://127.0.0.1:${DEFAULT_PORT}`;
  if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`;

  const url = new URL(raw);
  if (url.hostname === '0.0.0.0' || url.hostname === '[::]') url.hostname = '127.0.0.1';
  if (!url.port && url.protocol === 'http:') url.port = String(DEFAULT_PORT);
  return url.origin;
}

function ipv4ToInt(ip) {
  return ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

function inV4Range(ip, base, bits) {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
}

function isLocalAddress(address) {
  let ip = address;
  if (ip.startsWith('::ffff:') && net.isIPv4(ip.slice(7))) ip = ip.slice(7);

  const own = Object.values(os.networkInterfaces()).flat().map(i => i && i.address);
  if (own.includes(ip)) return true;

  if (net.isIPv4(ip)) {
    return [
      ['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16],
      ['100.64.0.0', 10], ['169.254.0.0', 16],
    ].some(([base, bits]) => inV4Range(ip, base, bits));
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    return lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower);
  }
  return false;
}

/**
 * Throws unless the endpoint is this computer or a private network address,
 * so game data never leaves the local network.
 */
async function assertLocalEndpoint(endpoint) {
  const { hostname } = new URL(endpoint);
  const host = hostname.replace(/^\[|\]$/g, '');
  const addresses = net.isIP(host)
    ? [host]
    : (await dns.lookup(host, { all: true })).map(a => a.address);
  const remote = addresses.filter(a => !isLocalAddress(a));
  if (addresses.length === 0 || remote.length > 0) {
    throw new Error(`${hostname} is not a local or private-network address; refusing to send game data there`);
  }
}

async function requestJson(endpoint, route, body, timeoutMs = REQUEST_TIMEOUT_MS, signal = null) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onStop = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onStop, { once: true });
  }
  try {
    const res = await fetch(`${endpoint}${route}`, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Ollama returned HTTP ${res.status}`);
    return data;
  } catch (err) {
    if (err.name === 'AbortError' && signal && signal.aborted) throw new Error('Stopped');
    if (err.name === 'AbortError') throw new Error(`Ollama did not answer within ${Math.round(timeoutMs / 1000)}s`);
    if (err.cause && err.cause.code === 'ECONNREFUSED') throw new Error(`Ollama is not running at ${endpoint}`);
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onStop);
  }
}

async function listModels(endpointSetting) {
  const endpoint = resolveEndpoint(endpointSetting);
  await assertLocalEndpoint(endpoint);
  const data = await requestJson(endpoint, '/api/tags', null, 10000);
  const models = (data.models || [])
    .map(m => m.name)
    .filter(name => typeof name === 'string' && !/embed/i.test(name))
    .sort((a, b) => a.localeCompare(b));
  return { endpoint, models };
}

/**
 * Ask the model for a game's genres. Returns { isGame, genres }, where genres
 * only contains names from allowedGenres. `signal` (an AbortSignal) stops the request.
 */
async function classifyGame(endpointSetting, model, game, allowedGenres, signal = null) {
  const ALLOWED_GENRES = [...allowedGenres];
  const endpoint = resolveEndpoint(endpointSetting);
  await assertLocalEndpoint(endpoint);

  const facts = {
    title: game.name,
    install_folder: game.folderName,
    executables: game.executables.slice(0, 5).map(exe => path.basename(exe)),
    allowed_genres: ALLOWED_GENRES,
  };

  const data = await requestJson(endpoint, '/api/chat', {
    model,
    stream: false,
    think: false,
    options: { temperature: 0 },
    format: {
      type: 'object',
      properties: {
        is_game: { type: 'boolean' },
        genres: { type: 'array', items: { type: 'string', enum: ALLOWED_GENRES } },
      },
      required: ['is_game', 'genres'],
    },
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify(facts) },
    ],
  }, REQUEST_TIMEOUT_MS, signal);

  let parsed;
  try {
    parsed = JSON.parse(data.message && data.message.content);
  } catch {
    throw new Error('The model did not return valid JSON');
  }

  const isGame = parsed.is_game !== false;
  const genres = isGame && Array.isArray(parsed.genres)
    ? [...new Set(parsed.genres.filter(g => ALLOWED_GENRES.includes(g)))].slice(0, 4)
    : [];
  return { isGame, genres };
}

module.exports = { resolveEndpoint, listModels, classifyGame };
