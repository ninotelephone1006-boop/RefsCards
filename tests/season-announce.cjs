// Annonce « Nouvelle saison » après une réinitialisation globale.
// Exécuter avec jsdom installé : node tests/season-announce.cjs
//
// - Au chargement qui suit une réinitialisation (sauvegarde avec resetGen ≥ 1
//   plus récente que la dernière annoncée sur cet appareil), le joueur voit
//   l'annonce animée : ♻️, « Tout le monde repart de zéro », ce qui est
//   conservé / remis à zéro, et le cadeau déjà crédité (resetGift Pack Ultra)
//   présenté en éventail avec son badge ×N. Une notification part dans la
//   cloche (et hors jeu, catégorie cadeaux).
// - Une seule fois par génération et par appareil (localStorage), même après
//   déconnexion / reconnexion ; une génération plus récente la ramène.
// - Sans cadeau (resetGift absent ou 0), l'annonce reste, la vitrine est
//   remplacée par une phrase sur le pack de début.
// - Jamais réinitialisé (resetGen 0) : aucune annonce.
// - Prioritaire : l'annonce des nouvelles cartes attend sa fermeture.
const { JSDOM } = require('jsdom');
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SEEN_KEY = 'refs-cards:season-seen:me';
const CATALOG_KEY = 'refs-cards:catalog-seen';

function makeStore(save) {
  return {
    playerSaves: { me: save },
    playerProfiles: { me: { pseudo: 'Joueur', avatar: '', friendCode: 'REFS-ABC123', coins: 0, totalCards: 0, uniqueCards: 0, bestRarity: null, collection: [], friends: [] } },
    friendCodes: { 'REFS-ABC123': { uid: 'me' } },
    friendRequests: {}, marketListings: {}, marketOffers: {}, coinGifts: {}, coinFlips: {}
  };
}

const resetSave = (extra = {}) => ({
  coins: 0, firstPack: false, decoReleaseClaimed: true, leaderboardAnnounced: true, collection: [], friends: [], packsOpened: 0,
  packStock: { classic: 0, rare: 0, legend: 0, video: 0, ultra: 3, doubleRare: 0 },
  resetGen: 1, resetGift: 3, updatedAt: 'SERVER_TIMESTAMP', ...extra
});

function makeFirestore(store) {
  const docRef = (coll, id) => ({
    get: async () => ({
      exists: Object.prototype.hasOwnProperty.call(store[coll] || {}, id),
      data: () => store[coll][id]
    }),
    set: async (data) => { store[coll][id] = { ...(store[coll][id] || {}), ...data }; },
    update: async (patch) => { store[coll][id] = { ...(store[coll][id] || {}), ...patch }; }
  });
  const query = (coll, field, value) => {
    const snap = () => ({
      docs: Object.entries(store[coll] || {})
        .filter(([, d]) => d[field] === value)
        .map(([id, d]) => ({ id, data: () => d }))
    });
    return {
      get: async () => snap(),
      onSnapshot: (cb) => { Promise.resolve().then(() => cb(snap())); return () => {}; }
    };
  };
  return {
    collection: (coll) => ({
      doc: (id) => docRef(coll, id),
      where: (field, op, value) => query(coll, field, value)
    })
  };
}

async function boot(save, { seed = {} } = {}) {
  const store = makeStore(save);
  const dom = new JSDOM(fs.readFileSync('index.html', 'utf8'), {
    url: 'https://refs-cards.test/',
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const w = dom.window;
  w.matchMedia = () => ({ matches: true, addEventListener() {} });
  const noop = () => {};
  const ctx = new Proxy({}, { get: () => noop, set: () => true });
  w.HTMLCanvasElement.prototype.getContext = () => ctx;
  w.Sound = new Proxy({}, { get: () => noop });
  for (const [key, value] of Object.entries(seed)) w.localStorage.setItem(key, value);

  const authState = { onChange: null };
  const auth = () => ({
    onAuthStateChanged(next) { authState.onChange = next; },
    getRedirectResult: () => Promise.resolve(null),
    signOut: async () => { await authState.onChange(null); }
  });
  auth.GoogleAuthProvider = class { setCustomParameters() {} };
  const firestore = () => makeFirestore(store);
  firestore.FieldValue = { serverTimestamp: () => 'SERVER_TIMESTAMP', delete: () => ({ __delete: true }) };
  w.firebase = { apps: [], initializeApp() {}, auth, firestore };

  const context = dom.getInternalVMContext();
  vm.runInContext(fs.readFileSync('firebase-config.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('cards.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('quests.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('app.js', 'utf8'), context);
  await wait(40);
  await authState.onChange({ uid: 'me', email: 'joueur.lambda@example.com', displayName: 'Moi', photoURL: '' });
  await wait(250);
  return { w, doc: w.document, store, authState, app: w.document.getElementById('app') };
}

const text = (node) => (node ? String(node.textContent).replace(/\s+/g, ' ').trim() : '');
const sheet = (doc) => doc.getElementById('season-sheet');

(async () => {
  /* 1. Balisage et styles. */
  {
    const html = fs.readFileSync('index.html', 'utf8');
    const dom = new JSDOM(html);
    const doc = dom.window.document;
    const block = doc.getElementById('season-sheet');
    assert.ok(block, '#season-sheet présent');
    assert.equal(block.getAttribute('role'), 'dialog', 'fenêtre de dialogue');
    assert.equal(block.getAttribute('aria-labelledby'), 'season-title', 'titrée');
    assert.equal(block.hidden, true, 'masquée par défaut');
    assert.equal(block.querySelectorAll('.season-pack img[src="assets/packetultra.png"]').length, 3, 'trois Pack Ultra en éventail');
    assert.equal(block.querySelectorAll('.deco-confetti i').length, 12, 'confettis');
    for (const id of ['season-x', 'season-ok', 'season-see', 'season-gift', 'season-nogift', 'season-x3', 'season-gift-amount', 'season-hint']) {
      assert.ok(doc.getElementById(id), `#${id}`);
    }
    assert.equal(doc.getElementById('season-gift').hidden, false, 'vitrine du cadeau visible par défaut');
    assert.equal(doc.getElementById('season-nogift').hidden, true, 'variante sans cadeau masquée par défaut');
    dom.window.close();
    const css = fs.readFileSync('styles.css', 'utf8');
    assert.match(css, /\.season-pack\{/, 'pose des packs');
    assert.match(css, /@keyframes seasonPackIn\{/, 'animation d’entrée des packs');
    assert.match(css, /@keyframes seasonSpin\{/, 'rotation lente du ♻️');
    assert.match(css, /\.season-emblem-icon\{[^}]*animation:seasonSpin/, 'le ♻️ tourne');
    assert.match(css, /\.season-pack img\{[^}]*animation:decoGiftFloat/, 'les packs flottent');
    assert.match(css, /\.season-x3\{[^}]*promo-badge-pop/, 'le badge ×N apparaît et pulse');
    assert.match(css, /prefers-reduced-motion:reduce\)\{\s*\.season-emblem-icon/, 'les animations sont coupées si l’appareil le demande');
    console.log('PASS balisage et styles de l’annonce');
  }

  /* 2. Joueur après réinitialisation avec cadeau : annonce + notification,
        une seule fois ; « Ouvrir mes packs » mène à l'onglet Pack. */
  {
    const { w, doc, store, authState, app } = await boot(resetSave());
    assert.equal(sheet(doc).hidden, false, 'l’annonce s’ouvre à l’entrée du jeu');
    assert.match(text(doc.getElementById('season-title')), /Tout le monde repart de zéro/, 'titre');
    assert.match(text(doc.getElementById('season-desc')), /réinitialisé/, 'explication');
    assert.match(text(doc.getElementById('season-desc')), /pseudo, ta photo et tes amis restent intacts/, 'ce qui est conservé est dit');
    assert.equal(doc.getElementById('season-gift').hidden, false, 'vitrine du cadeau');
    assert.equal(doc.getElementById('season-nogift').hidden, true, 'pas de variante sans cadeau');
    assert.equal(text(doc.getElementById('season-x3')), '×3', 'badge ×3');
    assert.equal(text(doc.getElementById('season-x3').parentElement.querySelector('small')), 'OFFERTS', 'libellé du badge');
    assert.equal(text(doc.getElementById('season-gift-amount')), '3× Pack Ultra Rare', 'cadeau présenté');
    assert.match(text(doc.getElementById('season-hint')), /Tes 3 packs Ultra t’attendent/, 'indice');
    assert.equal(text(doc.getElementById('season-see')), 'OUVRIR MES PACKS →', 'bouton principal');
    assert.ok(sheet(doc).classList.contains('is-open'), 'feuille ouverte (animation d’apparition)');
    /* Cloche : une notification non lue, persistée dans la sauvegarde. */
    assert.equal(doc.getElementById('notif-badge').hidden, false, 'badge de la cloche allumé');
    await wait(400);
    const notes = store.playerSaves.me.notifications || [];
    const season = notes.find((n) => /Nouvelle saison/.test(String(n.title)));
    assert.ok(season, `notification enregistrée, vue : ${notes.map((n) => n.title).join(' | ')}`);
    assert.equal(String(season.title), '♻️ Nouvelle saison : 3× Pack Ultra offerts !', 'titre de la notification');
    assert.match(String(season.message), /3× Pack Ultra Rare déjà dans ton inventaire/, 'message de la notification');
    assert.equal(season.type, 'system', 'type connu de la cloche');
    assert.equal(season.read, false, 'non lue');
    /* L'inventaire du joueur contient bien les packs crédités par la réinitialisation. */
    assert.equal(store.playerSaves.me.packStock.ultra, 3, 'les 3 Pack Ultra sont dans la sauvegarde (non modifiés par l’annonce)');
    assert.equal(store.playerSaves.me.coins, 0, 'aucune pièce créditée par l’annonce');
    assert.equal(w.localStorage.getItem(SEEN_KEY), '1', 'génération annoncée mémorisée sur l’appareil');
    /* Bouton principal : ferme et mène à l'onglet Pack. */
    doc.getElementById('season-see').click();
    await wait(40);
    assert.equal(sheet(doc).hidden, true, 'annonce refermée');
    assert.equal(app.dataset.tab, 'pack', 'onglet Pack affiché');
    /* Reconnexion : plus d'annonce pour la même génération. */
    await authState.onChange(null);
    await wait(60);
    await authState.onChange({ uid: 'me', email: 'joueur.lambda@example.com', displayName: 'Moi', photoURL: '' });
    await wait(250);
    assert.equal(sheet(doc).hidden, true, 'l’annonce ne revient pas pour la même génération');
    w.close();
    console.log('PASS annonce avec cadeau, notification, une seule fois, bouton Pack');
  }

  /* 3. Sans cadeau (resetGift absent, version antérieure) : annonce sans
        vitrine, bouton « Aller à mes packs ». */
  {
    const save = resetSave({ resetGift: undefined, packStock: { classic: 1, rare: 0, legend: 0, video: 0, ultra: 0, doubleRare: 0 } });
    delete save.resetGift;
    const { w, doc, store } = await boot(save);
    assert.equal(sheet(doc).hidden, false, 'annonce quand même');
    assert.equal(doc.getElementById('season-gift').hidden, true, 'vitrine masquée');
    assert.equal(doc.getElementById('season-nogift').hidden, false, 'phrase « pas de cadeau »');
    assert.match(text(doc.getElementById('season-nogift')), /pack offert du début/, 'le pack de début est rappelé');
    assert.equal(text(doc.getElementById('season-see')), 'ALLER À MES PACKS →', 'bouton adapté');
    await wait(400);
    const notes = store.playerSaves.me.notifications || [];
    const season = notes.find((n) => /Nouvelle saison/.test(String(n.title)));
    assert.equal(String(season && season.title), '♻️ Nouvelle saison !', 'titre sans cadeau');
    doc.getElementById('season-ok').click();
    await wait(40);
    assert.equal(sheet(doc).hidden, true, 'refermée par « Compris ! »');
    w.close();
    console.log('PASS annonce sans cadeau');
  }

  /* 4. Jamais réinitialisé : aucune annonce, aucune notification. */
  {
    const save = resetSave({ resetGen: undefined, resetGift: undefined, packStock: { classic: 1, rare: 0, legend: 0, video: 0, ultra: 0, doubleRare: 0 }, coins: 120, collection: ['chasseur-royer'] });
    delete save.resetGen;
    delete save.resetGift;
    const { w, doc, store } = await boot(save);
    assert.equal(sheet(doc).hidden, true, 'pas d’annonce sans réinitialisation');
    await wait(400);
    assert.ok(!(store.playerSaves.me.notifications || []).some((n) => /Nouvelle saison/.test(String(n.title))), 'pas de notification');
    assert.equal(w.localStorage.getItem(SEEN_KEY), null, 'rien à mémoriser');
    w.close();
    console.log('PASS jamais réinitialisé : rien');
  }

  /* 5. Génération plus récente que la dernière vue : l'annonce revient avec
        le nouveau cadeau (×5), même sur un appareil qui a vu la génération 1. */
  {
    const { w, doc } = await boot(resetSave({ resetGen: 2, resetGift: 5, packStock: { classic: 0, rare: 0, legend: 0, video: 0, ultra: 5, doubleRare: 0 } }), { seed: { [SEEN_KEY]: '1' } });
    assert.equal(sheet(doc).hidden, false, 'une nouvelle génération ramène l’annonce');
    assert.equal(text(doc.getElementById('season-x3')), '×5', 'badge ×5');
    assert.equal(text(doc.getElementById('season-gift-amount')), '5× Pack Ultra Rare', 'cadeau ×5');
    assert.equal(text(doc.getElementById('season-gift-label') || doc.querySelector('.season-gift-item .deco-gift-label')), 'Déjà dans ton inventaire 🎁', 'les packs sont déjà crédités');
    assert.equal(w.localStorage.getItem(SEEN_KEY), '2', 'génération 2 mémorisée');
    /* Échap referme aussi. */
    doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wait(40);
    assert.equal(sheet(doc).hidden, true, 'Échap referme');
    w.close();
    console.log('PASS nouvelle génération : annonce mise à jour, Échap');
  }

  /* 6. Priorité : l'annonce des nouvelles cartes attend la fermeture de
        celle de la nouvelle saison, puis s'ouvre normalement. */
  {
    const allIds = (() => {
      const ctx = { window: {} };
      return vm.runInNewContext(`${fs.readFileSync('cards.js', 'utf8')}\ncardsDatabase.map((c) => c.id);`, ctx);
    })();
    assert.ok(allIds.length > 10, 'catalogue lu');
    const { w, doc } = await boot(resetSave(), { seed: { [CATALOG_KEY]: JSON.stringify(allIds.slice(0, -1)) } });
    assert.equal(sheet(doc).hidden, false, 'annonce de nouvelle saison ouverte');
    assert.equal(doc.getElementById('new-cards-sheet').hidden, true, 'l’annonce du catalogue attend');
    doc.getElementById('season-x').click();
    await wait(500);
    assert.equal(sheet(doc).hidden, true, 'nouvelle saison refermée');
    assert.equal(doc.getElementById('new-cards-sheet').hidden, false, 'puis l’annonce des nouvelles cartes s’ouvre');
    w.close();
    console.log('PASS priorité : le catalogue attend la fermeture de l’annonce');
  }

  console.log('✅ season-announce: tous les tests passent');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
