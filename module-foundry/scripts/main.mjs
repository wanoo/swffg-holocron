/** SWFFG Holocron — entry point: settings, API, scene buttons, astronav ↔ ship bridge. */
import { MOD, t, applyTrip, shipJournal, readShip, setShipWorld, astronavApi, favoriteWorlds } from "./util.mjs";
import { installHolocron, pushSettingsToConfig } from "./setup.mjs";
import { convertMejToCC } from "./convert-mej.mjs";
import { convertCcNative, convertNotesToCC, mirrorPcsToCC } from "./convert-cc-native.mjs";
import { registerHolocronWidgets } from "./widgets/register.mjs";
import { HolocronApp } from "./deck.mjs";
import { openToolbox, TOOLS } from "./gm-tools.mjs";

/** Menu de réglage : (ré)installe la structure Holocron (dossiers, règles, rangement). */
class InstallMenu extends foundry.applications.api.ApplicationV2 {
  async render() { await installHolocron(); return this; }
}
/** Menu de réglage : convertit les fiches MEJ du monde en fiches Campaign Codex. */
class ConvertMenu extends foundry.applications.api.ApplicationV2 {
  async render() { await convertMejToCC(); return this; }
}
/** Menu de réglage : promeut les notes des joueurs en fiches Campaign Codex et
 * crée les fiches CC miroir des PJ. Idempotent — relançable à volonté. */
class CcNativeMenu extends foundry.applications.api.ApplicationV2 {
  async render() { await convertCcNative(); return this; }
}

/** Dernier coût d'astrogation calculé par l'astronav (hook swffgAstronav.cost). */
let LAST_COST = null;
/** MJ dont le navigateur exécute CE module (annoncés sur le socket au chargement). Le compte du
 * connecteur (bot MCP) est souvent le « MJ actif » de Foundry mais n'exécute jamais de module :
 * s'en remettre à lui rendrait muets les ponts son / handout / voyage. */
const LIVE_GMS = new Set();
/** Un SEUL MJ applique voyages et ponts (pas de double déduction à plusieurs MJ) : le premier, par
 * id, des MJ connectés dont le module tourne. */
const isTripApplier = () => {
  if (!game.user.isGM) return false;
  const live = game.users.filter((u) => u.isGM && u.active && (u.id === game.user.id || LIVE_GMS.has(u.id))).map((u) => u.id).sort();
  return live[0] === game.user.id;
};
/** Les ponts web → Foundry n'obéissent qu'aux messages postés par un MJ (le connecteur en est un). */
const fromGM = (msg) => Boolean(msg.author?.isGM);

Hooks.once("init", () => {
  const S = (key, def, extra = {}) => game.settings.register(MOD, key, {
    name: `SWH.settings.${key}.name`, hint: `SWH.settings.${key}.hint`,
    scope: "world", config: true, type: String, default: def, ...extra,
  });
  S("shipJournal", "🚀 Vaisseau du groupe");
  S("codexJournal", "🖥️ Codex du groupe");
  S("holonetJournal", "📡 HoloNet — Actualités");
  // journal de configuration de l'app web (flags.holocron.config) — doit
  // correspondre à CONFIG_JOURNAL_NAME côté Archive Holocron.
  S("configJournal", "⚙️ Holocron Config");
  S("critTableCharacter", "🩸 Blessures critiques (d100)");
  S("critTableVehicle", "🔥 Avaries critiques — véhicules (d100)");
  S("shopPacks", "world.oggdudeweapons, world.oggdudearmor, world.oggdudegear");
  // dossier SYSTÈME (journaux techniques rangés là) : nom OU uuid « Folder.<id> ».
  S("systemFolder", "🛠️ Holocron — Système");
  // Champs de la config web PILOTÉS par les options du module (appliqués à la
  // volée + à chaque installation) : compendiums, bible MJ, notes du vaisseau.
  const SC = (key, def) => S(key, def, { onChange: () => { if (game.user.isGM) pushSettingsToConfig().catch((e) => console.warn("swffg-holocron | config", e)); } });
  SC("rulesPack", "");                             // vide : auto-détection (pack « règles »)
  SC("adversariesPack", "world.star-wars-adversaries");
  SC("gmBibleFolder", "🎲 MJ — Bible de campagne");
  SC("shipNotesPage", "");                         // "<jid>:<pid>" OU uuid JournalEntry.….JournalEntryPage.…
  // Calendrier galactique Mini Calendar (« Grande ReSynchronisation », an 0 = 35 BBY) :
  // année calendrier N = (N − epochBBY) → BBY si négatif, ABY sinon.
  SC("calendarEpochBBY", "35");
  // Répertoires clés de la campagne (nom OU uuid « Folder.<id> ») — créés/adoptés
  // à l'installation (menu « Installer / réinstaller » ou mise à jour du module).
  S("folderActes", "🎬 Campagne — Actes");
  S("folderOrgs", "🏛️ Organisations");
  S("folderPnj", "🎭 Personnages rencontrés");
  S("folderNotes", "📓 Notes des joueurs");
  S("folderRules", "📖 Règles & Références (FR)");
  S("folderEvents", "📅 Événements");
  S("folderQuests", "🎯 Quêtes");
  SC("folderPcs", "👥 Personnages joueurs");
  SC("folderNpcs", "🎭 PNJ de campagne");
  // marqueur d'installation auto : structure Holocron, une fois PAR VERSION du
  // module (l'install est idempotente, chaque mise à jour rejoue les compléments).
  game.settings.register(MOD, "installedVersion", { scope: "world", config: false, type: String, default: "" });
  game.settings.registerMenu(MOD, "installMenu", {
    name: "SWH.settings.installMenu.name", label: "SWH.settings.installMenu.label",
    hint: "SWH.settings.installMenu.hint", icon: "fa-solid fa-boxes-packing", type: InstallMenu, restricted: true,
  });
  game.settings.registerMenu(MOD, "convertMenu", {
    name: "SWH.settings.convertMenu.name", label: "SWH.settings.convertMenu.label",
    hint: "SWH.settings.convertMenu.hint", icon: "fa-solid fa-arrows-rotate", type: ConvertMenu, restricted: true,
  });
  game.settings.registerMenu(MOD, "ccNativeMenu", {
    name: "SWH.settings.ccNativeMenu.name", label: "SWH.settings.ccNativeMenu.label",
    hint: "SWH.settings.ccNativeMenu.hint", icon: "fa-solid fa-id-card", type: CcNativeMenu, restricted: true,
  });

  game.modules.get(MOD).api = {
    open: () => new HolocronApp().render(true),
    toolbox: openToolbox,
    tools: TOOLS,
    applyTrip,
    setShipWorld,
    ship: async () => readShip(await shipJournal()),
    favorites: favoriteWorlds,
    importAtlas: () => astronavApi()?.importToWorld?.({ confirm: true }),
    install: installHolocron,
    convertMej: convertMejToCC,
    convertCcNative,          // notes joueurs → fiches CC + fiches CC miroir des PJ
    convertNotes: convertNotesToCC,
    mirrorPcs: mirrorPcsToCC,
    lastCost: () => LAST_COST,
    HolocronApp,
  };
});

/* Scene controls: Holocron for everyone, GM toolbox for the GM. */
Hooks.on("getSceneControlButtons", (controls) => {
  const tools = controls.tokens?.tools ?? controls.find?.((c) => c.name === "token")?.tools;
  if (!tools) return;
  const add = (name, title, icon, fn, order) => {
    const btn = { name, title, icon, button: true, visible: true, onChange: fn, onClick: fn };
    Array.isArray(tools) ? tools.push(btn) : (tools[name] = { ...btn, order });
  };
  add("holocron", "SWH.deck.title", "fa-solid fa-satellite-dish", () => new HolocronApp().render(true), 97);
  if (game.user.isGM) add("holotoolbox", "SWH.toolbox.title", "fa-solid fa-toolbox", () => openToolbox(), 98);
});

/* Astronav → Holocron : mémorise le dernier coût calculé (« appliquer le trajet » du deck). */
Hooks.on("swffgAstronav.cost", (cost) => {
  LAST_COST = cost || null;
  foundry.applications.instances.get("swffg-holocron-app")?.render();
});

/* Réception d'un voyage : l'astronav signale un jet d'Astrogation RÉUSSI (hook swffgAstronav.arrived,
   il a déjà déplacé son marqueur) ; ici on déduit flags.holocron.ship + met à jour le journal. */
Hooks.on("swffgAstronav.arrived", async ({ from = "", to } = {}) => {
  if (!to || !isTripApplier()) return;
  try {
    // coût calculé pour CE trajet s'il correspond, sinon simple déplacement (déduction nulle)
    const c = (LAST_COST && LAST_COST.to === to) ? LAST_COST : { days: 0, fuel: 0, usure: 0 };
    await applyTrip({ days: c.days || 0, fuel: c.fuel || 0, usure: c.usure || 0, from, to });
  } catch (e) { console.warn("swffg-holocron | application du voyage", e); }
});

/* Pont web → joueurs : l'app Holocron poste un ChatMessage flaggé holocron.showImage
   (POST /api/gm/foundry/show-image). Le MJ « actif » ouvre un ImagePopout PARTAGÉ à
   tous les clients (shareImage) puis supprime la requête — même pont que les jets. */
Hooks.on("createChatMessage", async (msg) => {
  const req = msg.flags?.holocron?.showImage;
  if (!req?.src || !fromGM(msg) || !isTripApplier()) return;
  try {
    const popout = new foundry.applications.apps.ImagePopout({ src: req.src, window: { title: req.title || "Holocron" }, shareable: true });
    await popout.render(true);
    await popout.shareImage();
  } catch (e) { console.warn("swffg-holocron | show-image", e); }
  finally { await msg.delete().catch(() => {}); }
});

/* Pont web → son : l'Archive Holocron poste un ChatMessage flaggé holocron.sound
   { action: "play"|"stop", playlist, sound? } (POST /api/gm/foundry/sound). Le MJ
   « actif » joue/arrête la playlist (ou la piste précise) avec le VRAI moteur
   Foundry (playAll/stopAll — un modify_document `playing` ne déclenche pas la
   lecture selon le mode de la playlist), puis supprime la requête. */
Hooks.on("createChatMessage", async (msg) => {
  const req = msg.flags?.holocron?.sound;
  if (!req?.playlist || !fromGM(msg) || !isTripApplier()) return;
  try {
    const pl = game.playlists.getName(req.playlist) ?? game.playlists.get(req.playlist);
    if (!pl) { console.warn(`swffg-holocron | playlist introuvable : ${req.playlist}`); return; }
    if (req.action === "stop") await pl.stopAll();
    else if (req.sound) {
      const s = pl.sounds.getName(req.sound) ?? pl.sounds.get(req.sound);
      if (s) await pl.playSound(s); else await pl.playAll();
    } else await pl.playAll();
  } catch (e) { console.warn("swffg-holocron | sound", e); }
  finally { await msg.delete().catch(() => {}); }
});

/* Pont web → handouts audio/vidéo CIBLÉS : les images passent par l'outil natif
   share_image du connecteur et le chat par un vrai ChatMessage (whisper) — le
   module ne reste nécessaire QUE pour l'audio et la vidéo, sans outil natif.
   L'Archive poste un ChatMessage-requête flaggé holocron.handout
   { type: "audio"|"video", src, title, targets?: [userIds] } ; le MJ « actif »
   le diffuse sur le socket du module aux clients visés (targets vide = tous),
   se rend le handout localement s'il est visé, puis supprime la requête. */
const HANDOUT_CHANNEL = `module.${MOD}`;
const handoutForMe = (targets) => !targets?.length || targets.includes(game.user.id);

/** Rendu LOCAL d'un handout audio/vidéo (chaque client visé, MJ compris). */
async function renderHandout({ type, src, title }) {
  if (typeof src !== "string" || !src) return;
  const esc = foundry.utils?.escapeHTML ?? ((s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])));
  const name = String(title || "Holocron").slice(0, 120);
  try {
    if (type === "video") {
      const content = `<video src="${esc(src)}" controls autoplay style="max-width:100%;display:block;margin:auto"></video>`;
      const D2 = foundry.applications.api.DialogV2;
      new D2({
        window: { title: `🎬 ${name}` },
        content,
        position: { width: 640 },
        buttons: [{ action: "close", label: t("common.close"), default: true }],
      }).render(true);
    } else if (type === "audio") {
      const AH = foundry.audio?.AudioHelper ?? globalThis.AudioHelper; // v13 namespacé / v12
      await AH.play({ src, volume: 0.8, loop: false }, false); // LOCAL — jamais broadcast
      ui.notifications.info(`🎵 ${name}`);
    }
  } catch (e) { console.warn("swffg-holocron | handout", e); }
}

Hooks.on("createChatMessage", async (msg) => {
  const req = msg.flags?.holocron?.handout;
  if (!req || !["audio", "video"].includes(req.type) || !fromGM(msg) || !isTripApplier()) return;
  try {
    const targets = (Array.isArray(req.targets) ? req.targets : []).filter((id) => game.users.get(id));
    const payload = { action: "handout", type: req.type, src: String(req.src || ""), title: String(req.title || ""), targets };
    game.socket.emit(HANDOUT_CHANNEL, payload);
    // le socket ne revient jamais à l'émetteur : rendu local si le MJ est visé,
    // sinon petite confirmation « envoyé à … ».
    if (handoutForMe(targets)) await renderHandout(payload);
    else ui.notifications.info(t("handout.sentTo", { names: targets.map((id) => game.users.get(id)?.name).filter(Boolean).join(", ") }));
  } catch (e) { console.warn("swffg-holocron | handout", e); }
  finally { await msg.delete().catch(() => {}); }
});

/* Au chargement : widgets Campaign Codex + installation + POI « vous êtes ici ». */
Hooks.once("ready", async () => {
  // Réception des handouts audio/vidéo ciblés (chaque client, MJ ou joueur) :
  // on ne rend que si on est visé (targets vide = toute la table).
  game.socket.on(HANDOUT_CHANNEL, (data, senderId) => {
    const sender = game.users.get(senderId ?? data?.user);   // Foundry 14 transmet l'id de l'émetteur
    if (data?.action === "gm-here") {          // présence des MJ dont le module tourne (cf. isTripApplier)
      if (!sender?.isGM) return;
      LIVE_GMS.add(sender.id);
      if (data.ask && game.user.isGM) game.socket.emit(HANDOUT_CHANNEL, { action: "gm-here", user: game.user.id });
      return;
    }
    if (senderId && !sender?.isGM) return;     // un handout ne vient que d'un MJ
    if (data?.action !== "handout" || !["audio", "video"].includes(data.type)) return;
    if (!handoutForMe(Array.isArray(data.targets) ? data.targets : [])) return;
    renderHandout(data);
  });
  if (game.user.isGM) game.socket.emit(HANDOUT_CHANNEL, { action: "gm-here", ask: true, user: game.user.id });
  // Widgets CC embarqués (Resource Bar, Quest Graph, Ressources du vaisseau) —
  // enregistrés AVANT l'installation (qui pose le widget vaisseau sur la fiche).
  try { registerHolocronWidgets(); } catch (e) { console.warn("swffg-holocron | widgets", e); }
  // Installation auto de la structure Holocron (dossiers clés, import des règles
  // et événements canon, config complétée, rangement des journaux techniques).
  // Exécutée par TOUT client MJ navigateur, une fois par version — PAS par
  // isTripApplier() : le bot MCP (connecteur headless) est souvent l'activeGM
  // mais n'exécute jamais le code du module. Le marqueur est posé AVANT
  // l'installation (garde de réentrance entre clients MJ) et restauré en cas
  // d'échec pour retenter au prochain chargement.
  const version = game.modules.get(MOD)?.version || "";
  const installed = game.settings.get(MOD, "installedVersion");
  if (game.user.isGM && installed !== version) {
    await game.settings.set(MOD, "installedVersion", version);
    try {
      await installHolocron();
    } catch (e) {
      console.warn("swffg-holocron | installation auto", e);
      await game.settings.set(MOD, "installedVersion", installed).catch(() => {});
    }
  }
  // Marqueur « vous êtes ici » (un seul applicateur pour éviter les races).
  if (!isTripApplier()) return;
  try {
    if (!astronavApi()) return;
    const s = readShip(await shipJournal());
    if (s?.lastTo && !astronavApi()?.currentWorld?.()) await astronavApi()?.setCurrentWorld?.(s.lastTo);
  } catch (e) { console.warn("swffg-holocron | seed POI", e); }
});

/* Keep the Holocron fresh when the ship, codex, or position change (any client). */
for (const h of ["swffgHolocron.shipUpdated", "swffgHolocron.codexUpdated", "swffgHolocron.shipMoved"]) {
  Hooks.on(h, () => foundry.applications.instances.get("swffg-holocron-app")?.render());
}
Hooks.on("updateJournalEntry", (doc) => {
  const bound = [game.settings.get(MOD, "shipJournal"), game.settings.get(MOD, "codexJournal"), game.settings.get(MOD, "holonetJournal")];
  if (bound.includes(doc.name)) foundry.applications.instances.get("swffg-holocron-app")?.render();
});
