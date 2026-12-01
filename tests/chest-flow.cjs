// Run with NODE_PATH pointing to a local jsdom installation: node tests/chest-flow.cjs
// « Coffre en bois » du Shop (1 000 🪙, quitte ou triple) : le bouton doit
// TOUJOURS faire quelque chose.
//  1. assez de pièces + jackpot  → pièces débitées, butin réel (cartes du
//     catalogue, booster, décor), modale remplie, sauvegarde écrite ;
//  2. assez de pièces + mauvais tirage → butin ≤ 300 🪙 annoncés ;
//  3. pas assez de pièces → message explicite + aucune modale + solde intact
//     (le bouton n'est jamais `disabled` sans explication) ;
//  4. les visuels du coffre existent (plus de feuille de sprites cassée) ;
//  5. aucune carte en double dans un même jackpot.
const { JSDOM } = require('jsdom');
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

async function boot(save) {
  const store = {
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
  const dom = new JSDOM(fs.readFileSync('index.html', 'utf8'), {
    url: 'https://refs-cards.test/',
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const w = dom.window;
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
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
  w.firebase = { apps: [], initializeApp() {}, auth, firestore: () => makeFirestore(store) };
  const context = dom.getInternalVMContext();
  vm.runInContext(fs.readFileSync('firebase-config.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('cards.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('quests.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('audio.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('app.js', 'utf8'), context);
  await wait(40);
  await authState.onChange({ uid: 'me', email: 'moi@test', displayName: 'Moi', photoURL: '' });
  await wait(200);
  return { w, doc: w.document, store };
}

const BASE_SAVE = {
  firstPack: false,
  decoReleaseClaimed: true,
  collection: [],
  friends: [],
  packsOpened: 0,
  packStock: {},
  streakDate: '',
  streak: 0,
  claimedDays: []
};

(async () => {
  /* 0. Visuels : les deux PNG du coffre sont livrés avec le site. */
  for (const file of ['assets/chest-wood-closed.png', 'assets/chest-wood-open.png', 'assets/chest-icon.png']) {
    assert.ok(fs.existsSync(file), `${file} doit exister`);
    assert.ok(fs.statSync(file).size > 2000, `${file} ne doit pas être un fichier vide`);
  }
  const css = fs.readFileSync('styles.css', 'utf8');
  assert.match(css, /assets\/chest-wood-closed\.png/, 'le sprite fermé est référencé dans le CSS');
  assert.match(css, /assets\/chest-wood-open\.png/, 'le sprite ouvert est référencé dans le CSS');
  assert.doesNotMatch(css, /chests-sheet\.png/, 'l’ancienne feuille de sprites cassée est retirée');
  const html = fs.readFileSync('index.html', 'utf8');
  assert.match(html, /chest-sprite-fallback/, 'un repli visuel existe si le PNG manque');
  console.log('PASS visuels du coffre (fermé / ouvert / icône, repli emoji)');

  /* 1. Jackpot : le clic produit un vrai butin, sauvegardé. */
  {
    const { w, doc, store } = await boot({ ...BASE_SAVE, coins: 5000 });
    w.Math.random = () => 0.1; // < 0,5 → jackpot
    const btn = doc.getElementById('buy-chest-wood');
    assert.equal(btn.disabled, false, 'le bouton du coffre est cliquable');
    btn.click();
    await wait(1100);
    const modal = doc.getElementById('chest-modal');
    assert.equal(modal.hidden, false, 'la modale de butin s’ouvre');
    assert.match(doc.getElementById('chest-modal-title').textContent, /butin/i, 'titre jackpot');
    assert.equal(doc.getElementById('chest-modal-loot').hidden, false, 'le butin est visible après l’animation');
    assert.ok(doc.getElementById('chest-modal-sprite').classList.contains('is-open'),
      'le coffre reste ouvert dans la modale après l’animation');
    const loot = [...doc.querySelectorAll('#chest-modal-loot li')].map((n) => n.textContent);
    assert.ok(loot.length >= 3, 'le jackpot détaille plusieurs gains');
    assert.ok(loot.some((t) => /🪙/.test(t)), 'des pièces sont créditées');
    assert.ok(loot.some((t) => /📦/.test(t)), 'un booster est offert');
    assert.ok(loot.some((t) => /🃏/.test(t)), 'au moins une carte du catalogue est offerte');
    assert.match(doc.getElementById('chest-modal-value').textContent, /Valeur estimée/);
    const valueMatch = doc.getElementById('chest-modal-value').textContent.match(/(\d[\d\s]*)\s*🪙/);
    const shownValue = Number(valueMatch[1].replace(/\s/g, ''));
    assert.ok(shownValue >= 1500 && shownValue <= 4000, `valeur annoncée cohérente (${shownValue})`);
    await wait(400); // sauvegarde différée (250 ms)
    const saved = store.playerSaves.me;
    assert.notEqual(saved.coins, 5000, 'les pièces ont bougé');
    assert.equal(saved.collection.length, 3, 'les cartes du coffre sont enregistrées');
    const packCount = Object.values(saved.packStock || {}).reduce((n, v) => n + v, 0);
    assert.equal(packCount, 1, 'le booster du jackpot est enregistré');
    const ids = saved.collection.map((id) => String(id).split('::')[0]);
    assert.equal(new Set(ids).size, ids.length, 'aucune carte en double dans un même coffre');
    w.close();
    console.log('PASS jackpot : pièces + booster + cartes réelles, sauvegarde écrite');
  }

  /* 2. Mauvais tirage : butin ≤ 300 🪙 annoncés. */
  {
    const { w, doc } = await boot({ ...BASE_SAVE, coins: 5000 });
    w.Math.random = () => 0.9; // > 0,5 → mauvais tirage
    doc.getElementById('buy-chest-wood').click();
    await wait(1100);
    assert.match(doc.getElementById('chest-modal-title').textContent, /vide|malchance/i);
    const text = doc.getElementById('chest-modal-value').textContent.match(/(\d[\d\s]*)\s*🪙/);
    const value = Number(text[1].replace(/\s/g, ''));
    assert.ok(value <= 300, `mauvais tirage plafonné à 300 🪙 (${value})`);
    w.close();
    console.log('PASS mauvais tirage : butin ≤ 300 🪙');
  }

  /* 3. Solde insuffisant : le clic explique, ne fait pas rien. */
  {
    const { w, doc } = await boot({ ...BASE_SAVE, coins: 400 });
    const btn = doc.getElementById('buy-chest-wood');
    assert.equal(btn.disabled, false, 'le bouton reste cliquable pour pouvoir expliquer');
    assert.equal(btn.getAttribute('aria-disabled'), 'true', 'aria-disabled signale le manque');
    assert.match(btn.textContent.replace(/\s/g, ' '), /IL MANQUE 600/, 'le manque est écrit sur le bouton');
    btn.click();
    await wait(200);
    assert.match(doc.getElementById('shop-msg').textContent, /manque 600/, 'message sous la boutique');
    assert.equal(doc.getElementById('chest-modal').hidden, true, 'aucune modale vide');
    assert.equal(doc.getElementById('coins').textContent.replace(/\s/g, ' '), '400', 'solde intact');
    w.close();
    console.log('PASS solde insuffisant : message clair, pas de clic muet');
  }

  console.log('chest-flow: OK');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
