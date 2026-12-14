'use strict';
// ============================================================
// ColisSûr — Serveur (back-end)
// ------------------------------------------------------------
// Ce qu'il fait :
//  1. Garde les commandes, boutiques et photos (base de données)
//     -> les liens WhatsApp deviennent courts : ?o=CS-7KQ4MZ.AB12CD34EF56
//  2. Applique les règles : prix et commissions calculés ICI (pas sur
//     le téléphone), l'argent n'est libéré que par la cliente.
//  3. Parle à l'agrégateur de paiement (clé API uniquement ICI).
//  4. Sert aussi l'appli (dossier ./public) : un seul endroit à déployer.
// Sans dépendance, sauf "pg" (PostgreSQL) quand DATABASE_URL est défini.
// ============================================================

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = Number(process.env.PORT || 3000);
const DATABASE_URL = process.env.DATABASE_URL || '';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '*').split(',').map(s => s.trim()).filter(Boolean);

const PAYMENT_MODE = (process.env.PAYMENT_MODE || 'simulation').toLowerCase(); // simulation | live
const PAYMENT_PROVIDER = (process.env.PAYMENT_PROVIDER || 'campay').toLowerCase();
const PAYMENT_API_KEY = process.env.PAYMENT_API_KEY || '';
const PAYMENT_BASE_URL = (process.env.PAYMENT_BASE_URL || '').replace(/\/+$/, '');

const DAY = 24 * 3600 * 1000;
const DEPOT_DELAY = 1 * DAY;     // la vendeuse a 24h pour déposer le colis
const RETRAIT_DELAY = 3 * DAY;   // la cliente a 3 jours pour récupérer
const ICONES = ['sac', 'chaussures', 'vetement', 'telephone', 'nourriture', 'bijou'];
const BADGE_SEUIL = 3;

// ---------------------------------------------------------------
// Outils
// ---------------------------------------------------------------
const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function rid(n) {
  const b = crypto.randomBytes(n);
  let s = '';
  for (let i = 0; i < n; i++) s += ALPHA[b[i] % ALPHA.length];
  return s;
}
function digits(n) {
  let s = '';
  const b = crypto.randomBytes(n);
  for (let i = 0; i < n; i++) s += String(b[i] % 10);
  return s;
}
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function normPhone(s) {
  let d = String(s || '').replace(/[^0-9]/g, '');
  if (d.length === 9) d = '237' + d;
  return d.length >= 8 && d.length <= 15 ? d : '';
}
const intIn = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const str = (v, max) => (typeof v === 'string' ? v.replace(/[<>"\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');
const now = () => Date.now();

class HttpError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code || 'error'; }
}
const bad = (m) => new HttpError(400, m, 'invalid');
const forbidden = (m) => new HttpError(403, m || 'Accès refusé.', 'forbidden');
const notFound = (m) => new HttpError(404, m || 'Introuvable.', 'not_found');

// Verrou simple par clé (un seul processus : suffit pour ce serveur)
const locks = new Map();
function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  locks.set(key, tail);
  tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return run;
}

// ---------------------------------------------------------------
// Stockage : PostgreSQL (production) ou fichier (essais locaux)
// ---------------------------------------------------------------
function fileStore() {
  let db = { docs: {} };
  let writing = Promise.resolve();
  const persist = () => {
    writing = writing.then(() => new Promise((resolve) => {
      const tmp = DATA_FILE + '.tmp';
      fs.writeFile(tmp, JSON.stringify(db), (e1) => {
        if (e1) return resolve();
        fs.rename(tmp, DATA_FILE, () => resolve());
      });
    }));
    return writing;
  };
  return {
    kind: 'fichier (non permanent sur Render)',
    async init() {
      try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (e) { db = { docs: {} }; }
      if (!db.docs) db.docs = {};
    },
    async get(kind, id) { return (db.docs[kind] && db.docs[kind][id]) || null; },
    async put(kind, id, obj) {
      if (!db.docs[kind]) db.docs[kind] = {};
      obj._updatedAt = now();
      db.docs[kind][id] = JSON.parse(JSON.stringify(obj));
      await persist();
    },
    async findBy(kind, field, value, limit) {
      const all = Object.values(db.docs[kind] || {}).filter(o => o[field] === value);
      all.sort((a, b) => (b._updatedAt || 0) - (a._updatedAt || 0));
      return all.slice(0, limit || 200).map(o => JSON.parse(JSON.stringify(o)));
    },
  };
}

function pgStore() {
  const { Pool } = require('pg');
  const u = new URL(DATABASE_URL);
  u.searchParams.delete('sslmode');
  u.searchParams.delete('channel_binding');
  const local = /^(localhost|127\.0\.0\.1)$/.test(u.hostname);
  const pool = new Pool({
    connectionString: u.toString(),
    ssl: local ? false : { rejectUnauthorized: false },
    max: 5,
  });
  return {
    kind: 'postgres',
    async init() {
      await pool.query(`CREATE TABLE IF NOT EXISTS docs (
        kind text NOT NULL, id text NOT NULL, data jsonb NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (kind, id))`);
      await pool.query(`CREATE INDEX IF NOT EXISTS docs_order_vendor ON docs ((data->>'vendorId')) WHERE kind = 'order'`);
    },
    async get(kind, id) {
      const r = await pool.query('SELECT data FROM docs WHERE kind = $1 AND id = $2', [kind, id]);
      return r.rows[0] ? r.rows[0].data : null;
    },
    async put(kind, id, obj) {
      await pool.query(
        `INSERT INTO docs (kind, id, data, updated_at) VALUES ($1, $2, $3, now())
         ON CONFLICT (kind, id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
        [kind, id, JSON.stringify(obj)]);
    },
    async findBy(kind, field, value, limit) {
      const r = await pool.query(
        'SELECT data FROM docs WHERE kind = $1 AND data->>$2 = $3 ORDER BY updated_at DESC LIMIT $4',
        [kind, field, String(value), limit || 200]);
      return r.rows.map(x => x.data);
    },
  };
}
const store = DATABASE_URL ? pgStore() : fileStore();

// ---------------------------------------------------------------
// Commissions (partagées : une part vendeuse, une part cliente)
// ---------------------------------------------------------------
function rates(type) {
  if (type === 'meme_ville') return { vendeur: 0.01, client: 0.01 };
  if (type === 'international') return { vendeur: 0.04, client: 0.04 };
  return { vendeur: 0.02, client: 0.01 };
}

// ---------------------------------------------------------------
// ADAPTATEURS DE PAIEMENT — un bloc par agrégateur
// ---------------------------------------------------------------
// Chaque adaptateur : collect(), release(), checkStatus()
// checkStatus doit renvoyer { state: 'SUCCESS' | 'FAILED' | 'PENDING' }.
// Pour un nouvel agrégateur : copie un bloc, ajuste les noms de champs
// d'après sa documentation, puis mets PAYMENT_PROVIDER=ton-nom.
async function httpJson(url, opts) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 15000);
  try {
    const res = await fetch(url, Object.assign({ signal: ctl.signal }, opts));
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok) { const err = new Error('Agrégateur : erreur ' + res.status); err.data = data; throw err; }
    return data;
  } finally { clearTimeout(t); }
}
const adapters = {
  // CamPay (campay.net)
  campay: {
    async collect(amount, phone, description, reference) {
      const d = await httpJson(`${PAYMENT_BASE_URL}/collect/`, {
        method: 'POST',
        headers: { Authorization: `Token ${PAYMENT_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount: String(amount), currency: 'XAF', from: phone, description, external_reference: reference }),
      });
      return { ref: d && d.reference };
    },
    async release(amount, phone, description, reference) {
      const d = await httpJson(`${PAYMENT_BASE_URL}/withdraw/`, {
        method: 'POST',
        headers: { Authorization: `Token ${PAYMENT_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount: String(amount), currency: 'XAF', to: phone, description, external_reference: reference }),
      });
      return { ref: d && d.reference };
    },
    async checkStatus(ref) {
      const d = await httpJson(`${PAYMENT_BASE_URL}/transaction/${encodeURIComponent(ref)}/`, {
        headers: { Authorization: `Token ${PAYMENT_API_KEY}` },
      });
      const s = String((d && d.status) || '').toUpperCase();
      return { state: s === 'SUCCESSFUL' ? 'SUCCESS' : s === 'FAILED' ? 'FAILED' : 'PENDING' };
    },
  },
  // CamerPay (camerpay.biz) — à vérifier avec leur documentation avant usage réel
  camerpay: {
    async collect(amount, phone, description, reference) {
      const d = await httpJson(`${PAYMENT_BASE_URL}/payments/initiate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${PAYMENT_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount, currency: 'XAF', customer_phone: phone, merchant_invoice_id: reference }),
      });
      return { ref: d && d.transaction ? d.transaction.uuid : reference };
    },
    async release() { throw new Error('Reversement CamerPay : non configuré (voir leur documentation).'); },
    async checkStatus(ref) {
      const d = await httpJson(`${PAYMENT_BASE_URL}/payments/status/${encodeURIComponent(ref)}`, {
        headers: { Authorization: `Bearer ${PAYMENT_API_KEY}` },
      });
      const s = String((d && (d.status || (d.transaction && d.transaction.status))) || '').toLowerCase();
      return { state: ['success', 'successful', 'completed', 'paid'].includes(s) ? 'SUCCESS' : ['failed', 'cancelled', 'canceled'].includes(s) ? 'FAILED' : 'PENDING' };
    },
  },
};
function adapter() {
  const a = adapters[PAYMENT_PROVIDER];
  if (!a) throw new HttpError(500, 'Agrégateur inconnu : ' + PAYMENT_PROVIDER, 'config');
  if (!PAYMENT_API_KEY || !PAYMENT_BASE_URL) throw new HttpError(500, 'Paiement réel non configuré sur le serveur.', 'config');
  return a;
}
const LIVE = PAYMENT_MODE === 'live';

// ---------------------------------------------------------------
// Authentification (sans mot de passe : secrets aléatoires)
// ---------------------------------------------------------------
async function vendorFromReq(req, required) {
  const id = req.headers['x-vendor-id'];
  const secret = req.headers['x-vendor-secret'];
  if (!id || !secret) { if (required) throw forbidden('Compte vendeur requis.'); return null; }
  const v = await store.get('vendor', String(id));
  if (!v || !safeEq(v.secretHash, sha(secret))) { if (required) throw forbidden('Compte vendeur invalide.'); return null; }
  return v;
}
async function roleOnOrder(req, url, order) {
  const key = url.searchParams.get('key') || req.headers['x-order-key'];
  if (key && order.clientKey && safeEq(order.clientKey, key)) return 'client';
  const v = await vendorFromReq(req, false);
  if (v && order.vendorId === v.id) return 'vendeur';
  throw forbidden('Lien ou compte non autorisé pour cette commande.');
}

// ---------------------------------------------------------------
// Vues publiques
// ---------------------------------------------------------------
function orderView(o, role) {
  const s = o.payment && o.payment.settlement;
  const v = {
    id: o.id, version: o.version, vendorId: o.vendorId, createdAt: o.createdAt,
    typeTransaction: o.typeTransaction, produit: o.produit,
    vendeurTel: o.vendeurTel, clientTel: o.clientTel || '',
    prix: o.prix, frais: o.frais, commission: o.commission, commissionClient: o.commissionClient, total: o.total,
    depart: o.depart, arrivee: o.arrivee, statut: o.statut,
    pointRelais: o.pointRelais || null, qr: o.qr || null,
    agentCode: o.agentCode || null, clientCode: o.clientCode || null,
    agentConfirmed: !!o.agentConfirmed, clientConfirmed: !!o.clientConfirmed,
    operateur: o.operateur || null, deadline: o.deadline || null, deadlineDepot: o.deadlineDepot || null,
    avisNote: o.avisNote || 0, avisCommentaire: o.avisCommentaire || '',
    photoProduit: o.photoProduitId ? '/api/photos/' + o.photoProduitId : null,
    photoColis: o.photoColisId ? '/api/photos/' + o.photoColisId : null,
    reglement: s ? { type: s.kind, statut: s.status } : null,
  };
  if (role === 'vendeur') v.clientKey = o.clientKey;
  return v;
}

const statsCache = new Map();
async function vendorStats(vendorId) {
  const c = statsCache.get(vendorId);
  if (c && now() - c.at < 20000) return c.v;
  const orders = await store.findBy('order', 'vendorId', vendorId, 1000);
  const done = orders.filter(o => o.statut === 'libere');
  const notes = orders.filter(o => o.avisNote > 0).map(o => o.avisNote);
  const v = {
    ventesReussies: done.length,
    nbAvis: notes.length,
    avgNote: notes.length ? Math.round(notes.reduce((a, b) => a + b, 0) / notes.length * 10) / 10 : 0,
  };
  v.verifiee = v.ventesReussies >= BADGE_SEUIL;
  statsCache.set(vendorId, { at: now(), v });
  return v;
}

// ---------------------------------------------------------------
// Règles des commandes
// ---------------------------------------------------------------
const TRANSITIONS = {
  'attente_paiement>confirmation_paiement': ['client'],
  'attente_paiement>gele': ['vendeur'],
  'attente_paiement>annule': ['vendeur'],
  'confirmation_paiement>annule': ['vendeur'],
  'gele>annule': ['vendeur'],
  'gele>remise_directe': ['vendeur'],
  'gele>en_route': ['vendeur'],
  'en_route>arrive': ['client'],
  'arrive>libere': ['client'],
  'arrive>rembourse': ['client'],
  'remise_directe>libere': ['client'],
  'remise_directe>rembourse': ['client'],
};

function net(o) { return o.prix - o.commission; }

function enter(o, statut, role) {
  const t = now();
  o.statut = statut;
  o.payment = o.payment || {};
  switch (statut) {
    case 'gele':
      o.deadlineDepot = t + DEPOT_DELAY; o.payment.paidAt = t; break;
    case 'remise_directe':
      o.clientCode = digits(4); o.agentConfirmed = true; break;
    case 'arrive':
      o.qr = 'QR-' + digits(6); o.agentCode = digits(4); o.clientCode = digits(4);
      o.agentConfirmed = false; o.deadline = t + RETRAIT_DELAY; break;
    case 'libere':
      o.clientConfirmed = true;
      o.payment.settlement = { kind: 'release', amount: net(o), status: 'pending', tries: 0 }; break;
    case 'rembourse':
      o.clientConfirmed = true;
      o.payment.settlement = { kind: 'refund', amount: Math.max(0, o.total - o.frais), status: 'pending', tries: 0 }; break;
    case 'expire_vendeur':
      o.payment.settlement = { kind: 'release', amount: net(o), status: 'pending', tries: 0 }; break;
    case 'expire_client':
      o.payment.settlement = { kind: 'refund', amount: o.total, status: 'pending', tries: 0 }; break;
    case 'annule':
      if (o.payment.paidAt) o.payment.settlement = { kind: 'refund', amount: o.total, status: 'pending', tries: 0 };
      break;
    default: break;
  }
  o.history = (o.history || []).concat([{ at: t, statut, role: role || 'serveur' }]).slice(-40);
}

async function settle(o) {
  const s = o.payment && o.payment.settlement;
  if (!s || s.status === 'done') return false;
  if (s.status === 'failed' && (s.tries >= 5 || now() - (s.lastTry || 0) < 60000)) return false;
  const phone = s.kind === 'release' ? o.vendeurTel : (o.payment.payerPhone || '');
  s.lastTry = now(); s.tries = (s.tries || 0) + 1;
  if (!LIVE) { s.status = 'done'; s.ref = 'SIM-' + o.id; return true; }
  if (!phone) { s.status = 'failed'; s.error = 'numéro manquant'; return true; }
  try {
    const r = await adapter().release(s.amount, phone, (s.kind === 'release' ? 'Paiement colis ' : 'Remboursement colis ') + o.id, o.id + '-' + s.kind);
    s.status = 'done'; s.ref = r && r.ref;
  } catch (e) {
    s.status = 'failed'; s.error = String(e.message || e).slice(0, 200);
  }
  return true;
}

// Travail "paresseux" à chaque lecture : délais dépassés, paiement en attente, règlements
async function tick(o) {
  let changed = false;
  const t = now();
  if (o.statut === 'arrive' && o.deadline && t > o.deadline && !o.clientConfirmed) { enter(o, 'expire_vendeur'); changed = true; }
  if (o.statut === 'gele' && o.deadlineDepot && t > o.deadlineDepot) { enter(o, 'expire_client'); changed = true; }
  if (LIVE && o.statut === 'confirmation_paiement' && o.payment && o.payment.providerRef && t - (o.payment.lastCheck || 0) > 4000) {
    o.payment.lastCheck = t; changed = true;
    try {
      const r = await adapter().checkStatus(o.payment.providerRef);
      if (r.state === 'SUCCESS') enter(o, 'gele');
      else if (r.state === 'FAILED') { o.statut = 'attente_paiement'; o.payment.providerRef = null; }
    } catch (e) { /* on réessaiera */ }
  }
  if (await settle(o)) changed = true;
  if (changed) o.version = (o.version || 1) + 1;
  return changed;
}

async function loadOrder(id) {
  const o = await store.get('order', id);
  if (!o) throw notFound('Commande introuvable.');
  return o;
}

// ---------------------------------------------------------------
// Routes
// ---------------------------------------------------------------
const routes = [];
function route(method, pattern, handler) {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:([a-zA-Z]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '/?$');
  routes.push({ method, re, keys, handler });
}

// -- Santé
route('GET', '/api/health', async () => ({
  status: 'ColisSûr en ligne', paymentMode: PAYMENT_MODE, provider: PAYMENT_PROVIDER,
  paymentConfigured: !!(PAYMENT_API_KEY && PAYMENT_BASE_URL), stockage: store.kind, permanent: store.kind === 'postgres', heure: new Date().toISOString(),
}));

// -- Compte vendeur
route('POST', '/api/vendors', async ({ body }) => {
  const boutique = str(body.boutique, 60), tel = normPhone(body.tel);
  if (boutique.length < 2) throw bad('Nom de boutique trop court.');
  if (!tel) throw bad('Numéro WhatsApp invalide.');
  const id = rid(8), secret = rid(28);
  await store.put('vendor', id, { id, boutique, tel, secretHash: sha(secret), createdAt: now() });
  return { status: 201, data: { vendorId: id, vendorSecret: secret, boutique, tel } };
});
route('GET', '/api/vendors/:id/stats', async ({ params }) => {
  const v = await store.get('vendor', params.id);
  if (!v) throw notFound('Vendeur introuvable.');
  return await vendorStats(v.id);
});
route('GET', '/api/vendors/:id/orders', async ({ req, params }) => {
  const v = await vendorFromReq(req, true);
  if (v.id !== params.id) throw forbidden();
  const list = await store.findBy('order', 'vendorId', v.id, 100);
  const out = [];
  for (const o of list) { await withLock(o.id, async () => { const f = await loadOrder(o.id); if (await tick(f)) await store.put('order', f.id, f); out.push(orderView(f, 'vendeur')); }); }
  return { orders: out };
});

// -- Boutique / catalogue
route('PUT', '/api/catalogs/:vendorId', async ({ req, params, body }) => {
  const v = await vendorFromReq(req, true);
  if (v.id !== params.vendorId) throw forbidden();
  const type = ['meme_ville', 'inter_ville'].includes(body.typeTransaction) ? body.typeTransaction : 'inter_ville';
  const depart = str(body.depart, 60);
  if (!depart) throw bad('Ville de départ manquante.');
  const raw = Array.isArray(body.items) ? body.items : [];
  if (raw.length > 100) throw bad('Maximum 100 produits.');
  const items = [];
  for (const it of raw) {
    const id = str(it.id, 24).replace(/[^A-Za-z0-9-]/g, '');
    const nom = str(it.nom, 80);
    if (!id || !nom || !intIn(it.prix, 1, 10000000) || !intIn(it.frais, 0, 1000000)) throw bad('Produit invalide : ' + (nom || id));
    let photoId = null;
    if (it.photoId) {
      const p = await store.get('photo', String(it.photoId));
      if (!p || p.vendorId !== v.id) throw bad('Photo inconnue pour : ' + nom);
      photoId = p.id;
    }
    items.push({ id, nom, prix: it.prix, frais: it.frais, icone: ICONES.includes(it.icone) ? it.icone : null, photoId });
  }
  const boutique = str(body.boutique, 60) || v.boutique;
  const cat = { vendorId: v.id, boutique, tel: v.tel, depart, typeTransaction: type, items, updatedAt: now() };
  await store.put('catalog', v.id, cat);
  return { ok: true, items: items.length };
});
route('GET', '/api/catalogs/:vendorId', async ({ params }) => {
  const cat = await store.get('catalog', params.vendorId);
  if (!cat) throw notFound('Boutique introuvable.');
  const stats = await vendorStats(cat.vendorId);
  return {
    vendorId: cat.vendorId, boutique: cat.boutique, vendeurTel: cat.tel, depart: cat.depart, typeTransaction: cat.typeTransaction,
    items: cat.items.map(i => ({ id: i.id, nom: i.nom, prix: i.prix, frais: i.frais, icone: i.icone, photo: i.photoId ? '/api/photos/' + i.photoId : null })),
    ventesReussies: stats.ventesReussies, avgNote: stats.avgNote, nbAvis: stats.nbAvis, verifiee: stats.verifiee,
  };
});

// -- Photos
function parseImage(dataUrl) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) throw bad('Photo invalide (JPEG, PNG ou WebP).');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length < 100 || buf.length > 350 * 1024) throw bad('Photo trop lourde (350 Ko maximum).');
  const ok = (m[1] === 'image/jpeg' && buf[0] === 0xFF && buf[1] === 0xD8) ||
    (m[1] === 'image/png' && buf[0] === 0x89 && buf[1] === 0x50) ||
    (m[1] === 'image/webp' && buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP');
  if (!ok) throw bad('Fichier image non reconnu.');
  return { mime: m[1], b64: m[2] };
}
route('POST', '/api/photos', async ({ req, body }) => {
  const v = await vendorFromReq(req, true);
  const img = parseImage(body.dataUrl);
  const count = (await store.findBy('photo', 'vendorId', v.id, 300)).length;
  if (count >= 250) throw bad('Limite de photos atteinte.');
  const id = rid(14);
  await store.put('photo', id, { id, vendorId: v.id, mime: img.mime, b64: img.b64, createdAt: now() });
  return { status: 201, data: { photoId: id, url: '/api/photos/' + id } };
});
route('GET', '/api/photos/:id', async ({ params }) => {
  const p = await store.get('photo', params.id);
  if (!p) throw notFound('Photo introuvable.');
  return { raw: Buffer.from(p.b64, 'base64'), contentType: p.mime, cache: 'public, max-age=31536000, immutable' };
});

// -- Commandes
route('POST', '/api/orders', async ({ req, body }) => {
  const src = body.source;
  let vendor, type, produit, prix, frais, depart, arrivee, photoProduitId = null;
  if (src === 'catalog') {
    const cat = await store.get('catalog', str(body.vendorId, 20));
    if (!cat) throw notFound('Boutique introuvable.');
    const it = cat.items.find(i => i.id === body.itemId);
    if (!it) throw notFound('Produit introuvable.');
    vendor = await store.get('vendor', cat.vendorId);
    type = cat.typeTransaction; produit = it.nom; prix = it.prix; frais = it.frais; depart = cat.depart;
    arrivee = type === 'meme_ville' ? cat.depart : str(body.arrivee, 60);
    if (!arrivee) throw bad('Ville de livraison manquante.');
    photoProduitId = it.photoId || null;
  } else {
    vendor = await vendorFromReq(req, true);
    type = body.typeTransaction;
    if (!['meme_ville', 'inter_ville', 'international'].includes(type)) throw bad('Type de transaction invalide.');
    produit = str(body.produit, 120); prix = body.prix; frais = body.frais;
    depart = str(body.depart, 60); arrivee = str(body.arrivee, 60);
    if (!produit || !intIn(prix, 1, 10000000) || !intIn(frais, 0, 1000000) || !depart || !arrivee) throw bad('Commande incomplète ou invalide.');
    if (body.photoProduitId) {
      const p = await store.get('photo', String(body.photoProduitId));
      if (!p || p.vendorId !== vendor.id) throw bad('Photo inconnue.');
      photoProduitId = p.id;
    }
  }
  if (!vendor) throw notFound('Vendeur introuvable.');
  const r = rates(type);
  const commission = Math.round(prix * r.vendeur), commissionClient = Math.round(prix * r.client);
  const id = 'CS-' + rid(6), clientKey = rid(12);
  const o = {
    id, version: 1, vendorId: vendor.id, clientKey, createdAt: now(), createdBy: src === 'catalog' ? 'client' : 'vendeur',
    typeTransaction: type, produit, vendeurTel: vendor.tel, clientTel: '',
    prix, frais, commission, commissionClient, total: prix + frais + commissionClient,
    depart, arrivee, statut: 'attente_paiement', photoProduitId, payment: {}, history: [{ at: now(), statut: 'attente_paiement', role: src === 'catalog' ? 'client' : 'vendeur' }],
  };
  await store.put('order', id, o);
  statsCache.delete(vendor.id);
  return { status: 201, data: { order: orderView(o, 'vendeur'), clientKey, role: src === 'catalog' ? 'client' : 'vendeur' } };
});

route('GET', '/api/orders/:id', async ({ req, url, params }) => {
  return await withLock(params.id, async () => {
    const o = await loadOrder(params.id);
    const role = await roleOnOrder(req, url, o);
    if (await tick(o)) await store.put('order', o.id, o);
    const since = Number(url.searchParams.get('since'));
    if (since && since === o.version) return { unchanged: true, version: o.version, role };
    return { order: orderView(o, role), role, version: o.version };
  });
});

route('PUT', '/api/orders/:id', async ({ req, url, params, body }) => {
  return await withLock(params.id, async () => {
    const o = await loadOrder(params.id);
    const role = await roleOnOrder(req, url, o);
    await tick(o);
    const p = body.patch && typeof body.patch === 'object' ? body.patch : {};
    let changed = false;
    const refuse = (m) => { throw new HttpError(409, m, 'conflict'); };

    if (role === 'client') {
      if (p.clientTel !== undefined && p.clientTel !== o.clientTel) {
        if (!['attente_paiement', 'confirmation_paiement'].includes(o.statut)) refuse('Numéro déjà enregistré.');
        const tel = normPhone(p.clientTel); if (!tel) throw bad('Numéro WhatsApp invalide.');
        o.clientTel = tel; changed = true;
      }
      if (p.operateur !== undefined && p.operateur !== o.operateur) {
        if (!['orange', 'mtn'].includes(p.operateur)) throw bad('Opérateur invalide.');
        if (!['attente_paiement', 'confirmation_paiement'].includes(o.statut)) refuse('Opérateur déjà enregistré.');
        o.operateur = p.operateur; changed = true;
      }
      if (p.agentConfirmed === true && o.statut === 'arrive' && !o.agentConfirmed) { o.agentConfirmed = true; changed = true; }
      if (p.avisNote !== undefined && p.avisNote !== o.avisNote) {
        if (o.statut !== 'libere' || o.avisNote) refuse('Avis impossible maintenant.');
        if (!intIn(p.avisNote, 1, 5)) throw bad('Note invalide.');
        o.avisNote = p.avisNote; o.avisCommentaire = str(p.avisCommentaire, 300); changed = true;
        statsCache.delete(o.vendorId);
      }
    }
    if (role === 'vendeur') {
      if (p.pointRelais !== undefined && p.pointRelais !== o.pointRelais) {
        if (o.statut !== 'gele') refuse('Point relais déjà enregistré.');
        const pr = str(p.pointRelais, 80); if (!pr) throw bad('Point relais manquant.');
        o.pointRelais = pr; changed = true;
      }
    }

    if (p.statut && p.statut !== o.statut) {
      const key = o.statut + '>' + p.statut;
      const allowed = TRANSITIONS[key];
      if (!allowed || !allowed.includes(role)) refuse('Action non autorisée (' + o.statut + ' → ' + p.statut + ').');
      if (key === 'attente_paiement>confirmation_paiement' && (!o.clientTel || !o.operateur)) refuse('Renseigne ton numéro et ton opérateur.');
      if (key === 'attente_paiement>gele' && LIVE) refuse('Le paiement doit être confirmé par l\'opérateur.');
      if (key === 'gele>remise_directe' && o.typeTransaction !== 'meme_ville') refuse('Remise en main propre : même ville seulement.');
      if (key === 'gele>en_route' && (o.typeTransaction === 'meme_ville' || !o.pointRelais)) refuse('Indique le point relais de dépôt.');
      if (key === 'attente_paiement>confirmation_paiement' && !LIVE) { o.statut = 'confirmation_paiement'; o.history.push({ at: now(), statut: 'confirmation_paiement', role }); }
      else enter(o, p.statut, role);
      changed = true;
    }

    if (changed) { o.version = (o.version || 1) + 1; await settle(o); await store.put('order', o.id, o); statsCache.delete(o.vendorId); }
    return { order: orderView(o, role), role, version: o.version };
  });
});

route('POST', '/api/orders/:id/pay', async ({ req, url, params, body }) => {
  return await withLock(params.id, async () => {
    const o = await loadOrder(params.id);
    const role = await roleOnOrder(req, url, o);
    if (role !== 'client') throw forbidden('Seule la cliente peut payer.');
    if (!['attente_paiement', 'confirmation_paiement'].includes(o.statut)) throw new HttpError(409, 'Cette commande est déjà payée ou terminée.', 'conflict');
    const phone = normPhone(body.phone);
    if (!phone) throw bad('Numéro Mobile Money invalide.');
    o.payment = o.payment || {};
    o.payment.payerPhone = phone;
    if (!LIVE) {
      enter(o, 'gele', 'client');
    } else {
      const r = await adapter().collect(o.total, phone, 'ColisSur ' + o.produit, o.id);
      o.payment.providerRef = r.ref; o.payment.lastCheck = 0;
      o.statut = 'confirmation_paiement';
    }
    o.version = (o.version || 1) + 1;
    await store.put('order', o.id, o);
    return { order: orderView(o, 'client'), role: 'client', version: o.version };
  });
});

route('POST', '/api/orders/:id/photo', async ({ req, url, params, body }) => {
  return await withLock(params.id, async () => {
    const o = await loadOrder(params.id);
    const role = await roleOnOrder(req, url, o);
    if (role !== 'client') throw forbidden();
    if (!['arrive', 'remise_directe'].includes(o.statut)) throw new HttpError(409, 'Photo possible seulement à la réception.', 'conflict');
    const img = parseImage(body.dataUrl);
    const id = rid(14);
    await store.put('photo', id, { id, orderId: o.id, mime: img.mime, b64: img.b64, createdAt: now() });
    o.photoColisId = id; o.version = (o.version || 1) + 1;
    await store.put('order', o.id, o);
    return { order: orderView(o, 'client'), role, version: o.version };
  });
});

// ---------------------------------------------------------------
// Fichiers de l'appli (dossier ./public)
// ---------------------------------------------------------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const FLAT_FILES = new Set(['index.html', 'manifest.json', 'sw.js', 'icon-192.png', 'icon-512.png', 'cardigan.jpg', 'sac.jpg', 'sneakers.jpg', 'collier.jpg']);
const HAS_PUBLIC_DIR = fs.existsSync(PUBLIC_DIR) && fs.statSync(PUBLIC_DIR).isDirectory();
const STATIC_DIR = HAS_PUBLIC_DIR ? PUBLIC_DIR : __dirname;
function serveStatic(req, res, pathname) {
  let rel = '';
  try { rel = decodeURIComponent(pathname); } catch (e) { return false; }
  if (rel === '/' || rel === '') rel = '/index.html';
  if (!HAS_PUBLIC_DIR && !FLAT_FILES.has(rel.replace(/^\//, ''))) return false; // jamais server.js, package.json, data.json...
  const file = path.normalize(path.join(STATIC_DIR, rel));
  if (!file.startsWith(STATIC_DIR + path.sep) && file !== STATIC_DIR) return false;
  let st;
  try { st = fs.statSync(file); } catch (e) { return false; }
  if (!st.isFile()) return false;
  const ext = path.extname(file).toLowerCase();
  if (path.basename(file) === 'index.html') {
    let html = fs.readFileSync(file, 'utf8').replace("var API_URL = '';", "var API_URL = 'same-origin';");
    res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    res.end(html);
    return true;
  }
  const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff',
    'Cache-Control': ext === '.html' || ext === '.js' || file.endsWith('sw.js') ? 'no-cache' : 'public, max-age=3600' };
  res.writeHead(200, headers);
  fs.createReadStream(file).pipe(res);
  return true;
}

// ---------------------------------------------------------------
// Serveur HTTP
// ---------------------------------------------------------------
const hits = new Map();
function limited(req, isWrite) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const k = ip + (isWrite ? ':w' : ':r'), t = now();
  let h = hits.get(k);
  if (!h || t > h.reset) { h = { n: 0, reset: t + 60000 }; hits.set(k, h); }
  h.n++;
  return h.n > (isWrite ? 90 : 600);
}
setInterval(() => { const t = now(); for (const [k, h] of hits) if (t > h.reset) hits.delete(k); }, 60000).unref();

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > limit) { reject(new HttpError(413, 'Requête trop volumineuse.', 'too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(bad('JSON invalide.')); }
    });
    req.on('error', reject);
  });
}

function cors(req, res) {
  const origin = req.headers.origin;
  const allowAll = ALLOWED_ORIGINS.includes('*');
  if (allowAll) res.setHeader('Access-Control-Allow-Origin', '*');
  else if (origin && ALLOWED_ORIGINS.includes(origin)) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Vendor-Id, X-Vendor-Secret, X-Order-Key');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  let url;
  try { url = new URL(req.url, 'http://x'); } catch (e) { return send(res, 400, { error: 'URL invalide.' }); }
  const pathname = url.pathname;
  try {
    if (!pathname.startsWith('/api/')) {
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (serveStatic(req, res, pathname)) return;
        if (pathname === '/' ) return send(res, 200, { status: 'ColisSûr en ligne', info: 'Aucun dossier public : voir /api/health' });
      }
      return send(res, 404, { error: 'Introuvable.' });
    }
    if (limited(req, req.method !== 'GET')) return send(res, 429, { error: 'Trop de requêtes, réessaie dans une minute.', code: 'rate' });
    let matched = null, params = {};
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(pathname);
      if (m) { matched = r; r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); }); break; }
    }
    if (!matched) return send(res, 404, { error: 'Route inconnue.' });
    const isPhoto = pathname === '/api/photos' || /\/photo$/.test(pathname);
    const body = (req.method === 'POST' || req.method === 'PUT') ? await readBody(req, isPhoto ? 600 * 1024 : 100 * 1024) : {};
    const out = await matched.handler({ req, res, url, params, body });
    if (out && out.raw) {
      res.writeHead(200, { 'Content-Type': out.contentType, 'Cache-Control': out.cache, 'X-Content-Type-Options': 'nosniff', 'Content-Length': out.raw.length });
      return res.end(out.raw);
    }
    if (out && out.status && out.data) return send(res, out.status, out.data);
    return send(res, 200, out || { ok: true });
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.message, code: e.code });
    console.error('Erreur serveur :', e);
    return send(res, 500, { error: 'Erreur du serveur.', code: 'server' });
  }
});

store.init().then(() => {
  server.listen(PORT, () => {
    console.log(`ColisSûr — serveur sur le port ${PORT} | stockage : ${store.kind} | paiement : ${PAYMENT_MODE} (${PAYMENT_PROVIDER})`);
  });
}).catch((e) => { console.error('Impossible de démarrer le stockage :', e.message); process.exit(1); });

module.exports = { server };
