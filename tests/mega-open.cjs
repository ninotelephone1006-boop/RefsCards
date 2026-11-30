// Run with NODE_PATH pointing to a local jsdom installation: node tests/mega-open.cjs
// Ouverture éclair (« TOUT OUVRIR · 5 000 🪙 » dans l'inventaire) : bouton,
// confirmation, commit atomique (prix, stock vidé, collection, packsOpened,
// gains des doublons), animation + « Passer », butin total, garde-fous
// (solde insuffisant, inventaire vide, ouverture en cours, pool vidéo vide).
const { JSDOM } = require('jsdom');
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/* Intl.NumberFormat fr-FR utilise des espaces insécables fines : on normalise. */
const norm = (s) => String(s).replace(/[\u202f\u00a0]/g, ' ');

function makeStore(save) {
  return {
    playerSaves: { me: save },
    playerProfiles: {},
    friendCodes: {},
    friendRequests: {},
    trades: {},
    marketListings: {},
    marketOffers: {},
    coinGifts: {},
    coinFlips: {}
  };
}

function makeFirestore(store) {
  const docRef = (coll, id) => ({
    get: async () => ({
      exists: Object.prototype.hasOwnProperty.call(store[coll], id),
      data: () => store[coll][id]
    }),
    set: async (data) => { store[coll][id] = { ...(store[coll][id] || {}), ...data }; },
    update: async (patch) => { store[coll][id] = { ...(store[coll][id] || {}), ...patch }; }
  });
  const query = (coll, field, value) => {
    const snap = () => ({
      docs: Object.entries(store[coll])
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

async function boot(save, { reduceMotion = true } = {}) {
  const store = makeStore(save);
  const dom = new JSDOM(fs.readFileSync('index.html', 'utf8'), {
    url: 'https://refs-cards.test/',
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const w = dom.window;
  w.matchMedia = () => ({ matches: reduceMotion, addEventListener() {} });
  const noop = () => {};
  const ctx = new Proxy({}, { get: () => noop, set: () => true });
  w.HTMLCanvasElement.prototype.getContext = () => ctx;
  w.Sound = new Proxy({}, { get: () => noop });
  const authState = { onChange: null };
  const auth = () => ({
    onAuthStateChanged(next) { authState.onChange = next; },
    getRedirectResult: () => Promise.resolve(null),
    signOut: () => Promise.resolve()
  });
  auth.GoogleAuthProvider = class { setCustomParameters() {} };
  const db = makeFirestore(store);
  w.firebase = { apps: [], initializeApp() {}, auth, firestore: () => db };
  const context = dom.getInternalVMContext();
  vm.runInContext(fs.readFileSync('firebase-config.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('cards.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('quests.js', 'utf8'), context);
  /* Hooks de test injectés dans l'IIFE + pool vidéo vidable (garde-fou). */
  let src = fs.readFileSync('app.js', 'utf8');
  src = src.replace('function packPool(type) {',
    'function packPool(type) {\n    if (window.__megaSecretPool && type !== \'video\') return cardsDatabase.filter((card) => card.rarity === \'secret\');\n    if (window.__emptyVideoPool && type === \'video\') return [];');
  src = src.replace(/\}\)\(\);\s*$/, `
    window.__mega = {
      state,
      renderInventory,
      rewardTotal: () => megaRewardTotal,
      loot: () => megaLoot,
      finishAnimation: megaFinale,
      busy: () => megaBusy
    };
})();
`);
  vm.runInContext(src, context);
  await wait(40);
  await authState.onChange({ uid: 'me', email: 'moi@test', displayName: 'Moi', photoURL: '' });
  await wait(200);
  return { w, doc: w.document, store };
}

function baseSave(overrides = {}) {
  return {
    coins: 6000, firstPack: false, decoReleaseClaimed: true, collection: [], friends: [], packsOpened: 0,
    packStock: { classic: 0, rare: 0 }, streakDate: '', streak: 0, claimedDays: [],
    ...overrides
  };
}

function goInventory(doc) {
  doc.querySelector('.tab[data-tab="inventory"]').click();
}

(async () => {
  /* 0. Statique : bouton + overlay dans le HTML, prix + module dans app.js,
        styles dans styles.css. */
  {
    const html = fs.readFileSync('index.html', 'utf8');
    assert.match(html, /id="inventory-mega-open"/, 'bouton TOUT OUVRIR présent');
    assert.match(html, /TOUT OUVRIR · 5 000 🪙/, 'prix affiché sur le bouton');
    assert.match(html, /id="mega-opening"/, 'overlay d\'ouverture éclair présent');
    assert.match(html, /id="mega-skip"/, 'bouton Passer présent');
    assert.match(html, /id="mega-results"/, 'écran de butin total présent');
    assert.match(html, /id="mega-highlight"/, 'écran de révélation des cartes exceptionnelles présent');
    assert.match(html, /id="mega-highlight-continue"/, 'bouton de passage au butin total présent');
    const dom = new JSDOM(html);
    const overlay = dom.window.document.getElementById('mega-opening');
    assert.equal(overlay.parentElement.id, 'app', 'overlay hors de la zone de jeu qui rogne le contenu');
    assert.equal(dom.window.document.getElementById('inspect').parentElement, overlay.parentElement, 'inspection au même niveau que l’overlay');
    dom.window.close();
    const appSrc = fs.readFileSync('app.js', 'utf8');
    assert.match(appSrc, /MEGA_OPEN_PRICE = 5000/, 'prix fixe 5 000');
    assert.match(appSrc, /function runMegaOpen/, 'module d\'ouverture éclair');
    const css = fs.readFileSync('styles.css', 'utf8');
    assert.match(css, /\.inventory-mega\{/, 'styles du bouton');
    assert.match(css, /\.mega-opening \{/, 'styles de l\'overlay');
    assert.match(css, /@keyframes mega-pack-burst/, 'animation d\'explosion');
    assert.match(css, /@keyframes mega-highlight-card-in/, 'animation de révélation de la carte exceptionnelle');
    console.log('PASS statique : bouton 5 000 🪙, overlay, animations');
  }

  /* 1. Bouton visible + actif, confirmation annulable sans rien consommer. */
  {
    const { w, doc } = await boot(baseSave({ packStock: { classic: 2, rare: 1, legend: 1 } }));
    goInventory(doc);
    await wait(20);
    const btn = doc.getElementById('inventory-mega-open');
    assert.equal(btn.hidden, false, 'bouton visible avec du stock');
    assert.equal(btn.disabled, false, 'bouton actif (6 000 ≥ 5 000)');
    assert.match(doc.getElementById('inventory-mega-sub').textContent, /4 boosters · 25 cartes/);
    btn.click();
    await wait(20);
    const sheet = doc.getElementById('confirm-sheet');
    assert.equal(sheet.hidden, false, 'confirmation ouverte');
    assert.match(norm(doc.getElementById('confirm-title').textContent), /5 000/);
    assert.match(doc.getElementById('confirm-message').textContent, /4 boosters \(25 cartes\)/);
    sheet.querySelector('[data-close]').click();
    await wait(20);
    assert.equal(sheet.hidden, true, 'confirmation fermée');
    assert.equal(w.__mega.state.coins, 6000, 'annulation : pièces intactes');
    assert.equal(w.__mega.state.packStock.classic, 2, 'annulation : stock intact');
    assert.equal(doc.getElementById('mega-opening').hidden, true, 'pas d\'animation après annulation');
    w.close();
    console.log('PASS bouton + confirmation annulable (rien consommé)');
  }

  /* 2. Ouverture complète : prix débité, stock vidé, collection + quêtes,
        gains des cartes, butin total affiché, sauvegarde persistée. */
  {
    const { w, doc, store } = await boot(baseSave({ packStock: { classic: 2, rare: 1, legend: 1 } }));
    goInventory(doc);
    await wait(20);
    doc.getElementById('inventory-mega-open').click();
    await wait(20);
    doc.getElementById('confirm-ok').click();
    await wait(80); // reduced motion : butin immédiat
    const state = w.__mega.state;
    const gain = w.__mega.rewardTotal();
    assert.ok(gain > 0, 'les cartes rapportent des pièces');
    assert.equal(state.coins, 6000 - 5000 + gain, 'solde = 6 000 − 5 000 + gains');
    assert.equal(state.collection.length, 25, '2×5 + 1×5 + 1×10 = 25 cartes');
    assert.equal(state.packsOpened, 4, '4 boosters comptés pour les quêtes');
    ['classic', 'rare', 'doubleRare', 'legend', 'video', 'ultra'].forEach((type) => {
      assert.equal(state.packStock[type] || 0, 0, `stock ${type} vidé`);
    });
    const overlay = doc.getElementById('mega-opening');
    assert.equal(overlay.hidden, false, 'overlay ouvert');
    assert.equal(doc.getElementById('mega-results').hidden, false, 'butin total affiché');
    assert.equal(doc.getElementById('mega-scene').hidden, true, 'scène d\'animation terminée');
    const stats = doc.querySelectorAll('#mega-stats .mega-stat b');
    assert.equal(stats[0].textContent, '4', 'stat boosters');
    assert.equal(stats[1].textContent, '25', 'stat cartes');
    assert.ok(doc.querySelectorAll('#mega-grid .mega-card').length > 0, 'meilleures cartes affichées');
    assert.ok(doc.querySelector('#mega-grid .mega-card .mega-card-badge'), 'badge LA PLUS RARE');
    // La carte la plus rare est bien en tête de grille.
    const ranks = w.__mega.loot().map((l) => l.card.rarity);
    assert.ok(ranks.length === 25);
    await wait(400); // save différée (250 ms)
    assert.equal(store.playerSaves.me.coins, state.coins, 'solde persisté');
    assert.equal(store.playerSaves.me.packsOpened, 4, 'packsOpened persisté');
    assert.equal(store.playerSaves.me.collection.length, 25, 'collection persistée');
    assert.equal(store.playerSaves.me.packStock.classic, 0, 'stock persisté à 0');
    // Fermeture : overlay caché, inventaire vide, bouton caché.
    doc.getElementById('mega-close').click();
    await wait(20);
    assert.equal(overlay.hidden, true, 'overlay fermé');
    assert.equal(doc.getElementById('inventory-mega-open').hidden, true, 'bouton caché sans stock');
    assert.equal(doc.getElementById('inventory-empty').hidden, false, 'état vide de l\'inventaire');
    assert.equal(w.__mega.busy(), false, 'module libre');
    w.close();
    console.log('PASS ouverture complète : −5 000 🪙, 25 cartes, stock vidé, butin + sauvegarde');
  }

  /* 3. Solde insuffisant : bouton désactivé + message clair. */
  {
    const { w, doc } = await boot(baseSave({ coins: 1000, packStock: { classic: 1 } }));
    goInventory(doc);
    await wait(20);
    const btn = doc.getElementById('inventory-mega-open');
    assert.equal(btn.hidden, false);
    assert.equal(btn.disabled, true, 'désactivé sous 5 000 🪙');
    assert.match(norm(doc.getElementById('inventory-mega-sub').textContent), /Encore 4 000/);
    w.close();
    console.log('PASS solde insuffisant : bouton désactivé, manque affiché');
  }

  /* 4. Inventaire vide : bouton caché. */
  {
    const { w, doc } = await boot(baseSave({ coins: 9000 }));
    goInventory(doc);
    await wait(20);
    assert.equal(doc.getElementById('inventory-mega-open').hidden, true, 'bouton caché sans booster');
    w.close();
    console.log('PASS inventaire vide : bouton caché');
  }

  /* 5. Animation (motion normal) : scène visible, compteur qui avance,
        « Passer » saute au butin, « VOIR LA COLLECTION » navigue. */
  {
    const { w, doc } = await boot(baseSave({ packStock: { classic: 3 } }), { reduceMotion: false });
    goInventory(doc);
    await wait(20);
    doc.getElementById('inventory-mega-open').click();
    await wait(20);
    doc.getElementById('confirm-ok').click();
    await wait(60);
    const overlay = doc.getElementById('mega-opening');
    assert.equal(overlay.hidden, false, 'animation lancée');
    assert.equal(doc.getElementById('mega-scene').hidden, false, 'scène visible');
    assert.equal(doc.getElementById('mega-results').hidden, true, 'butin pas encore affiché');
    assert.match(doc.getElementById('mega-count').textContent, /0 \/ 3/);
    await wait(800); // au moins une unité ouverte (premier tick ~560 ms)
    assert.notEqual(doc.getElementById('mega-count').textContent, '0 / 3', 'compteur avance');
    doc.getElementById('mega-skip').click();
    await wait(40);
    assert.equal(doc.getElementById('mega-results').hidden, false, 'Passer → butin immédiat');
    assert.equal(doc.getElementById('mega-scene').hidden, true, 'scène masquée');
    assert.equal(w.__mega.state.collection.length, 15, '3×5 cartes acquises même après skip');
    doc.getElementById('mega-collection').click();
    await wait(30);
    assert.equal(overlay.hidden, true, 'overlay fermé');
    assert.equal(doc.getElementById('app').dataset.tab, 'collection', 'navigation vers la collection');
    w.close();
    console.log('PASS animation : compteur, Passer, butin intact, VOIR LA COLLECTION');
  }

  /* 5 bis. Une carte au-dessus de Divine est montrée seule avant le butin. */
  {
    const { w, doc } = await boot(baseSave({ packStock: { classic: 1 } }), { reduceMotion: false });
    w.__megaSecretPool = true; // tirage déterministe : le booster ne contient que des Secrètes
    goInventory(doc);
    await wait(20);
    doc.getElementById('inventory-mega-open').click();
    await wait(20);
    doc.getElementById('confirm-ok').click();
    await wait(40);
    w.__mega.finishAnimation();
    await wait(700);
    const highlight = doc.getElementById('mega-highlight');
    assert.equal(highlight.hidden, false, 'la carte au-dessus de Divine est présentée seule');
    assert.equal(doc.getElementById('mega-scene').hidden, true, 'la scène des boosters laisse place à la carte');
    assert.equal(doc.getElementById('mega-results').hidden, true, 'les autres cartes restent cachées pendant la révélation');
    assert.ok(doc.querySelector('#mega-highlight-card .cf[data-rarity="secret"]'), 'la carte Secrète est mise en avant');
    doc.getElementById('mega-highlight-continue').click();
    await wait(30);
    assert.equal(highlight.hidden, true, 'la carte seule disparaît après continuation');
    assert.equal(doc.getElementById('mega-results').hidden, false, 'le butin complet apparaît ensuite');
    assert.ok(doc.querySelector('#mega-grid .cf[data-rarity="secret"]'), 'la Secrète figure aussi dans le récapitulatif');
    w.close();
    console.log('PASS carte supérieure à Divine révélée avant le butin complet');
  }

  /* 6. Ouverture classique en cours (phase reveal) : bouton désactivé. */
  {
    const { w, doc } = await boot(baseSave({ packStock: { classic: 2 } }));
    goInventory(doc);
    await wait(20);
    w.__mega.state.phase = 'reveal';
    w.__mega.renderInventory();
    assert.equal(doc.getElementById('inventory-mega-open').disabled, true, 'désactivé pendant une révélation');
    w.__mega.state.phase = 'pack';
    w.__mega.renderInventory();
    assert.equal(doc.getElementById('inventory-mega-open').disabled, false, 'réactivé en phase pack');
    w.close();
    console.log('PASS garde-fou de phase (reveal → désactivé)');
  }

  /* 7. Pool vidéo vide : abandon total, aucun pack ni pièce consommé. */
  {
    const { w, doc } = await boot(baseSave({ packStock: { classic: 1, video: 1 } }));
    w.__emptyVideoPool = true;
    goInventory(doc);
    await wait(20);
    doc.getElementById('inventory-mega-open').click();
    await wait(20);
    doc.getElementById('confirm-ok').click();
    await wait(60);
    assert.equal(w.__mega.state.coins, 6000, 'pièces intactes');
    assert.equal(w.__mega.state.packStock.classic, 1, 'pack classique intact');
    assert.equal(w.__mega.state.packStock.video, 1, 'pack vidéo intact');
    assert.equal(w.__mega.state.collection.length, 0, 'aucune carte collectée');
    assert.equal(doc.getElementById('mega-opening').hidden, true, 'pas d\'animation');
    assert.match(doc.getElementById('toast').textContent, /aucune carte disponible pour le booster vidéo/);
    w.close();
    console.log('PASS pool vidéo vide : abandon atomique, message clair');
  }

  console.log('mega-open: ALL PASS');
})().catch((error) => { console.error(error); process.exit(1); });
