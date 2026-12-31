// write.mjs — l'éditeur web écrit DANS Foundry (SSOT). Remplace le store
// docs.json : chapitres bible, docs publics (notes joueurs, actes), notes MJ,
// configs. Concurrence : contrat 409 conservé via flags.holocron.rev.updatedAt
// (comparé au CACHE, patché à chaque écriture — le client Foundry ne voit pas
// ses propres writes, on ne re-lit jamais pour vérifier).
import { mcpCall } from './mcp.mjs';
import { mergeUiConfig } from './config.mjs';
import { resolveCategories } from './transform/categories.mjs';
import { stripActiveHtml } from './board.mjs';

/* --- Dossiers MJ : gabarit narratif d'une entité -----------------------------
 * Champs du dossier et leur borne. Miroir de l'affichage de fiche
 * (public/js/sheet.js, section « 🔒 Dossier MJ ») ET du panneau d'édition MJ. */
export const DOSSIER_FIELDS = {
  name: 120, role: 120, statut: 40, veut: 500, levier: 500,
  indices: 1000, attitude: 300, replique: 300, advId: 40,
};

/** Assainit un patch de dossier — PATCH PARTIEL : seules les clés PRÉSENTES sont
 * touchées, un champ envoyé vide est retiré, les clés inconnues sont ignorées. */
export function sanitizeDossier(patch, base = {}) {
  const out = { ...(base && typeof base === 'object' ? base : {}) };
  for (const [key, max] of Object.entries(DOSSIER_FIELDS)) {
    if (!patch || typeof patch !== 'object' || !(key in patch)) continue;
    const v = String(patch[key] ?? '').replace(/\r\n?/g, '\n').trim().slice(0, max);
    if (v) out[key] = v; else delete out[key];
  }
  return out;
}

export function createWriteService({ store, config, logger = console }) {
  const idx = () => store.get('journalsIndex') || [];
  const findByChapter = (chapId) => idx().find((j) => j.flags?.holocron?.gmChapter === chapId);
  const findById = (fid) => idx().find((j) => j._id === fid);

  async function writePage(jid, pageId, rawHtml, rev) {
    const html = stripActiveHtml(rawHtml);
    await mcpCall('modify_document', {
      type: 'JournalEntryPage', _id: pageId, parent_uuid: `JournalEntry.${jid}`,
      updates: [{ 'text.content': html }],
    });
    // Le contenu fait foi dans la PAGE (c'est elle que l'app édite et affiche).
    // Si le journal est une fiche Campaign Codex, on recopie ce contenu dans
    // `data.description` : c'est ce que la sheet CC affiche dans Foundry, donc le
    // MJ voit la note à jour dans sa fiche au lieu d'un panneau vide. Miroir à
    // sens unique — jamais l'inverse, la page reste la source.
    const updates = [{ 'flags.holocron.rev': rev }];
    const isCC = Boolean(store.get(`journal:${jid}`)?.flags?.['campaign-codex']?.type);
    if (isCC && (store.get(`journal:${jid}`)?.pages || []).length === 1) {
      updates.push({ 'flags.campaign-codex.data.description': html });
    }
    await mcpCall('modify_document', { type: 'JournalEntry', _id: jid, updates });
  }

  function patchCaches(jid, pageId, html, rev) {
    store.patch('journalsIndex', (items) => {
      const j = items.find((x) => x._id === jid);
      if (j) { j.flags = j.flags || {}; j.flags.holocron = { ...(j.flags.holocron || {}), rev }; }
    });
    store.patch(`journal:${jid}`, (doc) => {
      doc.flags = doc.flags || {}; doc.flags.holocron = { ...(doc.flags.holocron || {}), rev };
      const p = (doc.pages || []).find((x) => x._id === pageId);
      if (p) { p.text = p.text || {}; p.text.content = html; }
    });
  }

  // --- chapitres bible MJ (gm:<chapId>) -------------------------------------
  function gmList() {
    const cc = config();
    const folders = store.get('folders') || [];
    const bibleRoot = folders.find((f) => f.type === 'JournalEntry' && f.name === cc.gmBibleFolder)?._id;
    const subIds = new Set([bibleRoot, ...folders.filter((f) => f.folder === bibleRoot).map((f) => f._id)].filter(Boolean));
    const folderName = new Map(folders.map((f) => [f._id, f.name]));
    return idx()
      .filter((j) => j.flags?.holocron?.gmChapter || subIds.has(j.folder))
      .map((j) => ({
        id: j.flags?.holocron?.gmChapter || j._id,
        name: j.name,
        folder: j.folder,
        rubrique: j.folder === bibleRoot ? '' : (folderName.get(j.folder) || ''),
        updatedAt: j.flags?.holocron?.rev?.updatedAt || 0,
        order: j.sort || 0,
      }))
      .sort((a, b) => a.order - b.order);
  }

  function gmGet(chapId) {
    const entry = findByChapter(chapId) || findById(chapId);
    if (!entry) return null;
    const doc = store.get(`journal:${entry._id}`);
    if (!doc) return null;
    const page = (doc.pages || [])[0];
    return {
      id: chapId, name: doc.name,
      html: page?.text?.content || '',
      updatedAt: doc.flags?.holocron?.rev?.updatedAt || 0,
      updatedBy: doc.flags?.holocron?.rev?.updatedBy || '',
    };
  }

  async function gmSave(chapId, html, baseUpdatedAt, updatedBy) {
    const entry = findByChapter(chapId) || findById(chapId);
    if (!entry) throw Object.assign(new Error('chapitre inexistant'), { code: 404 });
    const current = gmGet(chapId);
    if (baseUpdatedAt != null && current && current.updatedAt && current.updatedAt !== baseUpdatedAt) {
      throw Object.assign(new Error('conflit'), { code: 409, current });
    }
    const doc = store.get(`journal:${entry._id}`) || await store.sync.journal(entry._id, entry.name);
    const pageId = doc?.pages?.[0]?._id;
    if (!pageId) throw Object.assign(new Error('page introuvable'), { code: 500 });
    const rev = { updatedAt: Date.now(), updatedBy: String(updatedBy || 'MJ').slice(0, 80) };
    await writePage(entry._id, pageId, html, rev);
    patchCaches(entry._id, pageId, html, rev);
    return { ok: true, id: chapId, updatedAt: rev.updatedAt };
  }

  // --- docs publics : <journalId>:<pageId> (notes joueurs, actes) ------------
  // L'id logique préserve les ancres legacy (flags.holocron.legacyId).
  function resolvePublicDoc(docId) {
    const [jid, pid] = String(docId).split(':');
    const cc = config();
    // Exception : la page « notes du vaisseau » (config.journals.shipNotes) est éditable
    // où que vive son journal — l'ownership Foundry reste vérifié par la route (canEdit).
    if (docId && docId === cc.journals.shipNotes) {
      const doc = store.get(`journal:${jid}`);
      if (!doc) return null;
      const page = pid ? (doc.pages || []).find((p) => p._id === pid) : (doc.pages || [])[0];
      return { entry: doc, doc, page };
    }
    const entry = idx().find((j) => j._id === jid || j.flags?.holocron?.legacyId === jid);
    if (!entry) return null;
    // Étanchéité : SEULES les catégories déclarées `editable` sont modifiables par
    // l'app (jamais la bible MJ). Vaut pour les catégories par dossier comme par
    // tag / type CC — c'est la même liste de catégories qui fait foi partout.
    const editable = resolveCategories({ config: cc, folders: store.get('folders') })
      .filter((c) => c.editable);
    if (!editable.some((c) => c.match(entry))) return null;
    const doc = store.get(`journal:${entry._id}`);
    const page = pid ? (doc?.pages || []).find((p) => p._id === pid) : (doc?.pages || [])[0];
    return { entry, doc, page };
  }

  function publicGet(docId) {
    const r = resolvePublicDoc(docId);
    if (!r || !r.doc) return null;
    return {
      id: docId,
      html: r.page?.text?.content || '',
      name: r.page?.name || r.doc.name,
      updatedAt: r.doc.flags?.holocron?.rev?.updatedAt || 0,
      updatedBy: r.doc.flags?.holocron?.rev?.updatedBy || '',
      ownership: r.entry.ownership || {},
    };
  }

  async function publicSave(docId, html, baseUpdatedAt, updatedBy) {
    const r = resolvePublicDoc(docId);
    if (!r || !r.doc || !r.page) throw Object.assign(new Error('document non éditable'), { code: 404 });
    const cur = publicGet(docId);
    if (baseUpdatedAt != null && cur.updatedAt && cur.updatedAt !== baseUpdatedAt) {
      throw Object.assign(new Error('conflit'), { code: 409, current: cur });
    }
    const rev = { updatedAt: Date.now(), updatedBy: String(updatedBy || 'joueur').slice(0, 80) };
    await writePage(r.entry._id, r.page._id, html, rev);
    patchCaches(r.entry._id, r.page._id, html, rev);
    return { ok: true, id: docId, updatedAt: rev.updatedAt };
  }

  // --- notes MJ : journal dédié, une page par note ---------------------------
  async function notesJournal() {
    const cc = config();
    const name = cc.journals.gmNotes;
    let entry = idx().find((j) => j.name === name);
    if (!entry) {
      await mcpCall('create_document', { type: 'JournalEntry', data: [{
        name, ownership: { default: 0 }, flags: { holocron: { gmNotesStore: true } }, pages: [],
      }] });
      await store.sync.journalsIndex();
      entry = idx().find((j) => j.name === name);
      if (!entry) throw new Error('journal notes MJ introuvable');
    }
    const doc = store.get(`journal:${entry._id}`) || await store.sync.journal(entry._id, entry.name);
    return { entry, doc };
  }

  async function notesList() {
    const { doc } = await notesJournal();
    return (doc?.pages || []).map((p) => ({
      id: p._id,
      html: p.text?.content || '',
      ...(p.flags?.holocron?.note || {}),
    }));
  }

  async function noteSave(id, { html, targetType, targetRef, targetLabel, updatedBy }) {
    const { entry, doc } = await notesJournal();
    const meta = { id, targetType: targetType || 'global', targetRef: targetRef || '', targetLabel: targetLabel || '', updatedAt: Date.now(), updatedBy: String(updatedBy || 'MJ').slice(0, 80) };
    const existing = (doc?.pages || []).find((p) => p._id === id || p.flags?.holocron?.note?.id === id);
    if (existing) {
      await mcpCall('modify_document', {
        type: 'JournalEntryPage', _id: existing._id, parent_uuid: `JournalEntry.${entry._id}`,
        updates: [{ 'text.content': html, 'flags.holocron.note': meta }],
      });
    } else {
      await mcpCall('create_document', {
        type: 'JournalEntryPage', parent_uuid: `JournalEntry.${entry._id}`,
        data: [{ name: (targetLabel || 'note').slice(0, 60) || 'note', type: 'text',
                 text: { content: html, format: 1 }, flags: { holocron: { note: meta } } }],
      });
    }
    await store.sync.journal(entry._id, entry.name);
    return { ok: true, id, updatedAt: meta.updatedAt };
  }

  async function noteDelete(id) {
    const { entry, doc } = await notesJournal();
    const page = (doc?.pages || []).find((p) => p._id === id || p.flags?.holocron?.note?.id === id);
    if (page) {
      await mcpCall('delete_document', { type: 'JournalEntryPage', parent_uuid: `JournalEntry.${entry._id}`, ids: [page._id] });
      await store.sync.journal(entry._id, entry.name);
    }
    return { ok: true };
  }

  // --- configs MJ (gm:cfg:<name>) → flags.holocron.config.cfg.<name> ----------
  async function cfgSave(name, value) {
    const cc = config();
    const entry = idx().find((j) => j.name === (process.env.CONFIG_JOURNAL_NAME || '⚙️ Holocron Config'));
    if (!entry) throw Object.assign(new Error('journal ⚙️ Holocron Config absent — POST /api/gm/bootstrap'), { code: 404 });
    await mcpCall('modify_document', {
      type: 'JournalEntry', _id: entry._id,
      updates: [{ [`flags.holocron.config.cfg.${name}`]: value }],
    });
    store.patch('config', (cfg) => { cfg.cfg = cfg.cfg || {}; cfg.cfg[name] = value; });
    return { ok: true };
  }

  // --- Personnalisation de monde (flags.holocron.config.ui) -------------------
  // PUT /api/gm/config/ui : patch PARTIEL fusionné/assaini (mergeUiConfig) puis
  // écrit sous la seule clé `ui` du flag config (fusion Foundry par chemin —
  // jamais un remplacement du reste de la config). Write-through sur la
  // collection `config` du store, comme cfgSave (pas de re-lecture : le client
  // Foundry ne voit pas ses propres writes).
  async function uiSave(patch) {
    const entry = idx().find((j) => j.name === (process.env.CONFIG_JOURNAL_NAME || '⚙️ Holocron Config'));
    if (!entry) throw Object.assign(new Error('journal ⚙️ Holocron Config absent — POST /api/gm/bootstrap'), { code: 404 });
    const ui = mergeUiConfig((store.get('config') || {}).ui, patch);
    await mcpCall('modify_document', {
      type: 'JournalEntry', _id: entry._id,
      updates: [{ 'flags.holocron.config.ui': ui }],
    });
    store.patch('config', (cfg) => { cfg.ui = ui; });
    return { ok: true, ui };
  }

  // --- Dossiers MJ (fiche narrative par entité, affichée sur les fiches) ------
  // Journal dédié (config.journals.dossiers), flags.holocron.dossiers =
  // { entityId: { role, statut, veut, levier, indices, attitude, replique, advId } }.
  // Éditable dans Foundry ou par un assistant IA (MCP) — l'Holocron ne fait que lire.
  function dossiers() {
    const name = config().journals.dossiers;
    const entry = idx().find((j) => j.name === name);
    return entry?.flags?.holocron?.dossiers || {};
  }

  /** Le journal porteur, créé au premier ÉCRIT (jamais sur une lecture). */
  async function dossiersJournal() {
    const name = config().journals.dossiers;
    let entry = idx().find((j) => j.name === name);
    if (!entry) {
      const sysF = (store.get('folders') || []).find((f) => f.type === 'JournalEntry' && f.name === '🛠️ Holocron — Système');
      await mcpCall('create_document', { type: 'JournalEntry', data: [{
        name, ownership: { default: 0 }, ...(sysF ? { folder: sysF._id } : {}),
        flags: { holocron: { dossiers: {} } },
        pages: [{ name: 'Dossiers MJ', type: 'text', text: {
          content: '<p>Dossiers MJ narratifs du Holocron (flags.holocron.dossiers).</p>', format: 1 } }],
      }] });
      await store.sync.journalsIndex();
      entry = idx().find((j) => j.name === name);
      if (!entry) throw new Error('journal des dossiers MJ introuvable après création');
    }
    return entry;
  }

  /**
   * Écrit LE dossier d'une entité (patch PARTIEL fusionné). L'app n'envoie que
   * les champs de son formulaire : rien de ce que le MJ (ou un assistant MCP) a
   * écrit ailleurs dans le flag n'est touché — la fusion Foundry se fait par
   * chemin `flags.holocron.dossiers.<entityId>`.
   */
  async function dossierSave(entityId, patch) {
    const id = String(entityId || '').trim().slice(0, 40);
    if (!id || !/^[A-Za-z0-9._-]+$/.test(id)) throw Object.assign(new Error('entité invalide'), { code: 400 });
    const entry = await dossiersJournal();
    const all = entry.flags?.holocron?.dossiers || {};
    const clean = sanitizeDossier(patch, all[id] || {});
    await mcpCall('modify_document', { type: 'JournalEntry', _id: entry._id,
      updates: [{ [`flags.holocron.dossiers.${id}`]: clean }] });
    const next = { ...all, [id]: clean };
    store.patch('journalsIndex', (items) => {
      const j = items.find((x) => x._id === entry._id);
      if (j) { j.flags = j.flags || {}; j.flags.holocron = { ...(j.flags.holocron || {}), dossiers: next }; }
    });
    store.patch(`journal:${entry._id}`, (doc) => {
      doc.flags = doc.flags || {}; doc.flags.holocron = { ...(doc.flags.holocron || {}), dossiers: next };
    });
    return { ok: true, id, dossier: clean };
  }

  /**
   * AMORCE : pré-remplit `role`/`statut` des fiches Campaign Codex qui portent
   * déjà `flags.holocron.statut` (posé par la conversion MEJ→CC). Strictement
   * ADDITIF — une entité déjà dossierée n'est pas retouchée, un champ déjà
   * rempli n'est jamais écrasé. `dryRun` rend l'aperçu sans rien écrire.
   */
  async function dossiersSeed({ dryRun = false } = {}) {
    const STATUT_ROLE = { allie: 'Allié', ennemi: 'Ennemi', mentor: 'Mentor', contact: 'Contact', neutre: 'Neutre' };
    const cur = dossiers();
    const seeded = [];
    for (const e of idx()) {
      if (e.flags?.['swffg-astronavigation']) continue;
      if (String(e.flags?.['campaign-codex']?.type || '') !== 'npc') continue;
      const statut = String(e.flags?.holocron?.statut || '');
      if (!statut) continue;
      const id = e.flags?.holocron?.legacyId || e._id;
      const base = cur[id] || {};
      if (base.role && base.statut) continue; // déjà renseigné à la main : on passe
      seeded.push({ id, name: e.name, statut, role: base.role || STATUT_ROLE[statut] || '' });
    }
    if (dryRun) return { seeded, written: 0, dryRun: true };
    let written = 0;
    for (const s of seeded) {
      await dossierSave(s.id, { name: s.name, statut: s.statut, ...(s.role ? { role: s.role } : {}) });
      written++;
    }
    return { seeded, written, dryRun: false };
  }

  /** Registre des personnages (`config.registry`) — voir transform/registry.mjs. */
  async function registrySave(registry) {
    const entry = idx().find((j) => j.name === (process.env.CONFIG_JOURNAL_NAME || '⚙️ Holocron Config'));
    if (!entry) throw Object.assign(new Error('journal ⚙️ Holocron Config absent — POST /api/gm/bootstrap'), { code: 404 });
    const clean = Array.isArray(registry) ? registry : [];
    // écriture en DEUX TEMPS comme le board : le merge Foundry par chemin ne
    // retirerait jamais une entrée supprimée d'une liste remplacée en place.
    await mcpCall('modify_document', { type: 'JournalEntry', _id: entry._id,
      updates: [{ 'flags.holocron.config.-=registry': null }] });
    await mcpCall('modify_document', { type: 'JournalEntry', _id: entry._id,
      updates: [{ 'flags.holocron.config.registry': clean }] });
    store.patch('config', (cfg) => { cfg.registry = clean; });
    return { ok: true, count: clean.length };
  }

  // --- Backrefs « Mentionné dans (MJ) » : index inverse CALCULÉ (SSOT Foundry).
  // Pour chaque entité du registre (config.registry), la liste des chapitres
  // bible dont le texte mentionne une de ses formes. Cache par révision.
  let backrefsCache = null;
  function backrefs() {
    const chapters = gmList();
    const key = chapters.map((c) => `${c.id}:${c.updatedAt}`).join('|');
    if (backrefsCache?.key === key) return backrefsCache.map;
    const registry = (config().registry || []).filter((e) => e?.id && Array.isArray(e.forms) && e.forms.length);
    const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const matchers = registry.map((e) => ({
      id: e.id,
      re: new RegExp(`(^|[^\\p{L}])(${e.forms.map((f) => esc(String(f).toLowerCase())).join('|')})([^\\p{L}]|$)`, 'u'),
    }));
    const map = {};
    for (const c of chapters) {
      const doc = gmGet(c.id);
      if (!doc?.html) continue;
      const text = ' ' + doc.html.replace(/<[^>]+>/g, ' ').toLowerCase() + ' ';
      for (const m of matchers) {
        if (m.re.test(text)) (map[m.id] = map[m.id] || []).push({ id: c.id, name: c.name });
      }
    }
    backrefsCache = { key, map };
    return map;
  }

  return { gmList, gmGet, gmSave, publicGet, publicSave, notesList, noteSave, noteDelete,
    cfgSave, uiSave, dossiers, dossierSave, dossiersSeed, registrySave, backrefs };
}

/* ----------------------------------------------------------------------------
 * Bibliothèque de rencontres — journal dédié, flags.holocron.encounters :
 * [{ id, title, map, note, groups:[{name, rows:[{name,count,w,s,soak,attack,key}]}],
 *    updatedAt, updatedBy }]. Éditée par le créateur de combats du Holocron ET
 * manipulable par un assistant IA via MCP (même flag).
 * -------------------------------------------------------------------------- */
export function createEncounterService({ store, config }) {
  const idx = () => store.get('journalsIndex') || [];

  async function library() {
    const name = config().journals.encounters;
    let entry = idx().find((j) => j.name === name);
    if (!entry) {
      await mcpCall('create_document', { type: 'JournalEntry', data: [{
        name, ownership: { default: 0 },
        flags: { holocron: { encounters: [] } },
        pages: [{ name: 'Rencontres', type: 'text', text: {
          content: '<p>Bibliothèque des rencontres du Holocron (flags.holocron.encounters).</p>', format: 1 } }],
      }] });
      await store.sync.journalsIndex();
      entry = idx().find((j) => j.name === name);
      if (!entry) throw new Error('bibliothèque de rencontres introuvable');
    }
    return entry;
  }

  async function list() {
    const entry = await library();
    return entry.flags?.holocron?.encounters || [];
  }

  async function save(enc, updatedBy) {
    const entry = await library();
    const all = [...(entry.flags?.holocron?.encounters || [])];
    const clean = {
      id: String(enc.id || `enc-${Math.random().toString(36).slice(2, 10)}`),
      title: String(enc.title || 'Rencontre').slice(0, 120),
      map: String(enc.map || '').slice(0, 200),
      note: String(enc.note || '').slice(0, 500),
      groups: (Array.isArray(enc.groups) ? enc.groups : []).slice(0, 10).map((g) => ({
        name: String(g.name || '').slice(0, 80),
        rows: (Array.isArray(g.rows) ? g.rows : []).slice(0, 20).map((r) => ({
          name: String(r.name || '').slice(0, 80),
          count: Math.max(1, Math.min(12, +r.count || 1)),
          w: Math.max(0, +r.w || 0), s: Math.max(0, +r.s || 0),
          soak: String(r.soak || '').slice(0, 40),
          attack: String(r.attack || '').slice(0, 120),
          key: String(r.key || '').slice(0, 120),
        })),
      })),
      updatedAt: Date.now(),
      updatedBy: String(updatedBy || 'MJ').slice(0, 80),
    };
    const i = all.findIndex((e) => e.id === clean.id);
    if (i >= 0) all[i] = clean; else all.push(clean);
    await mcpCall('modify_document', { type: 'JournalEntry', _id: entry._id,
      updates: [{ 'flags.holocron.encounters': all }] });
    store.patch('journalsIndex', (items) => {
      const j = items.find((x) => x._id === entry._id);
      if (j) { j.flags = j.flags || {}; j.flags.holocron = { ...(j.flags.holocron || {}), encounters: all }; }
    });
    return clean;
  }

  async function remove(id) {
    const entry = await library();
    const all = (entry.flags?.holocron?.encounters || []).filter((e) => e.id !== id);
    await mcpCall('modify_document', { type: 'JournalEntry', _id: entry._id,
      updates: [{ 'flags.holocron.encounters': all }] });
    store.patch('journalsIndex', (items) => {
      const j = items.find((x) => x._id === entry._id);
      if (j) { j.flags = j.flags || {}; j.flags.holocron = { ...(j.flags.holocron || {}), encounters: all }; }
    });
    return { ok: true };
  }

  return { list, save, remove };
}
