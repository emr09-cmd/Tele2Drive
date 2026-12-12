'use strict';
// Regression tests for the data-safety fixes made before 1.0.0. Each block reproduces a way the
// beta could lose or corrupt files and checks it no longer does. Runs offline, no Telegram.
const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { IndexStore } = require('../src/index-store');
const { mesclarIndices, reconciliarMensagensPrincipal, pareceErroEmMassa } = require('../src/sync');
const { DriveServer } = require('../src/webdav');
const { Pastas } = require('../src/pastas');
const { TelegramStorage } = require('../src/telegram');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tdsafe-'));
const ok = (m) => console.log('OK:', m);
const f = (p, id, mtime = 1) => ({ path: p, type: 'file', size: 1, parts: [{ msgId: id, size: 1 }], mtime });

function req(port, method, p, { body, headers = {}, chunks } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Authorization: 'Bearer t', ...headers } }, (res) => {
      const ch = []; res.on('data', (c) => ch.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(ch), complete: res.complete }));
      res.on('error', (e) => resolve({ status: res.statusCode, error: e, body: Buffer.concat(ch) }));
    });
    r.on('error', (e) => resolve({ error: e }));
    if (chunks) { for (const c of chunks) r.write(c); setTimeout(() => r.destroy(), 100); return; }
    if (body) r.write(body);
    r.end();
  });
}

(async () => {
  // 1) COPY/MOVE that would delete their own source
  {
    const ix = new IndexStore(path.join(tmp, 'mv.json'));
    ix.mkdirp('/A/B', true);
    ix.putFile('/A/B/x.txt', { size: 1, parts: [{ msgId: 1, size: 1 }] });
    assert.throws(() => ix.copy('/A/B/x.txt', '/A/B/x.txt', true), /onto itself/);
    assert.throws(() => ix.copy('/A', '/A/B/C', true), /onto itself/);
    assert.throws(() => ix.copy('/A/B', '/A', true), /onto itself/);
    assert.throws(() => ix.move('/A/B', '/A', true), /contains the source/);
    assert.throws(() => ix.copy('/A/B/x.txt', '/Missing/x.txt'), /does not exist/);
    assert.ok(ix.get('/A/B/x.txt'), 'source untouched after refused operations');
    ix.copy('/A/B/x.txt', '/A/y.txt');
    ix.move('/A/y.txt', '/A/z.txt');
    assert.ok(ix.get('/A/z.txt') && ix.get('/A/B/x.txt'));
    ok('copy/move refuse to overwrite their own source or its parents');
  }

  // 2) corrupt local index -> previous copy is used
  {
    const file = path.join(tmp, 'idx.json');
    const ix = new IndexStore(file);
    ix.putFile('/one.txt', { size: 1, parts: [{ msgId: 1, size: 1 }] }); ix.saveNow();
    ix.putFile('/two.txt', { size: 1, parts: [{ msgId: 2, size: 1 }] }); ix.saveNow();
    fs.writeFileSync(file, '{"nodes": [trunc'); // power cut mid-write
    const ix2 = new IndexStore(file);
    assert.strictEqual(ix2.load(), true);
    assert.strictEqual(ix2.loadedFrom, 'backup');
    assert.ok(ix2.get('/one.txt'), 'backup copy loaded');
    fs.rmSync(file + '.bak');
    assert.strictEqual(new IndexStore(file).load(), false, 'no readable copy -> load() says so');
    ok('a damaged index falls back to the previous good copy');
  }

  // 3) merge with a local index OLDER than the base must not delete what it lacks
  {
    const mk = (rev, nodes) => ({ rev, nodes: [{ path: '/', type: 'dir' }, ...nodes], meta: {} });
    const base = mk(10, [f('/a.txt', 1), f('/b.txt', 2), f('/c.txt', 3)]);
    const remoto = mk(10, [f('/a.txt', 1), f('/b.txt', 2), f('/c.txt', 3)]);
    const vazio = mk(0, []);
    const r = mesclarIndices(base, vazio, remoto);
    assert.deepStrictEqual(r.json.nodes.map((n) => n.path).sort(), ['/a.txt', '/b.txt', '/c.txt'], 'empty/old local keeps the remote files');
    const antigo = mk(4, [f('/a.txt', 1)]);
    assert.strictEqual(mesclarIndices(base, antigo, remoto).json.nodes.length, 3, 'restored-from-backup local keeps the remote files');
    // a real deletion (local descends from base) is still honoured
    const apagou = mk(11, [f('/a.txt', 1), f('/c.txt', 3)]);
    assert.deepStrictEqual(mesclarIndices(base, apagou, remoto).json.nodes.map((n) => n.path).sort(), ['/a.txt', '/c.txt']);
    ok('merge never treats an outdated local index as mass deletion');
  }

  // 4) "deleted on Telegram" circuit breaker
  {
    assert.strictEqual(pareceErroEmMassa(2, 3), false);
    assert.strictEqual(pareceErroEmMassa(30, 40), true);
    assert.strictEqual(pareceErroEmMassa(30, 100), false);
    const ix = new IndexStore(path.join(tmp, 'rec.json'));
    for (let i = 1; i <= 40; i++) ix.putFile(`/f${i}.txt`, { size: 1, parts: [{ msgId: i, size: 1 }] });
    const logs = [];
    const n = await reconciliarMensagensPrincipal({ async mensagensExistem(_r, ids) { return ids.map(() => false); } }, ix, (m) => logs.push(m));
    assert.strictEqual(n, 0);
    assert.strictEqual(ix.stats().files, 40, 'nothing removed when the whole channel looks empty');
    assert.ok(logs.some((l) => /too many/.test(l)));
    // multi-part file with one missing part: index entry goes, the other parts are NOT deleted
    const ix2 = new IndexStore(path.join(tmp, 'rec2.json'));
    ix2.putFile('/big.bin', { size: 2, parts: [{ msgId: 1, size: 1 }, { msgId: 2, size: 1 }] });
    const apagadas = [];
    await reconciliarMensagensPrincipal({ async mensagensExistem(_r, ids) { return ids.map((id) => id !== 1); } }, ix2, () => {}, async (p) => apagadas.push(...p));
    assert.ok(!ix2.get('/big.bin'));
    assert.deepStrictEqual(apagadas, [], 'surviving parts stay on Telegram');
    ok('mass "missing" answers are ignored; surviving parts are never deleted');
  }

  // 5) WebDAV: short reads are errors, aborted uploads are never saved
  {
    const ix = new IndexStore(path.join(tmp, 'dav.json'));
    const msgs = new Map();
    let n = 1;
    const storage = {
      novoEnvio({ nome }) { const ch = []; return { escrever: async (b) => { ch.push(Buffer.from(b)); }, concluir: async () => { const d = Buffer.concat(ch); const id = n++; msgs.set(id, d); return { msgId: id, size: d.length }; }, cancelar() {} }; },
      async *readRange(pt, s, e) { const d = msgs.get(pt.msgId); yield d.subarray(s, Math.min(e + 1, d.length)); },
      async deleteMessages(ids) { ids.forEach((i) => msgs.delete(i)); },
      async mensagensExistem(_r, ids) { return ids.map((i) => msgs.has(i)); },
    };
    const srv = new DriveServer({ index: ix, storage, token: 't', log: () => {} });
    const port = await srv.listen(0);
    assert.strictEqual((await req(port, 'GET', '/')).status, 200);
    assert.strictEqual((await req(port, 'GET', '/', { headers: { Authorization: 'Bearer wrong' } })).status, 401);
    assert.strictEqual((await req(port, 'PUT', '/ok.bin', { body: Buffer.alloc(1000, 7) })).status, 201);
    const good = await req(port, 'GET', '/ok.bin');
    assert.strictEqual(good.body.length, 1000);
    // Telegram hands back fewer bytes than the index says -> connection error, not a "complete" file
    msgs.set(ix.get('/ok.bin').parts[0].msgId, Buffer.alloc(600, 7));
    const short = await req(port, 'GET', '/ok.bin');
    assert.ok(short.error || short.complete === false || short.body.length !== 1000, 'truncated read is not delivered as complete');
    assert.ok(!(short.complete && short.body.length === 600), 'no silent 600-byte copy');
    // chunked upload (no Content-Length) cut off mid-way
    const antes = msgs.size;
    await req(port, 'PUT', '/cut.bin', { headers: { 'Transfer-Encoding': 'chunked' }, chunks: [Buffer.alloc(500, 1)] });
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(!ix.get('/cut.bin') || ix.get('/cut.bin').size === 0, 'aborted upload is not saved as a file');
    assert.strictEqual(msgs.size, antes, 'its uploaded pieces were removed again');
    // COPY onto itself through WebDAV
    const self = await req(port, 'COPY', '/ok.bin', { headers: { Destination: '/ok.bin' } });
    assert.ok(self.status >= 400 && ix.get('/ok.bin'), 'COPY onto itself refused, file kept');
    await srv.close();
    ok('downloads never end short silently; cut uploads are discarded');
  }

  // 6) split-file pieces sent by another PC are not imported as loose files
  {
    const ix = new IndexStore(path.join(tmp, 'pst.json'));
    const ref = { type: 'channel', id: '500', hash: 'h' };
    const velho = Math.floor(Date.now() / 1000) - 3600;
    const canal = [
      { id: 1, date: velho, message: '📁 /Docs/video.mkv (part 1/2)', info: { name: 'video.mkv.parte001', size: 10 } },
      { id: 2, date: velho, message: '📁 /Docs/video.mkv (part 2/2)', info: { name: 'video.mkv.parte002', size: 10 } },
      { id: 3, date: velho, message: '', info: { name: 'phone.jpg', size: 10 } },
    ];
    const engine = { index: ix, tg: { async *varrerCanal() { for (const m of canal) yield { msg: m, info: m.info }; } }, log: () => {}, apagarOrfas: async () => {} };
    const pa = new Pastas(engine);
    ix.mkdirp('/Docs', true);
    pa.mapa()['/docs'] = { path: '/Docs', title: 'Docs', ref, lastId: 0, at: 1 };
    await pa.importar();
    const nomes = ix.list('/Docs').map((x) => x.path);
    assert.deepStrictEqual(nomes, ['/Docs/phone.jpg'], 'only the phone upload became a file');
    ok('pieces of split files are left for the index, not imported as junk');
  }

  // 7) read cache key includes the main channel id
  {
    const tg = Object.create(TelegramStorage.prototype);
    tg.peer = { channelId: { toString: () => '111' } };
    const a = tg._chavePrev({ msgId: 5, size: 10 });
    tg.peer = { channelId: { toString: () => '222' } };
    assert.notStrictEqual(tg._chavePrev({ msgId: 5, size: 10 }), a, 'same message number in another channel = another cache entry');
    assert.strictEqual(tg._tamEsperado({ msgId: 1, size: 1500000 }, 1048576), 1500000 - 1048576);
    assert.strictEqual(tg._tamEsperado({ msgId: 1, size: 10, thumb: 'y' }, 0), null);
    ok('cached chunks can never be served for a different account or channel');
  }

  // 8) the last index backups are kept on Telegram
  {
    const { Engine } = require('../src/engine');
    const dir = path.join(tmp, 'eng');
    fs.mkdirSync(dir, { recursive: true });
    const e = new Engine({ dataDir: dir, rclonePath: path.join(dir, 'none.exe'), config: {}, saveConfig: () => {}, log: () => {} });
    let id = 100;
    const apagadas = [];
    e.tg = { peer: {}, async findLatestIndex() { return { msgId: id, igual: true }; }, async backupIndex() { return ++id; }, async deleteMessages(ids) { apagadas.push(...ids); } };
    for (let i = 0; i < 8; i++) await e.backupNow();
    assert.strictEqual(e.config.backupsIndice.length, 5);
    assert.deepStrictEqual(e.config.backupsIndice, [104, 105, 106, 107, 108]);
    assert.deepStrictEqual(apagadas.sort(), [101, 102, 103]);
    clearTimeout(e._backupTimer); clearTimeout(e._emitT); clearTimeout(e.index._saveTimer);
    ok('older index backups are kept for recovery (last 5)');
  }

  // 9) sealed index: nothing readable on Telegram without the password
  {
    const cifra = require('../src/cifra');
    const { chave, cofre } = cifra.criarCofre('senha-forte');
    const json = { rev: 7, nodes: [{ path: '/', type: 'dir' }, { path: '/Secret plans.pdf', type: 'file', size: 12345, parts: [{ msgId: 3, size: 12345, cx: 'aaa' }] }], meta: { cifra: cofre } };
    const env = cifra.selarIndice(chave, json);
    const txt = JSON.stringify(env);
    assert.ok(!txt.includes('Secret') && !txt.includes('12345'), 'no names or sizes in the envelope');
    assert.deepStrictEqual(cifra.abrirIndice(chave, env).nodes, json.nodes);
    assert.throws(() => cifra.abrirIndice(require('crypto').randomBytes(32), env), /another encryption key/);
    const mexido = { ...env, dados: Buffer.from(Buffer.from(env.dados, 'base64').map((b, i) => (i === 5 ? b ^ 1 : b))).toString('base64') };
    assert.throws(() => cifra.abrirIndice(chave, mexido), 'tampered envelope is rejected');
    assert.throws(() => cifra.selarIndice(require('crypto').randomBytes(32), json), /does not belong/);

    // new computer, no local index, sealed index on Telegram -> locked until the password
    const { Engine } = require('../src/engine');
    const dir = path.join(tmp, 'eng-selado');
    fs.mkdirSync(dir, { recursive: true });
    const e = new Engine({ dataDir: dir, rclonePath: path.join(dir, 'none.exe'), config: {}, saveConfig: () => {}, log: () => {} });
    const salvos = [];
    e.tg = { peer: {}, chave: null, async findLatestIndex(k) { return k && k >= 50 ? { msgId: 50, igual: true } : { msgId: 50, data: env }; }, async backupIndex(j, k) { salvos.push({ j, k }); return 60 + salvos.length; }, async deleteMessages() {} };
    e.server = { port: 1 };
    await e._loadIndex(false);
    assert.strictEqual(e.index.stats().files, 0);
    assert.ok(e._cifraInfo().indiceTrancado && e._cifraInfo().precisaSenha, 'UI asks for the password');
    await e.backupNow();
    assert.strictEqual(salvos.length, 0, 'no backup while locked (would replace the encrypted index)');
    await assert.rejects(e.mount(), /encrypted/, 'drive does not mount empty');
    assert.throws(() => e.desbloquearCifra('wrong-pass'), /Wrong/);
    e.desbloquearCifra('senha-forte');
    assert.ok(e.index.get('/Secret plans.pdf'), 'index loaded after the password');
    assert.ok(!e._cifraInfo().indiceTrancado);
    await e.backupNow();
    assert.strictEqual(salvos.length, 1);
    assert.ok(salvos[0].k && salvos[0].k.equals(chave), 'backup is sealed with the account key');
    clearTimeout(e._backupTimer); clearTimeout(e._emitT); clearTimeout(e.index._saveTimer);

    // merge: a remote index older than the base (fresh install that saw nothing) deletes nothing
    const mk = (rev, nodes) => ({ rev, nodes: [{ path: '/', type: 'dir' }, ...nodes], meta: {} });
    const base = mk(10, [f('/a.txt', 1), f('/b.txt', 2)]);
    assert.strictEqual(mesclarIndices(base, mk(12, [f('/a.txt', 1), f('/b.txt', 2)]), mk(1, [])).json.nodes.length, 2);
    ok('the index on Telegram is sealed; a new PC waits for the password instead of overwriting it');
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('ALL OK (safety)');
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
