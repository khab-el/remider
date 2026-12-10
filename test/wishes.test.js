import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { openDatabase } from '../src/core.js';
import { createGroup, deleteGroup } from '../src/groups.js';
import { fetchPreview, insertWish, isPublicAddress, listWishes, parsePreview, validateWish } from '../src/wishes.js';

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fixture')]);

test('preview parser reads Open Graph tags in any attribute order and resolves relative images', () => {
  const html = `<html><head><title>Запасной</title>
    <script>document.write('<meta property="og:title" content="Из скрипта">')</script>
    <!-- <meta property="og:image" content="/comment.png"> -->
    <meta content='PlayStation&nbsp;5 &amp; геймпад &#x1F3AE;' property=og:title>
    <meta name="og:site_name" content="Магазин">
    <meta property="og:image" content="/images/ps5.png?a=1&amp;b=2">
  </head></html>`;
  assert.deepEqual(parsePreview(html, 'https://shop.example/item/1'), {
    title: 'PlayStation 5 & геймпад 🎮', siteName: 'Магазин', imageUrl: 'https://shop.example/images/ps5.png?a=1&b=2',
  });
  assert.deepEqual(parsePreview('<title> Только\n заголовок </title><link rel="image_src" href="javascript:alert(1)">', 'https://a.example/'),
    { title: 'Только заголовок', siteName: '', imageUrl: null });
});

test('only public unicast addresses are allowed for previews', () => {
  for (const address of ['8.8.8.8', '2a00:1450:4010:c05::64']) assert.equal(isPublicAddress(address), true, address);
  for (const address of ['127.0.0.1', '10.1.2.3', '172.18.0.2', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::', 'localhost']) {
    assert.equal(isPublicAddress(address), false, address);
  }
});

test('preview never connects to local addresses or non-default ports', async t => {
  let requests = 0;
  const server = createServer((req, res) => { requests++; res.end('<title>secret</title>'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  assert.deepEqual(await fetchPreview(`http://127.0.0.1:${server.address().port}/`), {});
  for (const url of ['http://127.0.0.1/', 'http://0x7f.1/', 'http://[::ffff:7f00:1]/', 'http://user:pass@example.com/', 'file:///etc/passwd']) {
    assert.deepEqual(await fetchPreview(url), {}, url);
  }
  await assert.rejects(fetchPreview('http://localhost/'), { code: 'EBLOCKED' });
  assert.equal(requests, 0);
});

test('preview follows redirects, decodes compressed legacy charsets, and keeps only real images', async t => {
  const server = createServer((req, res) => {
    if (req.url === '/start') return res.writeHead(302, { location: '/page' }).end();
    if (req.url === '/page') {
      const html = Buffer.concat([Buffer.from('<meta property="og:title" content="'), Buffer.from([0xcf, 0xf1]), Buffer.from('5"><meta property="og:image" content="/img">')]);
      return res.writeHead(200, { 'content-type': 'text/html; charset=windows-1251', 'content-encoding': 'gzip' }).end(gzipSync(html));
    }
    if (req.url === '/img') return res.writeHead(200, { 'content-type': 'image/png' }).end(png);
    if (req.url === '/fake') {
      return res.writeHead(200, { 'content-type': 'text/html' }).end('<meta property="og:image" content="/not-image">');
    }
    if (req.url === '/not-image') return res.writeHead(200, { 'content-type': 'image/png' }).end('<svg onload="alert(1)">');
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const preview = await fetchPreview(`${base}/start`, { allowPrivateNetwork: true });
  assert.equal(preview.title, 'Пс5');
  assert.deepEqual(preview.image, { data: png, type: 'image/png' });
  assert.equal((await fetchPreview(`${base}/fake`, { allowPrivateNetwork: true })).image, undefined);
});

test('wishes validate links, fall back to the host name, and are removed with their group', () => {
  const db = openDatabase(':memory:');
  assert.throws(() => validateWish(db, 1, { url: 'javascript:alert(1)' }), /http или https/);
  assert.throws(() => validateWish(db, 1, { url: '' }), /ссылку/);
  const wish = validateWish(db, 1, { url: ' shop.example/ps5 ', title: '' });
  assert.deepEqual(wish, { url: 'https://shop.example/ps5', title: '' });
  insertWish(db, 1, wish);
  assert.equal(listWishes(db, 1)[0].title, 'shop.example');
  const group = createGroup(db, 1, 'Семья');
  insertWish(db, -group, validateWish(db, -group, { url: 'https://shop.example/tv', title: 'Телевизор' }), { siteName: 'Магазин' });
  assert.deepEqual(listWishes(db, -group).map(({ title, site_name }) => [title, site_name]), [['Телевизор', 'Магазин']]);
  deleteGroup(db, group, 1);
  assert.equal(listWishes(db, -group).length, 0);
  assert.equal(listWishes(db, 1).length, 1);
  db.close();
});
