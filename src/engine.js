'use strict';
// Liga tudo: Telegram + índice + servidor local + montagem da unidade.
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { IndexStore } = require('./index-store');
const { TelegramStorage } = require('./telegram');
const { DriveServer } = require('./webdav');
const { Mounter, winfspInstalled, freeLetters, limparCacheAntigo } = require('./mount');
const { lerChaveEmbutida } = require('./chave-api');
const QRCode = require('qrcode');
const { importarConversas, mesclarIndices, migrarCategorias, reconciliarMensagensPrincipal } = require('./sync');
const { Pastas } = require('./pastas');
const { Miniaturas } = require('./miniaturas');
const cifra = require('./cifra');

function normalizaTelefone(p) {
  let s = String(p || '').trim();
  let d = s.replace(/[^0-9]/g, '');
  if (s.startsWith('00')) d = d.slice(2); // 00xx -> +xx
  if (d.length < 8) throw new Error('Incomplete number. Include the country code, e.g. +1 555 000 0000');
  return '+' + d;
}

const BACKUPS_MANTIDOS = 5; // index backups kept in the channel

const comTempo = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out')), ms))]);

class Engine {
  /**
   * @param {object} o
   * @param {string} o.dataDir  pasta de dados (índice, cache, temporários)
   * @param {string} o.rclonePath
   * @param {(cfg:object)=>void} o.saveConfig  persiste config (segredos já cifrados pelo main)
   * @param {object} o.config   config atual {apiId, apiHash, session, channel, letter, cacheSizeGB, lastBackupMsgId}
   */
  constructor({ dataDir, rclonePath, config, saveConfig, log, onState }) {
    this.dataDir = dataDir;
    this.config = config || {};
    this.saveConfig = saveConfig || (() => {});
    this.logLines = [];
    this.log = (...a) => {
      const line = `[${new Date().toLocaleTimeString('en-US')}] ` + a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
      this.logLines.push(line); if (this.logLines.length > 300) this.logLines.shift();
      if (log) log(line);
      this._emit();
    };
    this.onState = onState || (() => {});
    this.tg = null;
    this.index = new IndexStore(path.join(dataDir, 'indice.json'));
    this.server = null;
    this.mounter = new Mounter({ rclonePath, cacheDir: path.join(this._pastaCache(), 'cache'), log: this.log });
    this.mounter.onUnexpectedExit = () => { this.miniaturas.parar(); this.log('The drive was unmounted unexpectedly.'); this._emit(); };
    this.miniaturas = new Miniaturas({ dir: dataDir, index: this.index, letra: () => (this.mounter.mode === 'rclone' ? this.mounter.letter : null), log: this.log, onChange: () => this._emit() });
    this.user = null;
    // reconectando | desconectado | aguardando-qr | aguardando-codigo | aguardando-senha | conectado | montado
    this.status = this.config.session && this._api() ? 'reconectando' : 'desconectado';
    this._backupTimer = null;
    this._backingUp = false;
    this.index.onChange = () => { this._scheduleBackup(); this._emit(); };
    this.pastas = new Pastas(this);
  }

  /** Onde ficam os caches (padrão: pasta de dados; a pessoa pode escolher outro disco em Opções). */
  _pastaCache() { return this.config.pastaCache || this.dataDir; }
  _limitePrevias() { const mb = this.config.cachePreviasMB; return mb === undefined || mb === null ? 1024 : Math.max(0, Number(mb) || 0); }

  async refreshLetters() { this._letters = await freeLetters(this.mounter.letter); this._emit(); return this._letters; }

  _emit() { clearTimeout(this._emitT); this._emitT = setTimeout(() => this.onState(this.state()), 100); }

  state() {
    const s = this.index.stats();
    return {
      status: this.status,
      semRede: !!this._semRede,
      user: this.user,
      hasApi: !!this._api(),
      apiKey: this.apiKeySource(),
      phone: this._phone || '',
      qr: this.qr,
      channel: this.config.channel ? { title: this.config.channel.title } : null,
      mounted: this.mounter.letter ? { letter: this.mounter.letter, mode: this.mounter.mode } : null,
      letter: this.config.letter || 'T',
      cacheSizeGB: this.config.cacheSizeGB || 10,
      modoEnvio: this.config.modoEnvio === 'cache' ? 'cache' : 'direto',
      pastaCache: this._pastaCache(),
      cachePreviasMB: this._limitePrevias(),
      cifra: this._cifraInfo(),
      freeLetters: this._letters || [],
      winfsp: winfspInstalled(),
      rclone: this.mounter.hasRclone(),
      stats: s,
      activity: this._atividadeVisivel(),
      log: this.logLines.slice(-80),
      dataDir: this.dataDir,
      sync: this._syncInfo(),
      previas: this.tg && this.tg.previas ? this.tg.previas.info() : null,
      miniaturas: { ...this.miniaturas.info(), ligado: this.config.miniaturas !== false },
    };
  }

  /**
   * Transferências mostradas na tela. Leituras pequenas (o Windows montando ícones/miniaturas e o
   * pré-carregador) ficam ocultas: só aparece download de verdade (cópia, abrir arquivo grande).
   */
  _atividadeVisivel() {
    if (!this.server) return [];
    const mini = this.miniaturas.atual ? this.miniaturas.atual.split('/').pop() : null;
    return [...this.server.active.values()].filter((a) => a.type !== 'baixando' || (a.name !== mini && a.done >= 8 * 1024 * 1024));
  }

  _newClient(session) {
    if (this.tg) this.tg.disconnect();
    const k = this._api();
    if (!k) throw new Error('App key not configured.');
    const lim = this._limitePrevias();
    this.tg = new TelegramStorage({ apiId: k.apiId, apiHash: k.apiHash, session: session === undefined ? this.config.session : session, log: this.log, cacheDir: lim > 0 ? path.join(this._pastaCache(), 'previas') : null });
    if (this.tg.previas) this.tg.previas.limite = lim * 1024 * 1024;
    this._carregarChave();
  }

  // ---------- Criptografia opcional dos arquivos ----------
  _carregarChave() {
    if (!this.tg) return;
    this.tg.chave = null;
    if (!this.config.chaveCifra) return;
    try {
      const k = Buffer.from(this.config.chaveCifra, 'base64');
      const cofre = this.index.meta.cifra;
      if (k.length === 32 && (!cofre || !cofre.id || cofre.id === cifra.idChave(k))) this.tg.chave = k;
    } catch {}
  }

  _cifraInfo() {
    const cofre = this.index.meta.cifra;
    const temChave = !!(this.tg && this.tg.chave);
    return { ligado: !!this.config.cifrar && temChave, existe: !!cofre, desbloqueada: temChave, precisaSenha: !!cofre && !temChave, indiceTrancado: !!this._trancado };
  }

  _guardarChave(k) {
    this.config.chaveCifra = k.toString('base64');
    if (this.tg) this.tg.chave = k;
  }

  /** Key used to seal the index backup: only when it really belongs to this account's key vault. */
  _chaveIndice() {
    const k = this.tg && this.tg.chave, cofre = this.index.meta.cifra;
    return k && cofre && cofre.id === cifra.idChave(k) ? k : null;
  }

  /**
   * Opens a sealed index read from the channel. Returns the remote with plain data, or null when
   * this computer does not have the password yet. In that case the drive stays "locked": the key
   * vault is copied in so the password can be entered, and nothing is backed up (a stale index
   * from here must not replace the newer encrypted one).
   */
  _abrirRemoto(remoto) {
    if (!remoto || !remoto.data || !cifra.estaSelado(remoto.data)) return remoto;
    const env = remoto.data;
    const candidatas = [this.tg && this.tg.chave];
    try { if (this.config.chaveCifra) candidatas.push(Buffer.from(this.config.chaveCifra, 'base64')); } catch {}
    for (const k of candidatas) {
      if (!k || k.length !== 32 || env.cifra.id !== cifra.idChave(k)) continue;
      const data = cifra.abrirIndice(k, env); // tampered or corrupt envelope throws: nothing is applied
      if (this.tg) this.tg.chave = k;
      if (this._trancado && this._trancado.msgId <= remoto.msgId) this._trancado = null;
      return { ...remoto, data };
    }
    if (!this._trancado || this._trancado.msgId < remoto.msgId) {
      this._trancado = remoto;
      const atual = this.index.meta.cifra;
      if (!atual || atual.id !== env.cifra.id || (env.cifra.at || 0) > (atual.at || 0)) this.index.meta.cifra = env.cifra;
      this.log('The drive index on Telegram is encrypted. Enter the encryption password in Options > Encryption to load it on this computer.');
      this._emit();
    }
    return null;
  }

  /** After the password was accepted: load the index that was waiting for it. */
  _aposDesbloquear() {
    const r = this._trancado;
    if (!r) return;
    this._trancado = null;
    let aberto;
    try { aberto = this._abrirRemoto(r); } catch (e) { this._trancado = r; throw e; }
    if (!aberto) return;
    if (this._semLocal) {
      this._semLocal = false;
      this.index.fromJSON(aberto.data);
      this.index.saveNow();
      this._gravarBase(aberto.data);
      this.config.lastBackupMsgId = aberto.msgId;
      this.saveConfig(this.config);
      migrarCategorias(this.index, this.log);
      this.log(`Encrypted index opened: ${this.index.stats().files} files.`);
    } else this._aplicarRemoto(aberto);
    this._emit();
    if (this.server && !this.mounter.letter && this.onLoggedIn) this.onLoggedIn();
  }

  /** Liga a criptografia dos próximos envios. 1ª vez cria a chave; depois só confere a senha. */
  async ligarCifra(senha) {
    if (!this.tg) throw new Error('Sign in to Telegram first.');
    await this.buscarMudancas().catch(() => {}); // outro PC pode já ter criado a chave
    let k;
    if (this.index.meta.cifra && this.tg.chave && !senha) k = this.tg.chave; // já desbloqueada neste PC
    else if (this.index.meta.cifra) k = cifra.abrirCofre(this.index.meta.cifra, senha);
    else {
      const r = cifra.criarCofre(senha);
      k = r.chave;
      this.index.meta.cifra = r.cofre;
      this.index.changed();
      this.log('Encryption key created. Keep the password: without it nobody can open the encrypted files.');
    }
    this._guardarChave(k);
    this.config.cifrar = true;
    this.saveConfig(this.config);
    this._aposDesbloquear();
    this.index.changed(); // the next index backup goes sealed
    this.log('Encryption on: the next uploaded files and the drive index are encrypted.');
    this._emit();
    return this._cifraInfo();
  }

  desligarCifra() {
    this.config.cifrar = false;
    this.saveConfig(this.config);
    this.log('Encryption off for the next uploads (files already encrypted still open).');
    this._emit();
    return this._cifraInfo();
  }

  /** Outro computador: digita a senha para abrir os arquivos cifrados. */
  desbloquearCifra(senha) {
    if (!this.index.meta.cifra) throw new Error('No encrypted files in this account.');
    this._guardarChave(cifra.abrirCofre(this.index.meta.cifra, senha));
    this.saveConfig(this.config);
    this._aposDesbloquear();
    this.log('Encryption password accepted: the encrypted files open on this computer now.');
    this._emit();
    return this._cifraInfo();
  }

  trocarSenhaCifra(atual, nova) {
    if (!this.index.meta.cifra) throw new Error('Encryption is not turned on yet.');
    const k = cifra.abrirCofre(this.index.meta.cifra, atual);
    this.index.meta.cifra = cifra.embrulhar(k, nova);
    this._guardarChave(k);
    this._aposDesbloquear();
    this.index.changed();
    this.saveConfig(this.config);
    this.log('Encryption password changed.');
    this._emit();
    return this._cifraInfo();
  }

  /** Chave própria (avançado) tem prioridade; senão usa a embutida no app. */
  _api() {
    if (this.config.apiId && this.config.apiHash) return { apiId: this.config.apiId, apiHash: this.config.apiHash };
    return lerChaveEmbutida();
  }

  /** Which app key this install uses: one the user typed in, or the one embedded in the build. */
  apiKeySource() {
    if (this.config.apiId && this.config.apiHash) return { source: 'user', apiId: String(this.config.apiId) };
    const k = lerChaveEmbutida();
    return k ? { source: 'builtin', apiId: String(k.apiId) } : { source: 'none', apiId: null };
  }

  /**
   * Saves a user-supplied Telegram app key. The existing session was created with the old
   * key, so it is dropped: the next login uses the new one. Returns { apiId }.
   */
  async setApiKey(apiId, apiHash) {
    const id = String(apiId || '').trim();
    const hash = String(apiHash || '').trim().toLowerCase();
    if (!/^\d{5,12}$/.test(id)) throw new Error('api_id must be 5 to 12 digits.');
    if (!/^[0-9a-f]{32}$/.test(hash)) throw new Error('api_hash must be 32 hexadecimal characters (0-9, a-f).');
    const mudou = String(this.config.apiId || '') !== id || String(this.config.apiHash || '') !== hash;
    this.config.apiId = id;
    this.config.apiHash = hash;
    if (mudou && this.config.session) await this.logout();
    else { this.saveConfig(this.config); this._emit(); }
    return { apiId: id };
  }

  /** Goes back to the key embedded in this build (if any). Drops the session when it changes. */
  async clearApiKey() {
    if (!this.config.apiId && !this.config.apiHash) return true;
    delete this.config.apiId;
    delete this.config.apiHash;
    if (this.config.session) await this.logout();
    else { this.saveConfig(this.config); this._emit(); }
    return true;
  }

  // ---------- Login por QR Code ----------
  async startQr() {
    if (this._qrCancel) return; // já rodando
    if (this.status === 'reconectando') return; // ainda entrando com o login salvo
    const cancel = { cancelled: false };
    this._qrCancel = cancel;
    try {
      this._newClient('');
      await this.tg.connect();
      this.status = 'aguardando-qr';
      this._emit();
      const r = await this.tg.qrLogin(async (url, expires) => {
        if (cancel.cancelled) return;
        const dataUrl = await QRCode.toDataURL(url, { margin: 1, width: 320, color: { dark: '#04121a', light: '#ffffff' } });
        this.qr = { dataUrl, expires };
        this._emit();
      }, cancel);
      this.qr = null;
      if (r.needPassword) { this.status = 'aguardando-senha'; this._emit(); return r; }
      await this._afterLogin();
      return r;
    } catch (e) {
      this.qr = null;
      if (e.cancelled) return { cancelled: true };
      if (this.status === 'aguardando-qr') this.status = 'desconectado';
      this._emit();
      throw e;
    } finally {
      if (this._qrCancel === cancel) this._qrCancel = null;
    }
  }

  cancelQr() {
    const c = this._qrCancel;
    if (!c) return;
    c.cancelled = true;
    if (c.wake) c.wake();
    this._qrCancel = null;
    this.qr = null;
    if (this.status === 'aguardando-qr') this.status = 'desconectado';
    this._emit();
  }

  /**
   * Ao abrir o app: entra com o login salvo. Sem internet (PC acabou de ligar), tenta de novo sozinho
   * até conseguir. Só pede login de novo se o Telegram disser que a sessão foi encerrada.
   */
  async resume() {
    if (!this._api() || !this.config.session) { this.log(`No saved login (key: ${this._api() ? 'ok' : 'missing'}, session: ${this.config.session ? 'ok' : 'empty'}). Showing login.`); this.status = 'desconectado'; this._emit(); return false; }
    this.log('Signing in with the saved login...');
    this.status = 'reconectando';
    this._emit();
    for (let t = 0; this.status === 'reconectando'; t++) {
      try {
        this._newClient();
        await comTempo(this.tg.connect(), 25000);
        const r = await comTempo(this.tg.sessaoValida(), 25000);
        if (r === false) {
          this.log('Telegram ended this session (removed under Devices?). Sign in again.');
          this.config.session = ''; this.saveConfig(this.config);
          this.status = 'desconectado'; this._emit();
          return false;
        }
        if (this.status !== 'reconectando') return false;
        await this._afterLogin();
        return true;
      } catch (e) {
        if (this.status !== 'reconectando') return false;
        const seg = Math.min(5 * (t + 1), 30);
        this._semRede = true;
        this.log(`No connection to Telegram (${e.errorMessage || e.message}). Retrying in ${seg}s...`);
        this._emit();
        await new Promise((res) => { this._acordar = res; setTimeout(res, seg * 1000); });
      } finally { this._semRede = this.status === 'reconectando' && this._semRede; }
    }
    return false;
  }

  /** "Entrar com outra conta" enquanto reconecta. */
  pararReconexao() {
    if (this.status !== 'reconectando') return;
    this.status = 'desconectado';
    if (this._acordar) this._acordar();
    if (this.tg) this.tg.disconnect();
    this._emit();
  }

  async sendCode(phone) {
    phone = normalizaTelefone(phone);
    this.cancelQr();
    this._newClient('');
    await this.tg.connect();
    const r = await this.tg.sendCode(phone);
    this.status = 'aguardando-codigo';
    this.log('Code sent to', phone, r.viaApp ? '(in the Telegram app)' : '(by SMS)');
    this._emit();
    return r;
  }

  async signIn(code) {
    const r = await this.tg.signIn(code);
    if (r.needPassword) { this.status = 'aguardando-senha'; this._emit(); return r; }
    await this._afterLogin();
    return r;
  }

  async checkPassword(pw) {
    await this.tg.checkPassword(pw);
    await this._afterLogin();
    return { ok: true };
  }

  async _afterLogin() {
    this.qr = null;
    this.config.session = this.tg.sessionString();
    // com tempo limite: se o Telegram não responder (ex.: app fechado à força há pouco), tenta de novo
    this.user = await comTempo(this.tg.me(), 30000);
    this.log('Signed in as', this.user.name || this.user.phone);
    const ch = await comTempo(this.tg.ensureChannel(this.config.channel), 60000);
    const anterior = this.config.channel && this.config.channel.id;
    if (anterior && String(anterior) !== String(ch.id)) {
      // The local index points at messages of another channel: keep it aside instead of letting the
      // checks below conclude that every file was deleted.
      this._arquivarIndiceLocal(anterior);
      this.config.lastBackupMsgId = null;
      this.log(`The drive channel changed. The previous local index was kept as indice-${anterior}.json.`);
    }
    if (ch.created) this.log('Private channel created:', ch.title);
    else this.log('Using channel:', ch.title || this.config.channel?.title);
    this.config.channel = { id: ch.id, hash: ch.hash, title: ch.title || this.config.channel?.title || 'Tele2Drive' };
    this.saveConfig(this.config);
    await this._loadIndex(ch.created);
    this._carregarChave();
    if (this.index.meta.cifra && !this.tg.chave) this.log('This account has encrypted files: enter the password in Options > Encryption to open them on this computer.');
    this.status = 'conectado';
    await this._startServer();
    this._iniciarTimers();
    this._emit();
    if (this.onLoggedIn) this.onLoggedIn();
  }

  _arqIndice() { return path.join(this.dataDir, 'indice.json'); }

  _arquivarIndiceLocal(sufixo) {
    const destino = path.join(this.dataDir, `indice-${String(sufixo).replace(/[^\w-]/g, '')}.json`);
    try { if (fs.existsSync(this._arqIndice())) fs.copyFileSync(this._arqIndice(), destino); } catch {}
    for (const f of [this._arqIndice(), this._arqIndice() + '.bak', this._arqIndice() + '.tmp', this._arqBase()]) { try { fs.rmSync(f, { force: true }); } catch {} }
    this.index._reset();
  }

  async _loadIndex(fresh) {
    const hasLocal = this.index.load();
    if (hasLocal && this.index.loadedFrom === 'backup') {
      // The previous copy is older than the last sync: the base no longer describes it.
      try { fs.rmSync(this._arqBase(), { force: true }); } catch {}
      this.log('The local index was damaged: the previous copy was restored and will be merged with the one on Telegram.');
    }
    if (fresh) { if (!hasLocal) this.index.saveNow(); return; }
    if (!hasLocal) {
      // Nothing local: the index on Telegram is the only copy. If it cannot be read right now,
      // stop here — carrying on with an empty index would overwrite the real one at the next backup.
      let remoto;
      try { remoto = await this.tg.findLatestIndex(null); }
      catch (e) { throw new Error('Could not read the drive index from Telegram (' + (e.errorMessage || e.message) + '). Try again in a moment.'); }
      if (remoto && remoto.data && cifra.estaSelado(remoto.data)) {
        const aberto = this._abrirRemoto(remoto);
        if (!aberto) { this._semLocal = true; return; } // waits for the password (drive is not mounted)
        remoto = aberto;
      }
      if (remoto && remoto.data) {
        this.index.fromJSON(remoto.data);
        this.index.saveNow();
        this._gravarBase(remoto.data);
        this.config.lastBackupMsgId = remoto.msgId;
        this.saveConfig(this.config);
        this.log(`Index restored from Telegram (${this.index.stats().files} files).`);
      } else this.log('No index found on Telegram: starting with an empty drive.');
      migrarCategorias(this.index, this.log);
      this.log(`Index: ${this.index.stats().files} files, ${this.index.stats().dirs} folders.`);
      return;
    }
    try {
      const remoto = this._abrirRemoto(await this.tg.findLatestIndex(this.config.lastBackupMsgId));
      if (remoto && !remoto.igual) this._aplicarRemoto(remoto);
    } catch (e) { this.log('Could not read the index from the channel:', e.message); }
    migrarCategorias(this.index, this.log);
    this.log(`Index: ${this.index.stats().files} files, ${this.index.stats().dirs} folders.`);
  }

  // ---------- Vários computadores: o índice no canal é mesclado com o local ----------
  _arqBase() { return path.join(this.dataDir, 'indice-base.json'); }
  _lerBase() { try { return JSON.parse(fs.readFileSync(this._arqBase(), 'utf8')); } catch { return null; } }
  _gravarBase(json) { try { fs.writeFileSync(this._arqBase(), JSON.stringify(json)); } catch {} }

  /** Junta o índice que outro computador salvou no canal com o deste computador. */
  _aplicarRemoto(remoto) {
    if (this.config.lastBackupMsgId && remoto.msgId <= this.config.lastBackupMsgId) return;
    // Messages are NOT deleted here. The computer that deleted or replaced a file already deleted its
    // messages; deleting "orphans" after a merge could only add damage if a merge ever went wrong.
    const { json, igualAoRemoto } = mesclarIndices(this._lerBase(), this.index.toJSON(), remoto.data);
    const antes = this.index.stats().files;
    this.index.fromJSON(json);
    this.index.saveNow();
    this._gravarBase(remoto.data);
    this.config.lastBackupMsgId = remoto.msgId;
    this.saveConfig(this.config);
    if (!igualAoRemoto) this.index.changed(); // envia a versão juntada
    this._carregarChave();
    const depois = this.index.stats().files;
    this.log(`Changes from another computer applied (${depois - antes >= 0 ? '+' : ''}${depois - antes} files).`);
    this._emit();
  }

  _serial(fn) {
    const r = (this._fila || Promise.resolve()).then(fn, fn);
    this._fila = r.catch(() => {});
    return r;
  }

  /** Procura no canal um índice mais novo salvo por outro computador. */
  buscarMudancas() {
    return this._serial(async () => {
      if (!this.tg || !this.tg.peer) return false;
      const remoto = this._abrirRemoto(await this.tg.findLatestIndex(this.config.lastBackupMsgId));
      this._ultimaBusca = Date.now();
      if (!remoto || remoto.igual) { this._emit(); return false; }
      this._aplicarRemoto(remoto);
      return true;
    });
  }

  // ---------- Sincronização com as conversas do Telegram ----------
  _syncInfo() {
    const sy = this.index.meta.sync || {};
    const chats = Object.values(sy.chats || {});
    return {
      rodando: !!this._sync, progresso: this._syncProg || null, ultimo: sy.ultimo || null,
      marcadas: chats.filter((c) => c.on).length, auto: this.config.syncAuto !== false, ultimaBusca: this._ultimaBusca || null,
      modo: this.config.syncModo === 'horario' ? 'horario' : 'intervalo', intervaloMin: this._intervaloSync(), horario: this.config.syncHorario || '03:00',
      proxima: this._proximaSync(),
      pastas: this.pastas.lista(),
    };
  }

  async listarConversas() {
    if (!this.tg) throw new Error('Sign in to Telegram first.');
    const pastaIds = new Set(Object.values(this.index.meta.pastas || {}).map((e) => String(e.ref.id)));
    const lista = (await this.tg.listarConversas()).filter((c) => !(c.ref.type === 'channel' && (pastaIds.has(String(c.ref.id)) || (c.kind === 'canal' && c.criador && c.privado))));
    const salvas = this.index.meta.sync?.chats;
    for (const c of lista) {
      const s = salvas?.[c.key];
      c.on = s ? !!s.on : (!salvas && (c.kind === 'salvas' || c.criador)); // 1ª vez: Mensagens Salvas + o que é seu
      c.jaSincronizada = !!(s && s.lastId);
    }
    return lista;
  }

  _intervaloSync() { return Math.max(5, Math.min(24 * 60, Number(this.config.syncIntervaloMin) || 15)); }

  /** Quando será a próxima sincronização automática (ms), ou null se desligada. */
  _proximaSync() {
    if (this.config.syncAuto === false) return null;
    const ultimo = this._ultimaAuto || this.index.meta.sync?.ultimo || 0;
    if (this.config.syncModo === 'horario') {
      const [h, m] = String(this.config.syncHorario || '03:00').split(':').map(Number);
      const hoje = new Date(); hoje.setHours(h || 0, m || 0, 0, 0);
      let alvo = hoje.getTime();
      if (ultimo >= alvo || Date.now() - alvo > 6 * 3600 * 1000) alvo += 24 * 3600 * 1000; // já feita hoje (ou muito atrasada: amanhã)
      return alvo;
    }
    return Math.max(ultimo + this._intervaloSync() * 60 * 1000, this._inicioTimers ? this._inicioTimers + 20 * 1000 : 0);
  }

  salvarSync({ conversas, auto, modo, intervaloMin, horario }) {
    if (modo !== undefined) this.config.syncModo = modo === 'horario' ? 'horario' : 'intervalo';
    if (intervaloMin !== undefined) this.config.syncIntervaloMin = Math.max(5, Math.min(24 * 60, Number(intervaloMin) || 15));
    if (horario !== undefined && /^\d{1,2}:\d{2}$/.test(String(horario))) this.config.syncHorario = String(horario).padStart(5, '0');
    if (modo !== undefined || intervaloMin !== undefined || horario !== undefined) this.saveConfig(this.config);
    const meta = this.index.meta;
    meta.sync = meta.sync || {};
    meta.sync.chats = meta.sync.chats || {};
    for (const c of conversas || []) {
      const old = meta.sync.chats[c.key];
      if (old && !!old.on === !!c.on && old.title === c.title) continue;
      if (!old && !c.on) continue;
      meta.sync.chats[c.key] = { ...(old || {}), key: c.key, title: c.title, kind: c.kind, ref: c.ref, on: !!c.on, at: Date.now() };
    }
    if (auto !== undefined) { this.config.syncAuto = !!auto; this.saveConfig(this.config); }
    this.index.changed();
    return this._syncInfo();
  }

  /** Traz para a unidade os arquivos novos das conversas marcadas. */
  sincronizar() {
    if (this._sync) return this._sync;
    if (this._trancado && this._semLocal) return Promise.reject(new Error('Enter the encryption password first (Options > Encryption).'));
    this._sync = (async () => {
      try {
        await this.buscarMudancas().catch((e) => this.log('Could not check for changes:', e.message));
        await this.cicloPastas(true).catch((e) => this.log('Folders:', e.errorMessage || e.message));
        const chats = Object.values(this.index.meta.sync?.chats || {}).filter((c) => c.on);
        if (!chats.length) { this.index.meta.sync = this.index.meta.sync || {}; this.index.meta.sync.ultimo = Date.now(); this.index.changed(); return 0; }
        this.log(`Sincronizando ${chats.length} conversa(s)...`);
        this._emit();
        const n = await importarConversas(this.tg, this.index, chats, {
          log: this.log,
          progresso: (pr) => { this._syncProg = pr; this._emit(); },
          cancelado: () => this._parando,
        });
        this.index.meta.sync.ultimo = Date.now();
        this.index.changed();
        this.log(`Sync finished: ${n} new file(s) in the drive (Telegram folder).`);
        return n;
      } catch (e) {
        this.log('Sync failed:', e.errorMessage || e.message);
        throw e;
      } finally { this._sync = null; this._syncProg = null; this._emit(); }
    })();
    return this._sync;
  }

  _iniciarTimers() {
    this._pararTimers();
    this._parando = false;
    this._tBusca = setInterval(() => { if (!this._sync) this.buscarMudancas().catch((e) => this.log('Change check failed:', e.message)); }, 60 * 1000);
    // sincronização automática: a cada X minutos ou todo dia num horário (Sincronizar > agenda)
    this._inicioTimers = Date.now();
    const auto = () => {
      const prox = this._proximaSync();
      if (prox === null || Date.now() < prox || this._sync || !this._syncInfo().marcadas) return;
      this._ultimaAuto = Date.now();
      this.sincronizar().catch(() => {});
    };
    this._tSync = setInterval(auto, 30 * 1000);
    this._tSync1 = setTimeout(auto, 21 * 1000);
    const pastas = () => { if (!this._sync) this.cicloPastas(false).catch((e) => this.log('Folders:', e.errorMessage || e.message)); };
    this._tPastas = setInterval(pastas, 2 * 60 * 1000);
    this._tPastas1 = setTimeout(pastas, 10 * 1000);
  }

  /** Pastas = canais: cria canais de pastas novas, detecta canais novos, traz o que chegou nos canais. */
  cicloPastas(completo) {
    return this._serial(async () => {
      if (!this.tg || !this.tg.peer) return;
      if (this._trancado && this._semLocal) return; // nothing loaded yet: wait for the password
      const meta = this.index.meta;
      if (!meta.pastasMigradas) { // versões antigas: as pastas que já existiam também ganham canal
        for (const n of this.index.list('/')) if (n.type === 'dir') { const t = this.pastas.topo(n.path); if (t) this.pastas.pendentes.add(t); }
        meta.pastasMigradas = true;
        this.index.changed();
      }
      await this.pastas.processarPendentes();
      await this.pastas.detectar();
      await this.pastas.importar();
      const deviaReconciliar = completo || !this._ultimaReconciliacao || (Date.now() - this._ultimaReconciliacao >= 5 * 60 * 1000);
      if (deviaReconciliar) {
        this._ultimaReconciliacao = Date.now();
        await this.pastas.verificarApagados();
        await reconciliarMensagensPrincipal(this.tg, this.index, this.log, (p) => this.apagarOrfas(p));
      }
      this._emit();
    });
  }

  esquecerPasta(chave) {
    const r = this.pastas.esquecer(chave);
    this._emit();
    return this._syncInfo();
  }

  reativarPasta(chave) {
    const e = this.pastas.reativar(chave);
    this.log(`Folder ${e.path} back in the drive (channel "${e.title}").`);
    this.cicloPastas(false).catch(() => {});
    return this._syncInfo();
  }

  /** Apaga do Telegram as mensagens que nenhum arquivo usa mais (só nos canais do TeleDisco). */
  async apagarOrfas(partes) { if (this.server && partes && partes.length) await this.server._deleteOrphans(partes); }

  _pararTimers() {
    this._parando = true;
    clearInterval(this._tBusca); clearInterval(this._tSync); clearTimeout(this._tSync1); clearInterval(this._tPastas); clearTimeout(this._tPastas1);
  }

  async _startServer() {
    if (this.server) return;
    this.token = crypto.randomBytes(24).toString('hex');
    const pa = this.pastas;
    this.server = new DriveServer({
      index: this.index, storage: this.tg, token: this.token, log: this.log, onActivity: () => this._emit(),
      ganchos: { chaveCifra: () => (this.config.cifrar && this.tg && this.tg.chave) || null, podeAbrirCifrado: () => !!(this.tg && this.tg.chave), canalPara: (p) => pa.canalPara(p), aoCriarPasta: (p) => pa.aoCriarPasta(p), aoMover: (a, b, c) => pa.aoMover(a, b, c), antesDeApagar: (p) => pa.antesDeApagar(p), aoListar: (arqs) => { if (this.tg) this.tg.preaquecer(arqs); this.miniaturas.priorizar(arqs); } },
    });
    await this.server.listen(0);
    this.log('Local server ready on port', this.server.port);
  }

  async mount(letter) {
    if (!this.server) throw new Error('Sign in to Telegram first.');
    if (this.mounter.letter) return this.state();
    if (this._trancado && this._semLocal) throw new Error('This drive is encrypted: enter the encryption password in Options > Encryption first.');
    if (letter) { this.config.letter = letter; this.saveConfig(this.config); }
    else {
      // automático: usa a letra salva (padrão T) ou a primeira livre a partir do fim
      const livres = await freeLetters();
      const pref = this.config.letter || 'T';
      if (!livres.includes(pref) && livres.length) { this.config.letter = livres.includes('T') ? 'T' : livres[livres.length - 1]; this.saveConfig(this.config); }
    }
    const r = await this.mounter.mount({ letter: this.config.letter || 'T', port: this.server.port, token: this.token, label: this.config.driveName || 'Storage', cacheSizeGB: this.config.cacheSizeGB, comCache: this.config.modoEnvio === 'cache' });
    this.status = 'montado';
    if (r.mode === 'rclone' && this.config.miniaturas !== false) this.miniaturas.iniciar();
    this._limparDisco(r.mode === 'rclone' && this.config.modoEnvio === 'cache');
    this.log(`Drive ${r.letter}: mounted (${r.mode === 'rclone' ? 'full mode' : 'native mode'}).`);
    this._emit();
    return this.state();
  }

  /** Libera espaço: caches antigos do rclone e arquivos temporários de versões anteriores. */
  async _limparDisco(emUso) {
    try {
      // no modo com cache, a pasta da montagem atual é a mais nova: mantém só ela
      let manter = null;
      if (emUso) {
        const d = path.join(this.mounter.cacheDir, 'vfs');
        const ps = await fs.promises.readdir(d).catch(() => []);
        let maior = 0;
        for (const p of ps) { const st = await fs.promises.stat(path.join(d, p)).catch(() => null); if (st && st.mtimeMs > maior) { maior = st.mtimeMs; manter = p; } }
      }
      const dirs = new Set([path.join(this.mounter.cacheDir), path.join(this.dataDir, 'cache')]);
      let total = { apagados: 0, bytes: 0, mantidas: 0 };
      for (const d of dirs) { const r = await limparCacheAntigo(d, manter); total.apagados += r.apagados; total.bytes += r.bytes; total.mantidas += r.mantidas; }
      if (total.apagados) this.log(`Disk space freed: ${(total.bytes / 1073741824).toFixed(1)} GB of old cache deleted.`);
      if (total.mantidas) this.log(`${total.mantidas} old cache folder(s) have unfinished uploads; kept on disk.`);
      await fs.promises.rm(path.join(this.dataDir, 'temp'), { recursive: true, force: true }).catch(() => {});
    } catch (e) { this.log('Could not clean the old cache:', e.message); }
  }

  async unmount() {
    this.miniaturas.parar();
    await this.mounter.unmount();
    if (this.status === 'montado') this.status = 'conectado';
    this.log('Drive unmounted.');
    this._emit();
  }

  async limparPrevias() {
    if (this.tg && this.tg.previas) await this.tg.previas.limpar();
    this.log('Read cache cleared.');
    this._emit();
  }

  /** Liga/desliga o pré-carregamento de ícones e miniaturas. */
  setMiniaturas(ligado) {
    this.config.miniaturas = !!ligado;
    this.saveConfig(this.config);
    if (!ligado) this.miniaturas.parar();
    else if (this.mounter.mode === 'rclone') this.miniaturas.iniciar(2000);
    this._emit();
  }

  setCacheSize(gb) {
    this.config.cacheSizeGB = Math.max(1, Math.min(500, Number(gb) || 10));
    this.saveConfig(this.config);
    this._emit();
  }

  /**
   * Opções de cache/envio. Devolve true se a unidade precisa ser remontada para valer.
   * modoEnvio: 'direto' (padrão, nada no disco) | 'cache' (cópia rápida, guarda no disco).
   */
  setOpcoesCache({ modoEnvio, cachePreviasMB, pastaCache }) {
    let remontar = false;
    if (modoEnvio !== undefined) {
      const m = modoEnvio === 'cache' ? 'cache' : 'direto';
      if ((this.config.modoEnvio === 'cache' ? 'cache' : 'direto') !== m) remontar = true;
      this.config.modoEnvio = m;
    }
    if (pastaCache !== undefined) {
      const nova = pastaCache ? String(pastaCache) : '';
      if ((this.config.pastaCache || '') !== nova) {
        if (nova) fs.mkdirSync(nova, { recursive: true });
        this.config.pastaCache = nova || undefined;
        this.mounter.cacheDir = path.join(this._pastaCache(), 'cache');
        if (this.tg && this.tg.previas) { this.tg.previas.limpar().catch(() => {}); }
        remontar = remontar || this.config.modoEnvio === 'cache';
        this._trocarPrevias = true;
      }
    }
    if (cachePreviasMB !== undefined) {
      this.config.cachePreviasMB = Math.max(0, Math.min(100 * 1024, Math.round(Number(cachePreviasMB) || 0)));
      this._trocarPrevias = true;
    }
    this.saveConfig(this.config);
    if (this._trocarPrevias && this.tg) {
      this._trocarPrevias = false;
      const { Previas } = require('./previas');
      const lim = this._limitePrevias();
      if (lim <= 0) { if (this.tg.previas) this.tg.previas.limpar().catch(() => {}); this.tg.previas = null; }
      else {
        const dir = path.join(this._pastaCache(), 'previas');
        if (!this.tg.previas || this.tg.previas.dir !== dir) this.tg.previas = new Previas(dir, lim * 1024 * 1024);
        else { this.tg.previas.limite = lim * 1024 * 1024; this.tg.previas.pronto.then(() => this.tg.previas.total > this.tg.previas.limite && this.tg.previas._enxugar()).catch(() => {}); }
      }
    }
    this._emit();
    return remontar && !!this.mounter.letter;
  }

  _scheduleBackup() {
    clearTimeout(this._backupTimer);
    this._backupTimer = setTimeout(() => this.backupNow().catch((e) => this.log('Index backup failed:', e.message)), 30000);
  }

  backupNow() {
    if (!this.tg || !this.tg.peer || this._backingUp) return Promise.resolve();
    this._backingUp = true;
    return this._serial(async () => {
      // antes de salvar, junta o que outro computador tenha mudado (para não apagar o trabalho dele)
      try {
        const remoto = this._abrirRemoto(await this.tg.findLatestIndex(this.config.lastBackupMsgId));
        if (remoto && !remoto.igual) this._aplicarRemoto(remoto);
      } catch (e) { this.log('Could not check the channel index:', e.message); }
      if (this._trancado) { this.log('Index backup paused: enter the encryption password to merge with the encrypted index on Telegram first.'); return; }
      const old = this.config.lastBackupMsgId;
      const json = this.index.toJSON();
      const chave = this._chaveIndice();
      const id = await this.tg.backupIndex(json, chave);
      clearTimeout(this._backupTimer); this._backupTimer = null;
      this.config.lastBackupMsgId = id;
      // Keep the last few index backups on Telegram instead of only one: if a bad index is ever
      // saved, an older good one is still in the channel to recover from.
      const hist = (Array.isArray(this.config.backupsIndice) ? this.config.backupsIndice : []).filter((x) => Number.isInteger(x) && x !== id);
      if (old && old !== id && !hist.includes(old)) hist.push(old);
      hist.push(id);
      let apagar = hist.length > BACKUPS_MANTIDOS ? hist.splice(0, hist.length - BACKUPS_MANTIDOS) : [];
      // First sealed backup: the older plain copies still show file names, so they go now.
      if (chave && !this.config.indiceSelado) { apagar = apagar.concat(hist.filter((x) => x !== id)); hist.splice(0, hist.length, id); }
      this.config.indiceSelado = !!chave;
      this.config.backupsIndice = hist;
      this.saveConfig(this.config);
      this._gravarBase(json);
      if (apagar.length) await this.tg.deleteMessages(apagar).catch(() => {});
      this.log('Index saved to Telegram (rev', this.index.rev + ').');
    }).finally(() => { this._backingUp = false; });
  }

  async logout() {
    await this.shutdown();
    if (this.tg) { await this.tg.connect().catch(() => {}); await this.tg.logout(); await this.tg.disconnect(); }
    this._trancado = null; this._semLocal = false;
    this.config.session = ''; this.config.channel = null; this.config.lastBackupMsgId = null; this.config.backupsIndice = []; this.config.indiceSelado = false; this.config.chaveCifra = ''; this.config.cifrar = false;
    if (this.tg) this.tg.chave = null;
    this.saveConfig(this.config);
    // the index (and its .bak) belongs to this account: the next login may be another one
    for (const f of [this._arqIndice(), this._arqIndice() + '.bak', this._arqIndice() + '.tmp', this._arqBase()]) { try { fs.rmSync(f, { force: true }); } catch {} }
    if (this.tg && this.tg.previas) await this.tg.previas.limpar().catch(() => {});
    this.index._reset();
    this.user = null; this.status = 'desconectado';
    this._emit();
  }

  async shutdown() {
    this._pararTimers();
    this.miniaturas.parar();
    await this.mounter.unmount().catch(() => {});
    if (this.index.rev && this._backupTimer) { clearTimeout(this._backupTimer); this._backupTimer = null; await this.backupNow().catch(() => {}); }
    try { this.index.saveNow(); } catch {}
    if (this.server) { await this.server.close(); this.server = null; }
    if (this.status === 'montado') this.status = 'conectado';
  }
}

module.exports = { Engine, normalizaTelefone };
