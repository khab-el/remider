import { lookup } from 'node:dns';
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { createBrotliDecompress, createGunzip } from 'node:zlib';
import { InputError } from './core.js';

const maxWishes = 500;
const pageLimit = 1024 * 1024;
const imageLimit = 1024 * 1024;
const maxRedirects = 4;
const userAgent = 'TelegramBot (like TwitterBot)';

const blockedAddresses = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blockedAddresses.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2001::', 23], ['2001:db8::', 32], ['2002::', 16],
]) blockedAddresses.addSubnet(network, prefix, 'ipv6');
const globalUnicast = new BlockList();
globalUnicast.addSubnet('2000::', 3, 'ipv6');

export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !blockedAddresses.check(address, 'ipv4');
  if (family === 6) return globalUnicast.check(address, 'ipv6') && !blockedAddresses.check(address, 'ipv6');
  return false;
}

// Validating inside lookup checks the exact addresses used for the connection, so DNS rebinding cannot bypass it.
function publicLookup(hostname, options, callback) {
  lookup(hostname, { family: options.family, hints: options.hints, all: true }, (error, addresses) => {
    if (error) return callback(error);
    if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
      return callback(Object.assign(new Error('Preview address is not public'), { code: 'EBLOCKED' }));
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

// Dedicated agents bypass NODE_USE_ENV_PROXY, so previews never travel through the Telegram VPN.
const agents = { 'http:': new HttpAgent(), 'https:': new HttpsAgent() };

function previewTarget(value, base, allowPrivateNetwork) {
  let url;
  try { url = new URL(value, base); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  if (!allowPrivateNetwork) {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (url.port || (isIP(host) && !isPublicAddress(host))) return null;
  }
  url.hash = '';
  return url;
}

function get(url, accept, signal, allowPrivateNetwork) {
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
      agent: agents[url.protocol],
      signal,
      lookup: allowPrivateNetwork ? undefined : publicLookup,
      headers: { accept, 'accept-encoding': 'gzip, br', 'accept-language': 'ru,en;q=0.8', 'user-agent': userAgent },
    }, resolve);
    request.on('error', reject);
    request.end();
  });
}

async function readBody(response, limit, truncate) {
  const decoders = { gzip: createGunzip, 'x-gzip': createGunzip, br: createBrotliDecompress };
  const encoding = (response.headers['content-encoding'] || 'identity').trim().toLowerCase();
  let stream = response;
  if (encoding !== 'identity') {
    if (!decoders[encoding]) {
      response.destroy();
      throw new Error(`Unsupported content encoding ${encoding}`);
    }
    stream = response.pipe(decoders[encoding]());
    response.on('error', error => stream.destroy(error));
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > limit) {
        if (!truncate) throw new Error('Preview resource is too large');
        break;
      }
    }
  } finally {
    response.destroy();
    stream.destroy();
  }
  return Buffer.concat(chunks).subarray(0, limit);
}

async function download(start, { accept, limit, types, truncate, signal, allowPrivateNetwork }) {
  let url = start;
  for (let redirects = 0; ; redirects++) {
    const response = await get(url, accept, signal, allowPrivateNetwork);
    const status = response.statusCode;
    if ([301, 302, 303, 307, 308].includes(status)) {
      response.destroy();
      url = redirects < maxRedirects && response.headers.location
        ? previewTarget(response.headers.location, url, allowPrivateNetwork) : null;
      if (!url) throw new Error('Preview redirect is not allowed');
      continue;
    }
    if (status < 200 || status > 299) {
      response.destroy();
      throw new Error(`Preview returned HTTP ${status}`);
    }
    const type = String(response.headers['content-type'] || '').toLowerCase();
    if (!types.test(type)) {
      response.destroy();
      throw new Error('Preview returned an unexpected content type');
    }
    return { url, type, body: await readBody(response, limit, truncate) };
  }
}

function decodeHtml(body, contentType) {
  const head = body.subarray(0, 4096).toString('latin1');
  const label = contentType.match(/charset\s*=\s*["']?([\w.:-]+)/i)?.[1] ||
    head.match(/<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i)?.[1] || 'utf-8';
  try {
    return new TextDecoder(label).decode(body);
  } catch {
    return new TextDecoder().decode(body);
  }
}

const namedEntities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeEntities(value) {
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    if (entity[0] !== '#') return namedEntities[entity.toLowerCase()] ?? match;
    const code = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : match;
  });
}

function cleanText(value, limit) {
  const text = decodeEntities(value || '').replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  return [...text].slice(0, limit).join('');
}

function attributes(source) {
  const result = new Map();
  for (const [, name, double, single, bare] of source.matchAll(/([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    const key = name.toLowerCase();
    if (!result.has(key)) result.set(key, double ?? single ?? bare ?? '');
  }
  return result;
}

export function parsePreview(html, pageUrl) {
  const source = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, '');
  const meta = new Map();
  let imageLink;
  for (const [, tag, raw] of source.matchAll(/<(meta|link)\b([^>]*)>/gi)) {
    const attrs = attributes(raw);
    if (tag.toLowerCase() === 'link') {
      if (!imageLink && attrs.get('rel')?.toLowerCase().split(/\s+/).includes('image_src')) imageLink = attrs.get('href');
      continue;
    }
    const key = (attrs.get('property') || attrs.get('name') || attrs.get('itemprop') || '').toLowerCase();
    if (key && attrs.has('content') && !meta.has(key)) meta.set(key, attrs.get('content'));
  }
  const first = keys => keys.map(key => meta.get(key)).find(value => value?.trim());
  const title = cleanText(first(['og:title', 'twitter:title']) || source.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1], 200);
  const image = first(['og:image:secure_url', 'og:image', 'og:image:url', 'twitter:image', 'twitter:image:src', 'image']) || imageLink;
  let imageUrl = null;
  if (image) {
    try {
      const url = new URL(decodeEntities(image.trim()), pageUrl);
      if (['http:', 'https:'].includes(url.protocol)) imageUrl = url.href;
    } catch {}
  }
  return { title, siteName: cleanText(first(['og:site_name']), 100), imageUrl };
}

export function imageType(data) {
  const ascii = (start, end) => data.subarray(start, end).toString('latin1');
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (['GIF87a', 'GIF89a'].includes(ascii(0, 6))) return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(4, 8) === 'ftyp' && ['avif', 'avis'].includes(ascii(8, 12))) return 'image/avif';
  return null;
}

export async function fetchPreview(value, { allowPrivateNetwork = false, timeoutMs = 10000 } = {}) {
  const start = previewTarget(value, undefined, allowPrivateNetwork);
  if (!start) return {};
  const signal = AbortSignal.timeout(timeoutMs);
  const page = await download(start, {
    accept: 'text/html,application/xhtml+xml;q=0.9', limit: pageLimit, types: /^(text\/html|application\/xhtml\+xml)\b/,
    truncate: true, signal, allowPrivateNetwork,
  });
  const preview = parsePreview(decodeHtml(page.body, page.type), page.url);
  const imageTarget = preview.imageUrl && previewTarget(preview.imageUrl, undefined, allowPrivateNetwork);
  if (imageTarget) {
    try {
      const image = await download(imageTarget, {
        accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif', limit: imageLimit,
        types: /^(image\/|application\/octet-stream\b|$)/, truncate: false, signal, allowPrivateNetwork,
      });
      const type = imageType(image.body);
      if (type) preview.image = { data: image.body, type };
    } catch (error) {
      console.error('Wish image preview failed:', error.code || error.message);
    }
  }
  return preview;
}

export function validateWish(db, scopeId, body) {
  let value = typeof body?.url === 'string' ? body.url.trim() : '';
  if (!value || value.length > 2048) throw new InputError('Укажите ссылку до 2048 символов');
  if (!/^[a-z][a-z\d+.-]*:/i.test(value)) value = `https://${value}`;
  let url;
  try { url = new URL(value); } catch { throw new InputError('Некорректная ссылка'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 2048) {
    throw new InputError('Укажите ссылку http или https без логина и пароля');
  }
  if (body.title !== undefined && body.title !== null && typeof body.title !== 'string') throw new InputError('Некорректное название');
  const title = cleanText(body.title, 201);
  if ([...title].length > 200) throw new InputError('Название должно быть не длиннее 200 символов');
  if (db.prepare('SELECT COUNT(*) AS count FROM wishes WHERE user_id = ?').get(scopeId).count >= maxWishes) {
    throw new InputError(`Можно хранить до ${maxWishes} хотелок`);
  }
  return { url: url.href, title };
}

export function insertWish(db, scopeId, wish, preview = {}) {
  if (db.prepare('SELECT COUNT(*) AS count FROM wishes WHERE user_id = ?').get(scopeId).count >= maxWishes) {
    throw new InputError(`Можно хранить до ${maxWishes} хотелок`);
  }
  const title = wish.title || preview.title || new URL(wish.url).hostname;
  return Number(db.prepare(`INSERT INTO wishes (user_id, url, title, site_name, image, image_type)
    VALUES (?, ?, ?, ?, ?, ?)`).run(scopeId, wish.url, title, preview.siteName || '',
    preview.image?.data ?? null, preview.image?.type ?? null).lastInsertRowid);
}

export function listWishes(db, scopeId) {
  return db.prepare(`SELECT id, url, title, site_name, image_type IS NOT NULL AS has_image, is_bought
    FROM wishes WHERE user_id = ? ORDER BY is_bought, id DESC`).all(scopeId);
}

export function wishImage(db, scopeId, id) {
  return db.prepare('SELECT image, image_type FROM wishes WHERE id = ? AND user_id = ? AND image IS NOT NULL').get(id, scopeId);
}

export function setWishBought(db, scopeId, id, bought) {
  if (typeof bought !== 'boolean') throw new InputError('Некорректная отметка покупки');
  return db.prepare('UPDATE wishes SET is_bought = ? WHERE id = ? AND user_id = ?').run(bought ? 1 : 0, id, scopeId).changes > 0;
}

export function deleteWish(db, scopeId, id) {
  return db.prepare('DELETE FROM wishes WHERE id = ? AND user_id = ?').run(id, scopeId).changes > 0;
}
