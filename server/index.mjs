// swffg-holocron — service compagnon de campagne SWFFG. FoundryVTT est la
// SEULE source de vérité : ce serveur synchronise (SyncStore), affiche
// (/api/content/*), pilote (/api/gm/foundry/*) et écrit (éditeur → journaux).
// Zéro dépendance runtime (le connecteur embarqué est une dépendance optionnelle).
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

import { envConfig, campaignConfig, publicConfig } from './lib/config.mjs';
import { configureMcp, mcpCall, mcpQueue } from './lib/mcp.mjs';
import { createStore } from './lib/sync-store.mjs';
import {
  configureAuth, authEnabled, sessionFrom, setSessionCookie, clearSessionCookie,
  validateFoundryLogin, isGM, canSee, canEdit,
} from './lib/auth.mjs';
import { setCorsOrigin, cors, sendJSON, sendVersioned, readBody, rateLimited, makeStatic, MIME } from './lib/http.mjs';
import { createContentService } from './lib/content.mjs';
import { createWriteService, createEncounterService } from './lib/write.mjs';
import { createBoardService } from './lib/board.mjs';
import { createGmSheetService } from './lib/gm-sheets.mjs';
import { createBibleService } from './lib/bible-tools.mjs';
import { createPrepService } from './lib/gm-prep.mjs';
import { parseScenarioToBeats } from './lib/transform/scenario.mjs';
import { createShipService, createDashService } from './lib/ship.mjs';
import { createAstroService } from './lib/astro.mjs';
import * as tools from './lib/session-tools.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENV = envConfig();
const PUBLIC_DIR = process.env.HOLOCRON_PUBLIC_DIR || join(__dirname, '..', 'public');

setCorsOrigin(ENV.corsOrigin);
configureAuth({ sessionSecret: ENV.sessionSecret, foundryBaseUrl: ENV.foundryBaseUrl });

// --- connecteur Foundry : gateway Rust en sidecar (défaut) ou externe (URL) ---
const sidecarBin = process.env.FOUNDRY_GATEWAY_BIN || join(__dirname, '..', 'vendor', 'foundry-mcp');
const mode = configureMcp({
  foundryMcpUrl: ENV.foundryMcpUrl,
  credentialsJson: ENV.foundryCredentialsJson,
  sidecarBin: existsSync(sidecarBin) ? sidecarBin : null,
  logger: console,
});
console.log(`[holocron] connecteur Foundry : mode ${mode}`);
if (mode === 'none' && ENV.foundryCredentialsJson) {
  console.warn('[holocron] binaire gateway absent (vendor/foundry-mcp) — lancez scripts/fetch-gateway.mjs ou définissez FOUNDRY_MCP_URL / FOUNDRY_GATEWAY_BIN');
}

// --- store + services -----------------------------------------------------------
const store = createStore({ dataDir: ENV.dataDir, logger: console });
const cc = () => campaignConfig(store);
const content = createContentService({ store, config: cc });
const writer = createWriteService({ store, config: cc, logger: console });
const encounters = createEncounterService({ store, config: cc });
const board = createBoardService({ store, config: cc });
// Fiches MJ (Front / Secret / Prépa) : fiches Campaign Codex `tag` privées.
const gmSheets = createGmSheetService({ store, config: cc, logger: console });
// La bible en éléments : archive de sécurité, répertoires (📣🔊🖼️🔮),
// moulinette de décomposition, dédoublonnage PNJ.
const bible = createBibleService({ store, config: cc, writer, logger: console });
// Préparation : checklist d'acte dérivée, import des combats de la bible,
// régénération du registre des personnages.
const prep = createPrepService({ store, config: cc, writer, encounters, gmSheets });
const dashPayload = createDashService({ config: cc });
// UN service par journal vaisseau : son verrou lecture-modif-écriture ne protège que s'il est partagé.
const shipSvcs = new Map();
const shipSvc = () => {
  const name = cc().journals.ship;
  if (!shipSvcs.has(name)) shipSvcs.set(name, createShipService({ journalName: name }));
  return shipSvcs.get(name);
};
const astro = createAstroService({ publicDir: PUBLIC_DIR, config: cc, store });
const serveStatic = makeStatic(PUBLIC_DIR);

// --- 📓 trace côté serveur (« ▶ Jouer ce beat ») ------------------------------------
// La séance OUVERTE vit dans la config MJ partagée `gm:cfg:session.currentId`
// (journal ⚙️, flags.holocron.config.cfg.session) — la même que le bandeau et
// le storyboard. Le serveur la relit pour inscrire ce QU'IL a exécuté.
function currentSessionId() {
  const raw = cc().cfg?.session;
  if (!raw) return '';
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return String(v?.currentId || '');
  } catch { return ''; }
}
// Écritures SÉRIALISÉES : appendToSession fait un lire-modifier-écrire, deux
// appels en parallèle perdraient une entrée. Fire-and-forget : la trace ne
// bloque jamais le pilotage et un échec n'est qu'un log.
let traceChain = Promise.resolve();
function beatTracer() {
  const sid = currentSessionId();
  if (!sid) return null; // aucune séance ouverte : on ne trace rien, on ne gêne rien
  return (kind, entry) => {
    traceChain = traceChain
      .then(() => board.appendToSession(sid, { kind, entry: { at: Date.now(), ...entry } }))
      .catch((e) => console.warn('[holocron] trace beat :', e.message));
  };
}

// --- auth helpers ------------------------------------------------------------------
const gmOK = (req, session) => isGM(session) || (ENV.gmKey && (req.headers['x-gm-key'] || '') === ENV.gmKey);
const playerOK = (req, session) => Boolean(session) || (ENV.playerKey && (req.headers['x-player-key'] || '') === ENV.playerKey);
const who = (session, body) => session?.name || String(body?.player || 'Joueur').slice(0, 40);

// Bestiaire (pack Adversaires, ~1430 fiches, MJ only) : lazy-load à la 1re demande
// plutôt qu'au boot (sync lourde, ~36 appels sériés). Déclenché en arrière-plan,
// dédupliqué ; le front réessaie tant que `{syncing:true}` est renvoyé.
let advSyncing = false;
function lazyAdversaries() {
  const pid = cc().packs.adversaries;
  if (!pid || advSyncing || store.get(`pack:${pid}`)) return;
  advSyncing = true;
  store.sync.pack(pid, 'Actor')
    .catch((e) => console.error('[sync] adversaires (lazy):', e.message))
    .finally(() => { advSyncing = false; });
}

// --- proxy assets MJ (spoilers derrière auth, cache disque) -------------------------
const assetCacheDir = join(ENV.dataDir, 'cache', 'assets');
// Copie locale d'un asset Foundry, valable 1 jour : au-delà on le redemande (image remplacée sous le même nom).
async function cachedAsset(cachePath) {
  if (Date.now() - (await stat(cachePath)).mtimeMs > 86_400_000) throw new Error('périmé');
  return readFile(cachePath);
}
async function proxyAsset(req, res, rel, session) {
  const key = (new URL(req.url, 'http://x')).searchParams.get('k');
  const cookieKey = (/(?:^|;\s*)gmkey=([^;]+)/.exec(req.headers.cookie || '') || [])[1];
  const allowed = gmOK(req, session) || (ENV.gmKey && (key === ENV.gmKey || (cookieKey && decodeURIComponent(cookieKey) === ENV.gmKey)));
  if (!allowed) return sendJSON(res, 401, { error: 'réservé MJ' });
  const clean = normalize(rel).replace(/^([./\\])+/, '');
  if (!/^worlds\//.test(clean)) return sendJSON(res, 400, { error: 'chemin invalide' });
  const cachePath = join(assetCacheDir, clean.replace(/[^a-zA-Z0-9._-]/g, '_'));
  try {
    const buf = await cachedAsset(cachePath);
    res.writeHead(200, { 'Content-Type': MIME['.' + clean.split('.').pop()] || 'application/octet-stream', 'Cache-Control': 'private, max-age=86400' });
    return res.end(buf);
  } catch { /* pas en cache */ }
  const upstream = await fetch(`${ENV.foundryBaseUrl}/${clean}`);
  if (!upstream.ok) return sendJSON(res, upstream.status, { error: 'asset introuvable' });
  const buf = Buffer.from(await upstream.arrayBuffer());
  await mkdir(assetCacheDir, { recursive: true });
  writeFile(cachePath, buf).catch(() => {});
  res.writeHead(200, { 'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream', 'Cache-Control': 'private, max-age=86400' });
  res.end(buf);
}

// --- proxy assets PUBLIC (portraits PJ/PNJ/orga, images de module) ------------------
// Résout les chemins relatifs monde (`assets/PJ/x.png` → `worlds/<world>/assets/PJ/x.png`),
// sert depuis Foundry avec cache disque. Réservé aux images ; bloque les visuels MJ (gm-*)
// pour ne pas faire du proxy une passerelle à spoilers (ceux-là passent par /api/gm/asset).
const IMG_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'avif']);
async function proxyPublicAsset(req, res, rel) {
  const clean = normalize(decodeURIComponent(rel)).replace(/^([./\\])+/, '').replace(/\\/g, '/');
  if (clean.includes('..')) return sendJSON(res, 400, { error: 'chemin invalide' });
  // Les chemins d'assets Foundry (assets/…, worlds/…, modules/…, systems/…) sont
  // servis TELS QUELS sous FOUNDRY_BASE_URL (la base pointe déjà sur la racine du monde).
  const ext = clean.split('.').pop().toLowerCase();
  if (!IMG_EXT.has(ext)) return sendJSON(res, 400, { error: 'type non servi' });
  if (/(^|\/)gm-/.test(clean)) return sendJSON(res, 403, { error: 'visuel réservé MJ' });
  const cachePath = join(assetCacheDir, 'pub_' + clean.replace(/[^a-zA-Z0-9._-]/g, '_'));
  try {
    const buf = await cachedAsset(cachePath);
    res.writeHead(200, { 'Content-Type': MIME['.' + ext] || 'application/octet-stream', 'Cache-Control': 'public, max-age=86400' });
    return res.end(buf);
  } catch { /* pas en cache */ }
  let upstream;
  try { upstream = await fetch(`${ENV.foundryBaseUrl}/${clean}`); }
  catch { return sendJSON(res, 502, { error: 'Foundry injoignable' }); }
  if (!upstream.ok) return sendJSON(res, upstream.status === 404 ? 404 : 502, { error: 'asset introuvable' });
  const buf = Buffer.from(await upstream.arrayBuffer());
  await mkdir(assetCacheDir, { recursive: true });
  writeFile(cachePath, buf).catch(() => {});
  res.writeHead(200, { 'Content-Type': upstream.headers.get('content-type') || MIME['.' + ext] || 'application/octet-stream', 'Cache-Control': 'public, max-age=86400' });
  res.end(buf);
}

/* =============================================================== routeur API == */
async function handleApi(req, res, urlPath) {
  const parts = urlPath.replace(/^\/api\/?/, '').split('?')[0].split('/').filter(Boolean);
  const q = new URL(urlPath, 'http://x').searchParams;
  const session = sessionFrom(req, store.get('users'));

  if (req.method === 'OPTIONS') { cors(res); res.writeHead(204); return res.end(); }
  if (parts[0] === 'health') return sendJSON(res, 200, { ok: true, mode, collections: Object.fromEntries(store.status) });

  // proxy d'assets public (portraits) — /api/asset/<chemin>
  if (parts[0] === 'asset' && req.method === 'GET') {
    return proxyPublicAsset(req, res, urlPath.replace(/^\/api\/asset\//, '').split('?')[0]);
  }

  /* ---------------------------------------------------------------- auth ---- */
  if (parts[0] === 'login' && req.method === 'POST') {
    if (!authEnabled()) return sendJSON(res, 503, { error: 'auth non configurée (SESSION_SECRET/FOUNDRY_BASE_URL)' });
    if (rateLimited(req, 5)) return sendJSON(res, 429, { error: 'trop de tentatives' });
    let body; try { body = JSON.parse(await readBody(req, 10_000)); } catch { return sendJSON(res, 400, { error: 'JSON invalide' }); }
    const users = store.get('users') || [];
    const user = users.find((u) => u._id === body.userid || u.name === body.userid);
    if (!user) return sendJSON(res, 401, { error: 'utilisateur inconnu' });
    const ok = await validateFoundryLogin(user._id, String(body.password ?? ''));
    if (!ok) return sendJSON(res, 401, { error: 'mot de passe invalide' });
    const payload = { userId: user._id, name: user.name, role: user.role, character: user.character };
    setSessionCookie(res, payload, req.headers['x-forwarded-proto'] === 'https');
    return sendJSON(res, 200, { ok: true, me: payload });
  }
  if (parts[0] === 'logout' && req.method === 'POST') { clearSessionCookie(res); return sendJSON(res, 200, { ok: true }); }
  if (parts[0] === 'me' && req.method === 'GET') {
    return sendJSON(res, 200, { me: session, authEnabled: authEnabled(), gm: gmOK(req, session) });
  }
  if (parts[0] === 'users' && req.method === 'GET') {
    // liste de login : noms + ids + couleurs, jamais de secret
    const users = (store.get('users') || []).map((u) => ({ id: u._id, name: u.name, color: u.color }));
    return sendJSON(res, 200, { users, authEnabled: authEnabled() });
  }

  /* ------------------------------------------------------------- contenu ---- */
  if (parts[0] === 'content') {
    const v = content.versions();
    const kind = parts[1];
    if (req.method !== 'GET') return sendJSON(res, 405, { error: 'GET uniquement' });
    if (kind === 'manifest') return sendVersioned(req, res, content.manifest(), v.manifest);
    if (kind === 'journals') return sendVersioned(req, res, content.journalsView(session), v.journals * 13 + (session ? 1 : 0) + (isGM(session) ? 7 : 0));
    if (kind === 'pcs') return sendVersioned(req, res, content.pcsView(session), v.pcs * 13 + (session ? 1 : 0) + (isGM(session) ? 7 : 0));
    if (kind === 'vehicle') return sendVersioned(req, res, content.vehicleView(session), v.vehicle * 13 + (session ? 1 : 0) + (isGM(session) ? 7 : 0));
    if (kind === 'timeline') return sendVersioned(req, res, content.timelineView(session), v.timeline * 13 + (session ? 1 : 0) + (isGM(session) ? 7 : 0));
    // quêtes joueur-safe ({ id, name, status } filtrés canSee — jamais le graphe)
    if (kind === 'quests') return sendVersioned(req, res, content.questsPlayerView(session), v.quests * 13 + (session ? 1 : 0) + (isGM(session) ? 7 : 0));
    if (kind === 'dice-helper') return sendVersioned(req, res, content.diceHelper(), v.diceHelper);
    // `registry` n'est servi qu'au MJ (cf. publicConfig) : la version varie donc
    // avec la session, comme les autres vues sensibles à l'identité.
    if (kind === 'config') {
      const gm = gmOK(req, session);
      return sendVersioned(req, res, publicConfig(cc(), ENV.foundryBaseUrl, gm),
        store.version('config') * 13 + (gm ? 7 : 0));
    }
    if (kind === 'npcs') {
      if (!gmOK(req, session)) return sendJSON(res, 401, { error: 'réservé MJ' });
      return sendVersioned(req, res, content.npcsView(), v.npcs);
    }
    if (kind === 'adversaries') {
      if (!gmOK(req, session)) return sendJSON(res, 401, { error: 'réservé MJ' });
      const pid = cc().packs.adversaries;
      if (pid && !store.get(`pack:${pid}`)) { lazyAdversaries(); return sendJSON(res, 200, { syncing: true }); }
      return sendVersioned(req, res, content.adversariesView(), v.adversaries || 0);
    }
    return sendJSON(res, 404, { error: 'collection inconnue' });
  }

  /* ------------------------------------------- docs publics (notes, actes) ---- */
  if (parts[0] === 'docs') {
    const id = parts[1] ? decodeURIComponent(parts[1]) : null;
    if (id && /^gm/.test(id)) return sendJSON(res, 403, { error: 'réservé MJ' });
    if (req.method === 'GET' && id) {
      const d = writer.publicGet(id);
      if (!d) return sendJSON(res, 404, { error: 'inexistant' });
      if (!canSee(session, { ownership: d.ownership })) return sendJSON(res, 403, { error: 'non autorisé' });
      const { ownership, ...pub } = d;
      return sendJSON(res, 200, pub);
    }
    if (req.method === 'PUT' && id) {
      const d = writer.publicGet(id);
      if (!d) return sendJSON(res, 404, { error: 'document non éditable' });
      const legacyPlayer = ENV.playerKey && (req.headers['x-player-key'] || '') === ENV.playerKey;
      if (!(canEdit(session, { ownership: d.ownership }) || gmOK(req, session) || legacyPlayer)) {
        return sendJSON(res, 403, { error: 'non autorisé — connecte-toi avec ton compte Foundry' });
      }
      let body; try { body = JSON.parse(await readBody(req)); } catch { return sendJSON(res, 400, { error: 'JSON invalide' }); }
      if (typeof body.html !== 'string') return sendJSON(res, 400, { error: 'html requis' });
      try {
        return sendJSON(res, 200, await writer.publicSave(id, body.html, body.baseUpdatedAt, session?.name || body.updatedBy));
      } catch (e) {
        return sendJSON(res, e.code || 500, { error: e.message, ...(e.current ? { current: e.current } : {}) });
      }
    }
    return sendJSON(res, 405, { error: 'méthode non autorisée' });
  }

  /* --------------------------------------------------- joueurs ↔ Foundry ---- */
  if (parts[0] === 'foundry') {
    const enabled = mode !== 'none';
    if (parts[1] === 'enabled' && req.method === 'GET') return sendJSON(res, 200, { enabled, authEnabled: authEnabled() });
    if (!enabled) return sendJSON(res, 503, { error: 'connecteur Foundry non configuré' });
    if (!playerOK(req, session)) return sendJSON(res, 401, { error: 'connexion requise' });
    if (parts[1] === 'roll' && req.method === 'POST') {
      // jets réservés aux comptes Foundry connectés (pas de clé de table) : le vrai
      // jet est signé du personnage du joueur puis évalué côté Foundry.
      if (!session) return sendJSON(res, 401, { error: 'connecte-toi avec ton compte Foundry pour lancer un jet' });
      if (rateLimited(req)) return sendJSON(res, 429, { error: 'trop de jets d’un coup — souffle un peu' });
      let body; try { body = JSON.parse(await readBody(req, 20_000)); } catch { return sendJSON(res, 400, { error: 'JSON invalide' }); }
      const token = 'h' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      // Le MJ peut lancer POUR n'importe quel personnage (asName/asActorId) ; un
      // joueur lance toujours au nom de SON propre personnage (anti-usurpation).
      const gm = gmOK(req, session);
      const player = gm && body.asName ? String(body.asName).slice(0, 40) : session.name;
      const characterId = gm && body.asActorId ? String(body.asActorId) : session.character;
      try {
        await tools.requestRoll({ token, player, characterId, description: body.description, pool: body.pool, skillName: body.skillName });
        return sendJSON(res, 200, { ok: true, token });
      } catch (e) { return sendJSON(res, 502, { error: `pont Foundry : ${String(e.message || e).slice(0, 200)}` }); }
    }
    if (parts[1] === 'roll-result' && req.method === 'GET') {
      if (!session) return sendJSON(res, 401, { error: 'connexion requise' });
      const token = q.get('token');
      if (!token) return sendJSON(res, 400, { error: 'token requis' });
      try { return sendJSON(res, 200, await tools.readRollResult(token)); }
      catch (e) { return sendJSON(res, 502, { error: `pont Foundry : ${String(e.message || e).slice(0, 200)}` }); }
    }
    if (parts[1] === 'dash' && req.method === 'GET') {
      try { return sendJSON(res, 200, await dashPayload()); }
      catch (e) { return sendJSON(res, 502, { error: String(e.message || e).slice(0, 200) }); }
    }
    // Jauges du vaisseau (compat ex-party-resources) — dérivées de flags.holocron.ship,
    // désormais l'unique source (le widget Campaign Codex est l'UI côté Foundry).
    if (parts[1] === 'party-resources' && req.method === 'GET') {
      try {
        const ship = await shipSvc().applyShip('get');
        return sendJSON(res, 200, { resources: [
          { id: 'vivres', name: 'Vivres', value: ship.vivres, max: ship.vivresMax, min: 0, visible: true },
          { id: 'carburant', name: 'Carburant', value: ship.fuel, max: ship.fuelMax, min: 0, visible: true },
          { id: 'usure', name: 'Usure du vaisseau (%)', value: ship.usure, max: 100, min: 0, visible: true },
        ] });
      } catch (e) { return sendJSON(res, 502, { error: String(e.message || e).slice(0, 200) }); }
    }
    // Page « notes du vaisseau » (config.journals.shipNotes) : servie depuis le store
    // (sync ciblée en tâche de fond), éditée via PUT /api/docs/<jid>:<pid>.
    if (parts[1] === 'ship-notes' && req.method === 'GET') {
      const ref = String(cc().journals.shipNotes || '');
      if (!ref) return sendJSON(res, 404, { error: 'journals.shipNotes non configuré (⚙️ Holocron Config)' });
      const [jid, pid] = ref.split(':');
      const doc = store.get(`journal:${jid}`);
      if (!doc) { store.sync.journal(jid).catch(() => {}); return sendJSON(res, 200, { syncing: true }); }
      if (!canSee(session, { ownership: doc.ownership })) return sendJSON(res, 403, { error: 'non autorisé' });
      const page = pid ? (doc.pages || []).find((p) => p._id === pid) : (doc.pages || [])[0];
      if (!page) return sendJSON(res, 404, { error: 'page introuvable' });
      return sendJSON(res, 200, {
        id: ref, name: page.name || doc.name,
        html: page.text?.content || '',
        updatedAt: doc.flags?.holocron?.rev?.updatedAt || 0,
        updatedBy: doc.flags?.holocron?.rev?.updatedBy || '',
        editable: canEdit(session, { ownership: doc.ownership }) || gmOK(req, session),
      });
    }
    if (parts[1] === 'ship') {
      try {
        if (req.method === 'GET') return sendJSON(res, 200, { ship: await shipSvc().applyShip('get') });
        if (req.method === 'POST') {
          if (rateLimited(req)) return sendJSON(res, 429, { error: 'trop d’actions d’un coup' });
          const body = JSON.parse(await readBody(req, 20_000));
          const action = String(body.action || '');
          if (!['apply', 'refuel', 'fuel', 'repair'].includes(action)) return sendJSON(res, 400, { error: 'action non autorisée' });
          const ship = await shipSvc().applyShip(action, { trip: body.trip, label: body.label }, who(session, body));
          return sendJSON(res, 200, { ship });
        }
      } catch (e) { return sendJSON(res, 502, { error: `pont Foundry : ${String(e.message || e).slice(0, 200)}` }); }
    }
    return sendJSON(res, 404, { error: 'action inconnue' });
  }

  /* ------------------------------------------------------------- astro ------ */
  if (parts[0] === 'astro') {
    try {
      if (parts[1] === 'planets' && req.method === 'GET') return sendJSON(res, 200, { planets: (await astro.astroData()).names });
      if (parts[1] === 'route' && req.method === 'GET') {
        if (rateLimited(req, 30)) return sendJSON(res, 429, { error: 'trop de calculs' });
        const r = await astro.route(q);
        return sendJSON(res, r.code, r.body);
      }
      // Fiche MEJ « Place » live depuis Foundry (repli planets.json côté client si absente).
      if (parts[1] === 'fiche' && req.method === 'GET') {
        if (!playerOK(req, session)) return sendJSON(res, 401, { error: 'connexion requise' });
        const f = await astro.fiche(q.get('name') || '', isGM(session));
        return f ? sendJSON(res, 200, { fiche: f }) : sendJSON(res, 404, { error: 'fiche MEJ absente' });
      }
      // Favoris MEJ (partagés à tous) — lecture ouverte à toute session connectée.
      if (parts[1] === 'favorites' && req.method === 'GET') {
        if (!session?.userId) return sendJSON(res, 200, { names: [] });
        return sendJSON(res, 200, { names: await astro.favorites(session.userId) });
      }
    } catch (e) { return sendJSON(res, 500, { error: 'astro : ' + String(e.message || e).slice(0, 200) }); }
    return sendJSON(res, 404, { error: 'action astro inconnue' });
  }

  /* ---------------------------------------------------------------- MJ ------ */
  if (parts[0] === 'gm') {
    if (parts[1] === 'asset') return proxyAsset(req, res, decodeURIComponent(parts.slice(2).join('/')), session);
    if (!gmOK(req, session)) {
      // une mauvaise clé MJ compte comme un essai de mot de passe (anti force brute)
      if (req.headers['x-gm-key'] && rateLimited(req, 5)) return sendJSON(res, 429, { error: 'trop de tentatives' });
      return sendJSON(res, 401, { error: 'réservé MJ — connecte-toi avec un compte MJ Foundry' });
    }
    const id = parts[2] ? decodeURIComponent(parts[2]) : null;

    // Favoris MEJ (marque-pages) du MJ connecté — lecture + ajout/retrait (écrit le flag User).
    if (parts[1] === 'astro' && parts[2] === 'favorites') {
      if (!session?.userId) return sendJSON(res, 400, { error: 'connexion MJ Foundry requise (compte utilisateur)' });
      try {
        if (req.method === 'GET') return sendJSON(res, 200, { names: await astro.favorites(session.userId) });
        if (req.method === 'POST') {
          const body = JSON.parse(await readBody(req));
          if (!body.name) return sendJSON(res, 400, { error: 'name requis' });
          return sendJSON(res, 200, await astro.toggleFavorite(String(body.name), body.on !== false));
        }
      } catch (e) { return sendJSON(res, e.code || 500, { error: String(e.message || e).slice(0, 200) }); }
      return sendJSON(res, 405, { error: 'méthode non supportée' });
    }

    // Personnalisation de monde (thème/emblème/titre/dashboard/parties) :
    // patch partiel fusionné dans flags.holocron.config.ui du journal ⚙️.
    if (parts[1] === 'config' && parts[2] === 'ui') {
      if (req.method !== 'PUT') return sendJSON(res, 405, { error: 'PUT uniquement' });
      let body; try { body = JSON.parse(await readBody(req, 50_000)); } catch { return sendJSON(res, 400, { error: 'JSON invalide' }); }
      try { return sendJSON(res, 200, await writer.uiSave(body)); }
      catch (e) { return sendJSON(res, e.code || 500, { error: String(e.message || e).slice(0, 200) }); }
    }

    if (parts[1] === 'quests' && req.method === 'GET') return sendJSON(res, 200, content.questsView());
    if (parts[1] === 'docs' && req.method === 'GET' && !id) return sendJSON(res, 200, { docs: writer.gmList() });
    // 🗂️ Dossiers MJ (couche narrative par entité — flags.holocron.dossiers) :
    //   GET                → tout le flag
    //   PUT  /<entityId>   → patch PARTIEL d'un dossier (panneau MJ des fiches)
    //   POST /seed         → amorce depuis flags.holocron.statut des fiches CC
    if (parts[1] === 'dossiers') {
      try {
        if (req.method === 'GET' && !id) return sendJSON(res, 200, { dossiers: writer.dossiers() });
        if (req.method === 'POST' && id === 'seed') {
          const body = JSON.parse(await readBody(req, 5000) || '{}');
          return sendJSON(res, 200, await writer.dossiersSeed({ dryRun: body.dryRun === true }));
        }
        if (req.method === 'PUT' && id) {
          const body = JSON.parse(await readBody(req, 20_000));
          return sendJSON(res, 200, await writer.dossierSave(id, body));
        }
      } catch (e) { return sendJSON(res, e.code || 500, { error: String(e.message || e).slice(0, 200) }); }
      return sendJSON(res, 405, { error: 'méthode non supportée' });
    }
    if (parts[1] === 'backrefs' && req.method === 'GET') return sendJSON(res, 200, { backrefs: writer.backrefs() });

    // 🔥 Fiches MJ — Front / Secret / Prépa (fiches Campaign Codex `tag` privées,
    // éditables et taggables depuis Foundry ; nœuds de la carte de campagne).
    //   GET  [?kind=front]        → { sheets, templates }
    //   POST                      → création { kind, title, data, tags, state, links }
    //   PUT  /<id>                → patch PARTIEL
    //   POST /migrate-fronts      → gm:cfg:fronts → fiches CC (non destructif)
    if (parts[1] === 'mj-sheets') {
      try {
        if (req.method === 'GET' && !id) {
          return sendJSON(res, 200, { sheets: gmSheets.list(q.get('kind') || ''), templates: gmSheets.MJ_TEMPLATES });
        }
        if (req.method === 'GET' && id) {
          const s = gmSheets.get(id);
          return s ? sendJSON(res, 200, { sheet: s }) : sendJSON(res, 404, { error: 'fiche inexistante' });
        }
        if (req.method === 'POST' && id === 'migrate-fronts') {
          return sendJSON(res, 200, await gmSheets.migrateFronts());
        }
        if (req.method === 'POST' && !id) {
          const body = JSON.parse(await readBody(req, 100_000));
          return sendJSON(res, 200, { ok: true, sheet: await gmSheets.create(body) });
        }
        if (req.method === 'PUT' && id) {
          const body = JSON.parse(await readBody(req, 100_000));
          return sendJSON(res, 200, { ok: true, sheet: await gmSheets.update(id, body) });
        }
      } catch (e) { return sendJSON(res, e.code || 500, { error: String(e.message || e).slice(0, 200) }); }
      return sendJSON(res, 405, { error: 'méthode non supportée' });
    }

    // 📚 LA BIBLE EN ÉLÉMENTS — quatre gestes, tous non destructifs :
    //   POST /bible/archive         → copie de sécurité mensuelle (idempotente,
    //                                 jamais de suppression)
    //   GET  /bible/elements        → fiches élément existantes (+ gabarits)
    //   POST /bible/decompose-scan  → APERÇU seul { chapterId? } — zéro écriture
    //   POST /bible/decompose       → crée la sélection cochée { ids, chapterId? }
    //   POST /bible/npc-scan        → APERÇU du dédoublonnage PNJ (par nom)
    //   POST /bible/npc-merge       → report ADDITIF de la sélection { ids }
    if (parts[1] === 'bible') {
      try {
        if (req.method === 'GET' && id === 'elements') {
          return sendJSON(res, 200, { elements: bible.listElements(q.get('kind') || ''), templates: bible.ELEM_TEMPLATES });
        }
        if (req.method !== 'POST') return sendJSON(res, 405, { error: 'méthode non supportée' });
        const body = JSON.parse(await readBody(req, 100_000) || '{}');
        if (id === 'archive') return sendJSON(res, 200, await bible.archive());
        if (id === 'decompose-scan') return sendJSON(res, 200, bible.decomposeScan({ chapterId: String(body.chapterId || '') }));
        if (id === 'decompose') return sendJSON(res, 200, await bible.decompose({ ids: body.ids, chapterId: String(body.chapterId || '') }));
        if (id === 'npc-scan') return sendJSON(res, 200, bible.npcScan({ chapterIds: body.chapterIds }));
        if (id === 'npc-merge') return sendJSON(res, 200, await bible.npcMerge({ ids: body.ids }));
      } catch (e) { return sendJSON(res, e.code || 500, { error: String(e.message || e).slice(0, 200) }); }
      return sendJSON(res, 404, { error: 'action bible inconnue' });
    }

    // ✅ Checklist « prêt-à-jouer » d'un acte, DÉRIVÉE (remplace la liste manuelle).
    if (parts[1] === 'act-check' && id) {
      if (req.method !== 'GET') return sendJSON(res, 405, { error: 'GET uniquement' });
      try { return sendJSON(res, 200, await prep.actCheck(id)); }
      catch (e) { return sendJSON(res, e.code || 500, { error: String(e.message || e).slice(0, 200) }); }
    }

    // 🧾 Saisie rapide : texte collé → beats proposés (aucune écriture).
    if (parts[1] === 'scenario' && id === 'parse') {
      if (req.method !== 'POST') return sendJSON(res, 405, { error: 'POST uniquement' });
      try {
        const body = JSON.parse(await readBody(req, 400_000));
        return sendJSON(res, 200, parseScenarioToBeats(body.text));
      } catch (e) { return sendJSON(res, e.code || 400, { error: String(e.message || e).slice(0, 200) }); }
    }

    // 🧭 Registre des personnages (backrefs « Mentionné dans ») :
    //   GET   → registre courant   ·   POST [{dryRun}] → régénération fusionnée
    if (parts[1] === 'registry') {
      try {
        if (req.method === 'GET') return sendJSON(res, 200, { registry: cc().registry || [] });
        if (req.method === 'POST') {
          const body = JSON.parse(await readBody(req, 5000) || '{}');
          return sendJSON(res, 200, await prep.rebuildRegistry({ dryRun: body.dryRun === true }));
        }
      } catch (e) { return sendJSON(res, e.code || 500, { error: String(e.message || e).slice(0, 200) }); }
      return sendJSON(res, 405, { error: 'méthode non supportée' });
    }
    if (parts[1] === 'docs' && req.method === 'GET' && id) {
      // configs séance : gm:cfg:* vit dans le journal ⚙️ (compat client gm-config.js)
      if (id.startsWith('cfg:')) {
        const v = cc().cfg?.[id.slice(4)];
        return sendJSON(res, 200, { id, html: typeof v === 'string' ? v : JSON.stringify(v ?? null), updatedAt: 0 });
      }
      const d = writer.gmGet(id);
      return d ? sendJSON(res, 200, d) : sendJSON(res, 404, { error: 'inexistant' });
    }
    if (parts[1] === 'docs' && req.method === 'PUT' && id) {
      let body; try { body = JSON.parse(await readBody(req)); } catch { return sendJSON(res, 400, { error: 'JSON invalide' }); }
      if (typeof body.html !== 'string') return sendJSON(res, 400, { error: 'html requis' });
      try {
        if (id.startsWith('cfg:')) {
          let val; try { val = JSON.parse(body.html); } catch { val = body.html; }
          return sendJSON(res, 200, await writer.cfgSave(id.slice(4), val));
        }
        return sendJSON(res, 200, await writer.gmSave(id, body.html, body.baseUpdatedAt, session?.name || body.updatedBy));
      } catch (e) {
        return sendJSON(res, e.code || 500, { error: e.message, ...(e.current ? { current: e.current } : {}) });
      }
    }
    // Vue MJ légère des joueurs (picker de destinataires des handouts) :
    // id, name, actif, gm — jamais les rôles numériques ni les secrets.
    if (parts[1] === 'players' && req.method === 'GET') {
      const players = (store.get('users') || []).map((u) => ({
        id: u._id, name: u.name, active: !!u.active, gm: (u.role || 0) >= 3,
      }));
      return sendJSON(res, 200, { players });
    }
    // Éditeur de campagne (carte de campagne MJ) : board persisté + catalogue
    // dérivé + séquences de handouts — journal technique config.journals.board.
    if (parts[1] === 'board') {
      try {
        if (req.method === 'GET') return sendJSON(res, 200, board.view());
        if (req.method === 'PUT') {
          const body = JSON.parse(await readBody(req, 300_000));
          return sendJSON(res, 200, { ok: true, board: await board.saveBoard(body) });
        }
      } catch (e) { return sendJSON(res, e.code || 500, { error: String(e.message || e).slice(0, 200) }); }
      return sendJSON(res, 405, { error: 'méthode non supportée' });
    }
    // 📓 LA TRACE : séances jouées (flags.holocron.sessions du journal technique).
    // Route DÉDIÉE et non un simple morceau de /gm/board : le pied de sommaire
    // d'acte et le widget « Où en est-on ? » n'ont besoin QUE de la trace, pas
    // du catalogue complet (board.view() l'expose aussi pour l'éditeur, qui le
    // charge de toute façon en un seul appel).
    //   GET                      → { sessions: [...] }
    //   PUT                      → remplacement complet assaini
    //   POST /<id>/event         → AJOUT ATOMIQUE d'une entrée (alimentation
    //                              automatique pendant la séance : played/reveal/shown)
    if (parts[1] === 'sessions') {
      try {
        if (req.method === 'GET' && !id) return sendJSON(res, 200, { sessions: board.sessions() });
        if (req.method === 'PUT' && !id) {
          const body = JSON.parse(await readBody(req, 300_000));
          return sendJSON(res, 200, { ok: true, sessions: await board.saveSessions(body.sessions ?? body) });
        }
        if (req.method === 'POST' && id && parts[3] === 'event') {
          const body = JSON.parse(await readBody(req, 20_000));
          return sendJSON(res, 200, { ok: true, session: await board.appendToSession(id, body) });
        }
      } catch (e) { return sendJSON(res, e.code || 500, { error: String(e.message || e).slice(0, 200) }); }
      return sendJSON(res, 405, { error: 'méthode non supportée' });
    }
    // ▶ JOUER CE BEAT : exécute les déclencheurs DÉCLARÉS par un beat (scène,
    // combat, ambiance, météo, handout/séquence, caméra). Le client n'envoie
    // que { actId, beatId } — le serveur RELIT le beat depuis Foundry, donc
    // aucune action arbitraire ne peut être injectée depuis le navigateur.
    // Tolérant aux pannes : réponse = rapport par action (ok / erreur).
    if (parts[1] === 'beat' && parts[2] === 'play' && req.method === 'POST') {
      if (mode === 'none') return sendJSON(res, 503, { error: 'connecteur Foundry non configuré' });
      try {
        const body = JSON.parse(await readBody(req, 10_000));
        const out = await tools.playBeat(
          { actId: String(body.actId || ''), beatId: String(body.beatId || '') },
          {
            store,
            config: cc,
            encounters: await encounters.list().catch(() => []),
            sequences: board.sequences(),
            trace: beatTracer(),
          });
        return sendJSON(res, 200, out);
      } catch (e) { return sendJSON(res, e.code || 502, { error: String(e.message || e).slice(0, 300) }); }
    }
    if (parts[1] === 'sequences') {
      try {
        if (req.method === 'PUT') {
          const body = JSON.parse(await readBody(req, 200_000));
          return sendJSON(res, 200, { ok: true, sequence: await board.saveSequence(body) });
        }
        if (req.method === 'DELETE' && id) return sendJSON(res, 200, await board.removeSequence(id));
      } catch (e) { return sendJSON(res, e.code || 500, { error: String(e.message || e).slice(0, 200) }); }
      return sendJSON(res, 405, { error: 'méthode non supportée' });
    }
    // Sommaire d'acte : bloc structuré flags.holocron.actSummary sur le journal d'acte.
    if (parts[1] === 'act-summary' && id) {
      if (req.method !== 'PUT') return sendJSON(res, 405, { error: 'PUT uniquement' });
      try {
        const body = JSON.parse(await readBody(req, 100_000));
        return sendJSON(res, 200, { ok: true, actSummary: await board.saveActSummary(id, body) });
      } catch (e) { return sendJSON(res, e.code || 500, { error: String(e.message || e).slice(0, 200) }); }
    }
    // Storyboard d'acte (flags.holocron.storyboard sur le journal de l'acte) —
    // MJ only strict : les beats ne sortent JAMAIS des vues publiques (la lecture
    // passe par GET /api/gm/board, catalogue des actes). `tagParticipants` :
    // true = pose/synchronise les tags « mj:acte-<n> » sur les fiches CC
    // référencées, false = les retire toutes, absent = n'y touche pas.
    if (parts[1] === 'storyboard' && id) {
      if (req.method !== 'PUT') return sendJSON(res, 405, { error: 'PUT uniquement' });
      try {
        const body = JSON.parse(await readBody(req, 300_000));
        return sendJSON(res, 200, { ok: true, ...(await board.saveStoryboard(id, body, { tagParticipants: body.tagParticipants })) });
      } catch (e) { return sendJSON(res, e.code || 500, { error: String(e.message || e).slice(0, 200) }); }
    }
    if (parts[1] === 'encounters') {
      try {
        // Moulinette « combats en texte → bibliothèque » — DEUX TEMPS :
        //   POST /import-scan  → APERÇU seul, aucune écriture
        //   POST /import       → import de la SEULE sélection cochée par le MJ
        if (req.method === 'POST' && id === 'import-scan') return sendJSON(res, 200, await prep.scanEncounters());
        if (req.method === 'POST' && id === 'import') {
          const body = JSON.parse(await readBody(req, 50_000));
          return sendJSON(res, 200, await prep.importEncounters(body.ids, session?.name));
        }
        if (req.method === 'GET') return sendJSON(res, 200, { encounters: await encounters.list() });
        if (req.method === 'PUT') {
          const body = JSON.parse(await readBody(req, 100_000));
          return sendJSON(res, 200, { encounter: await encounters.save(body, session?.name) });
        }
        if (req.method === 'DELETE' && id) return sendJSON(res, 200, await encounters.remove(id));
      } catch (e) { return sendJSON(res, e.code || 500, { error: String(e.message || e).slice(0, 200) }); }
    }
    if (parts[1] === 'notes') {
      try {
        if (req.method === 'GET') return sendJSON(res, 200, { notes: await writer.notesList() });
        if (req.method === 'PUT' && id) {
          const body = JSON.parse(await readBody(req));
          return sendJSON(res, 200, await writer.noteSave(id, { ...body, updatedBy: session?.name || body.updatedBy }));
        }
        if (req.method === 'DELETE' && id) return sendJSON(res, 200, await writer.noteDelete(id));
      } catch (e) { return sendJSON(res, e.code || 500, { error: String(e.message || e).slice(0, 200) }); }
    }
    if (parts[1] === 'sync') {
      if (req.method === 'GET') return sendJSON(res, 200, { mode, collections: Object.fromEntries(store.status) });
      if (req.method === 'POST') {
        let body = {}; try { body = JSON.parse(await readBody(req, 5000) || '{}'); } catch { /* défauts */ }
        const conf = cc();
        const target = body.collection || 'all';
        const jobs = [];
        if (target === 'all' || target === 'core') jobs.push(() => store.sync.tick({ configJournalName: ENV.configJournalName }));
        if (target === 'all' || target === 'packs') {
          if (conf.packs.rules) jobs.push(() => store.sync.pack(conf.packs.rules, 'JournalEntry'));
          if (conf.packs.adversaries) jobs.push(() => store.sync.pack(conf.packs.adversaries, 'Actor'));
        }
        // fire-and-forget séquencé — la réponse revient tout de suite
        (async () => { for (const j of jobs) { try { await j(); } catch (e) { console.error('[sync]', e.message); } } })();
        return sendJSON(res, 200, { ok: true, queued: jobs.length });
      }
    }
    if (parts[1] === 'bootstrap' && req.method === 'POST') {
      try {
        const existing = (store.get('journalsIndex') || []).find((j) => j.name === ENV.configJournalName);
        if (existing) return sendJSON(res, 200, { ok: true, existed: true });
        const { CAMPAIGN_DEFAULTS } = await import('./lib/config.mjs');
        await mcpCall('create_document', { type: 'JournalEntry', data: [{
          name: ENV.configJournalName, ownership: { default: 0 },
          flags: { holocron: { config: { ...CAMPAIGN_DEFAULTS, meta: { ...CAMPAIGN_DEFAULTS.meta, title: 'Ma campagne SWFFG' } } } },
          pages: [{ name: 'Config', type: 'text', text: { content: '<p>Configuration du Holocron (flags.holocron.config).</p>', format: 1 } }],
        }] });
        await store.sync.journalsIndex(); await store.sync.config(ENV.configJournalName);
        return sendJSON(res, 200, { ok: true });
      } catch (e) { return sendJSON(res, 500, { error: String(e.message || e).slice(0, 200) }); }
    }
    if (parts[1] === 'foundry') {
      const action = id;
      try {
        if (action === 'status' && req.method === 'GET') {
          const w = await mcpCall('get_world', {});
          return sendJSON(res, 200, { enabled: true, world: w?.world?.title || w?.world?.id || 'monde' });
        }
        if (action === 'roll' && req.method === 'POST') {
          const body = JSON.parse(await readBody(req, 20_000));
          await tools.postRoll({ player: session?.name || 'MJ', description: body.description, pool: body.pool, skillName: body.skillName });
          return sendJSON(res, 200, { ok: true });
        }
        if (action === 'handouts' && req.method === 'GET') return sendJSON(res, 200, { journals: await tools.listHandouts() });
        if (action === 'handout' && req.method === 'POST') {
          const body = JSON.parse(await readBody(req, 20_000));
          // handout multi-média ciblé {type, src|text, title, targets[]} (pont
          // module holocron.handout) — sinon compat : partage d'un journal par id.
          if (['chat', 'image', 'audio', 'video'].includes(body.type)) {
            await tools.handoutBridge({ type: body.type, src: body.src, text: body.text, title: body.title, targets: body.targets });
            return sendJSON(res, 200, { ok: true });
          }
          await tools.showHandout(body.id, body.name);
          return sendJSON(res, 200, { ok: true });
        }
        if (action === 'show-image' && req.method === 'POST') {
          const body = JSON.parse(await readBody(req, 5000));
          await tools.showImage({ src: body.src, title: body.title });
          return sendJSON(res, 200, { ok: true });
        }
        if (action === 'playlists' && req.method === 'GET') return sendJSON(res, 200, { playlists: await tools.listPlaylists() });
        // 🎵 pont son par ChatMessage (module) : lecture/arrêt fiable via playAll/stopAll
        if (action === 'sound' && req.method === 'POST') {
          const body = JSON.parse(await readBody(req, 5000));
          await tools.soundBridge({ playlist: body.playlist, sound: body.sound, action: body.action });
          return sendJSON(res, 200, { ok: true });
        }
        if (action === 'ambiance' && req.method === 'POST') {
          const body = JSON.parse(await readBody(req));
          await tools.setAmbiance(body.id, body.action, body.exclusive);
          return sendJSON(res, 200, { ok: true });
        }
        if (action === 'combat' && req.method === 'GET') return sendJSON(res, 200, await tools.combatState());
        if (action === 'combat-scene' && req.method === 'POST') {
          const body = JSON.parse(await readBody(req, 50_000));
          const combatants = (Array.isArray(body.combatants) ? body.combatants : [])
            .map((c) => ({ name: String(c.name || '').slice(0, 80), count: Math.max(1, Math.min(12, +c.count || 1)) }))
            .filter((c) => c.name).slice(0, 20);
          if (!combatants.length) return sendJSON(res, 400, { error: 'aucun combattant' });
          const out = await tools.createCombatScene(
            { title: body.title, map: body.map, combatants }, { store, config: cc });
          return sendJSON(res, 200, out);
        }
        if (action === 'dash' && req.method === 'GET') return sendJSON(res, 200, await dashPayload());
        if (action === 'ship') {
          if (req.method === 'GET') return sendJSON(res, 200, { ship: await shipSvc().applyShip('get') });
          if (req.method === 'POST') {
            const body = JSON.parse(await readBody(req));
            const act = String(body.action || '');
            if (!['apply', 'refuel', 'fuel', 'repair', 'set'].includes(act)) return sendJSON(res, 400, { error: 'action non autorisée' });
            const ship = await shipSvc().applyShip(act, { trip: body.trip, label: body.label, ship: body.ship }, session?.name || 'MJ');
            return sendJSON(res, 200, { ship });
          }
        }
        return sendJSON(res, 404, { error: 'action foundry inconnue' });
      } catch (e) { return sendJSON(res, 502, { error: `pont Foundry : ${String(e.message || e).slice(0, 300)}` }); }
    }
    return sendJSON(res, 404, { error: 'route MJ inconnue' });
  }

  return sendJSON(res, 404, { error: 'route inconnue' });
}

/* ================================================================== serveur == */
const serveOverlay = makeStatic(join(ENV.dataDir, 'overlay'));
const server = createServer(async (req, res) => {
  try {
    const urlPath = req.url || '/';
    if (urlPath.startsWith('/api/')) return await handleApi(req, res, urlPath);
    // overlay : fichiers propres à l'instance (spend-help, compendium traduits…)
    if (urlPath.startsWith('/overlay/')) return await serveOverlay(req, res, urlPath.slice('/overlay'.length));
    return await serveStatic(req, res, urlPath);
  } catch (e) {
    console.error('[holocron]', e);
    try { sendJSON(res, 500, { error: 'erreur interne' }); } catch { /* déjà répondu */ }
  }
});

await mkdir(ENV.dataDir, { recursive: true });
const restored = await store.boot();
console.log(`[holocron] cache disque : ${restored} collections restaurées`);

server.listen(ENV.port, () => {
  console.log(`[holocron] en écoute :${ENV.port} · connecteur=${mode} · auth=${authEnabled() ? 'Foundry' : 'clés seules'}`);
});

if (mode !== 'none') {
  store.startLoop({ configJournalName: ENV.configJournalName }, ENV.syncIntervalS);
  // pack RÈGLES en arrière-plan après le tick initial (petit, sert la catégorie
  // « Règles du jeu » visible des joueurs). Le pack ADVERSAIRES (lourd, MJ only)
  // est en LAZY-LOAD : synchronisé à la 1re ouverture du bestiaire, pas au boot.
  setTimeout(async () => {
    const conf = cc();
    try { if (conf.packs.rules) await store.sync.pack(conf.packs.rules, 'JournalEntry'); } catch (e) { console.error('[sync] rules:', e.message); }
  }, 15_000).unref?.();
}
