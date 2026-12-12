'use strict';
// Criptografia opcional dos arquivos (Opções > Criptografia).
// - Cada arquivo é cifrado com AES-256-CTR antes de sair do PC (o Telegram só recebe bytes embaralhados).
//   CTR permite ler qualquer trecho do arquivo (vídeo pulando, miniaturas) sem baixar tudo.
// - A chave-mestra é aleatória. No índice (salvo no canal) vai só ela "embrulhada" com a senha da pessoa
//   (scrypt + AES-256-GCM): sem a senha ninguém abre. Trocar a senha só reembrulha a chave.
// - Neste PC a chave-mestra fica guardada cifrada pelo Windows (DPAPI), para não pedir a senha toda vez.
const crypto = require('crypto');

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function derivar(senha, sal) {
  return crypto.scryptSync(String(senha).normalize('NFC'), sal, 32, SCRYPT);
}

/** Impressão digital curta da chave (não revela a chave): saber se a chave guardada é a da conta. */
const idChave = (k) => crypto.createHash('sha256').update(Buffer.concat([Buffer.from('teledisco-id'), k])).digest('hex').slice(0, 16);

/** Cria a chave-mestra e o pacote que vai no índice. */
function criarCofre(senha) {
  const chave = crypto.randomBytes(32);
  return { chave, cofre: embrulhar(chave, senha) };
}

function embrulhar(chave, senha) {
  if (!senha || String(senha).length < 6) throw new Error('The password must be at least 6 characters.');
  const sal = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', derivar(senha, sal), iv);
  const emb = Buffer.concat([c.update(chave), c.final()]);
  return { v: 1, id: idChave(chave), sal: sal.toString('base64'), iv: iv.toString('base64'), chave: emb.toString('base64'), tag: c.getAuthTag().toString('base64'), at: Date.now() };
}

/** Abre o cofre com a senha. Senha errada = erro. */
function abrirCofre(cofre, senha) {
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', derivar(senha, Buffer.from(cofre.sal, 'base64')), Buffer.from(cofre.iv, 'base64'));
    d.setAuthTag(Buffer.from(cofre.tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(cofre.chave, 'base64')), d.final()]);
  } catch { throw Object.assign(new Error('Wrong encryption password.'), { code: 'SENHA' }); }
}

/** Contador do CTR no byte 'offset' (múltiplo de 16 ou não). */
function contador(iv, offset) {
  const n = (BigInt('0x' + iv.toString('hex')) + BigInt(Math.floor(offset / 16))) % (1n << 128n);
  return Buffer.from(n.toString(16).padStart(32, '0'), 'hex');
}

/** Cifra/decifra (é a mesma operação no CTR) um trecho que começa no byte 'offset' do arquivo. */
function aplicarCTR(chave, ivB64, offset, buf) {
  const iv = Buffer.from(ivB64, 'base64');
  const d = crypto.createDecipheriv('aes-256-ctr', chave, contador(iv, offset));
  const pular = offset % 16;
  if (pular) d.update(Buffer.alloc(pular));
  return d.update(buf);
}

/** Cifrador em fluxo para um envio novo. */
function novoCifrador(chave) {
  const iv = crypto.randomBytes(16);
  const c = crypto.createCipheriv('aes-256-ctr', chave, iv);
  return { iv: iv.toString('base64'), cifrar: (b) => c.update(b) };
}

// ---------- Índice selado ----------
// Com a criptografia ligada, o índice salvo no canal também vai cifrado (AES-256-GCM com a
// chave-mestra): sem a senha, ninguém vê nomes, pastas nem tamanhos dos arquivos. Do lado de fora
// ficam só o cofre (a chave embrulhada pela senha, para outro PC conseguir abrir) e o número da revisão.
const zlib = require('zlib');

const estaSelado = (d) => !!(d && d.selado === 1 && d.cifra && d.dados);

function selarIndice(chave, json) {
  const cofre = json && json.meta && json.meta.cifra;
  if (!cofre || cofre.id !== idChave(chave)) throw new Error('The encryption key does not belong to this index.');
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', chave, iv);
  c.setAAD(Buffer.from('tele2drive-indice:' + cofre.id));
  const dados = Buffer.concat([c.update(zlib.gzipSync(Buffer.from(JSON.stringify(json)))), c.final()]);
  return { app: 'tele2drive', selado: 1, rev: json.rev || 0, cifra: cofre, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), dados: dados.toString('base64') };
}

/** Abre um índice selado. Chave errada ou índice adulterado = erro (o GCM confere). */
function abrirIndice(chave, env) {
  if (!estaSelado(env)) throw new Error('Not a sealed index.');
  if (env.cifra.id !== idChave(chave)) throw Object.assign(new Error('This index was sealed with another encryption key.'), { code: 'SENHA' });
  const d = crypto.createDecipheriv('aes-256-gcm', chave, Buffer.from(env.iv, 'base64'));
  d.setAAD(Buffer.from('tele2drive-indice:' + env.cifra.id));
  d.setAuthTag(Buffer.from(env.tag, 'base64'));
  const json = JSON.parse(zlib.gunzipSync(Buffer.concat([d.update(Buffer.from(env.dados, 'base64')), d.final()])).toString('utf8'));
  if (!json || !Array.isArray(json.nodes)) throw new Error('The sealed index is not valid.');
  json.meta = json.meta && typeof json.meta === 'object' ? json.meta : {};
  // a troca de senha feita em outro PC vem no envelope: vale o cofre mais novo
  if (!json.meta.cifra || (env.cifra.at || 0) > (json.meta.cifra.at || 0)) json.meta.cifra = env.cifra;
  return json;
}

module.exports = { idChave, criarCofre, embrulhar, abrirCofre, aplicarCTR, novoCifrador, estaSelado, selarIndice, abrirIndice };
