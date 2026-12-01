// Réinitialisation globale (Compte → 🛠️ Administration → ♻️ Réinitialiser le
// jeu). Exécuter avec jsdom installé : node tests/admin-reset.cjs
//
// - Le bloc n'appartient qu'au panneau admin (masqué pour un joueur normal),
//   et un clic hors admin ne fait rien du tout.
// - Le bouton liste d'abord (lectures seules), affiche un récapitulatif dans
//   la boîte de confirmation, et n'écrit rien tant que le propriétaire n'a
//   pas confirmé.
// - Après confirmation : chaque playerSaves/{uid} est remis à l'état « nouvelle
//   partie » (pièces, cartes, packs, progression à zéro, pack de début
//   ré-offert, champs hérités supprimés, resetGen + 1) en gardant amis et
//   chapeaux ; les statistiques publiques des playerProfiles suivent sans
//   toucher au pseudo / à la photo / au code ami ; annonces, négociations,
//   cadeaux et défis sont supprimés ; codes amis et demandes d'ami restent.
// - Les écritures partent par lots de 400 maximum (limite Firestore : 500).
// - La case « cadeaux et défis » décochée les conserve.
// - Un client qui n'a pas rechargé depuis la réinitialisation (resetGen
//   ancien) se voit refuser sa sauvegarde : le jeu recharge la sauvegarde
//   cloud au lieu de réécrire les anciennes données, et prévient le joueur.
// - firestore.rules : seuls le compte propriétaire et l'état exact « nouvelle
//   partie » sont autorisés.
const { JSDOM } = require('jsdom');
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ADMIN_EMAIL = 'ninotelephone1006@gmail.com';
const DELETE = Object.freeze({ __refsDelete: true });
const TIMESTAMP = Object.freeze({ __refsTimestamp: true });

const denied = () => Object.assign(new Error('Missing or insufficient permissions.'), { code: 'permission-denied' });

function makeStore() {
  return {
    playerSaves: {
      me: {
        coins: 1200, firstPack: false, decoReleaseClaimed: true,
        collection: ['pieds-de-rapace', 'chasseur-royer', 'chasseur-royer'],
        friends: ['ami1'], packsOpened: 9,
        packStock: { classic: 2, rare: 1, legend: 0, video: 0, ultra: 1, doubleRare: 0 },
        decoOwned: ['chapeau-noel', 'chapeau-cowboy'], decoEquipped: 'chapeau-noel',
        streakDate: '2026-11-29', streak: 3, claimedDays: ['2026-11-28', '2026-11-29'],
        fusions: 2, packsBought: 4, freePacks: 1, marketSales: 2, marketEarned: 400, marketBuys: 1,
        xp: 300, quests: ['q-1'], achievements: ['a-1'],
        notifications: [{ id: 'n1', type: 'system', title: 'Bienvenue', message: 'Bonjour', at: 1, read: false }],
        leaderboardAnnounced: true, updatedAt: TIMESTAMP
      },
      ami1: {
        coins: 50, firstPack: false, collection: ['chasseur-royer', 'chasseur-royer'],
        friends: ['me'], packsOpened: 2, packStock: { classic: 0, rare: 0, legend: 0, video: 0 },
        questBaseline: { packsOpened: 1 }, freeDate: '2024-05-01', freeUsed: 2, updatedAt: TIMESTAMP
      },
      /* Déjà réinitialisé une fois : la génération passe de 1 à 2. */
      ami2: { coins: 7, firstPack: false, collection: ['pieds-de-rapace'], friends: [], packsOpened: 1, resetGen: 1, updatedAt: TIMESTAMP }
    },
    playerProfiles: {
      me: {
        pseudo: 'Patron', avatar: 'data:image/jpeg;base64,AAAA', friendCode: 'REFS-AAAAAA',
        coins: 1200, packsOpened: 9, totalCards: 3, uniqueCards: 2, bestRarity: 'rare',
        collection: ['pieds-de-rapace', 'chasseur-royer', 'chasseur-royer'], friends: ['ami1'],
        deco: 'chapeau-noel', creator: true, decoLayout: { 'chapeau-noel': { x: 54, y: 54, scale: 1, rotate: -11 } }
      },
      ami1: { pseudo: 'AmiUn', avatar: '', friendCode: 'REFS-BBBBBB', coins: 50, packsOpened: 2, totalCards: 2, uniqueCards: 1, bestRarity: 'common', collection: ['chasseur-royer', 'chasseur-royer'], friends: ['me'] },
      ami2: { pseudo: 'AmiDeux', avatar: '', friendCode: 'REFS-CCCCCC', coins: 7, packsOpened: 1, totalCards: 1, uniqueCards: 1, bestRarity: 'rare', collection: ['pieds-de-rapace'], friends: [] },
      /* Profil sans sauvegarde : ses statistiques publiques suivent quand même. */
      ghost: { pseudo: 'Fantome', avatar: '', friendCode: 'REFS-DDDDDD', coins: 7, totalCards: 1, uniqueCards: 1, bestRarity: 'common', collection: ['x'], friends: [] }
    },
    friendCodes: { 'REFS-AAAAAA': { uid: 'me' }, 'REFS-BBBBBB': { uid: 'ami1' } },
    friendRequests: { 'ami1__me': { fromUid: 'ami1', toUid: 'me', status: 'pending' } },
    marketListings: {
      l1: { sellerUid: 'ami1', cardId: 'chasseur-royer', price: 100, status: 'open', buyerUid: '', createdAt: TIMESTAMP },
      l2: { sellerUid: 'me', cardId: 'pieds-de-rapace', price: 50, status: 'sold', buyerUid: 'ami1', createdAt: TIMESTAMP }
    },
    marketOffers: { o1: { listingId: 'l1', sellerUid: 'ami1', buyerUid: 'me', cardId: 'chasseur-royer', listingPrice: 100, price: 80, status: 'pending', turn: 'seller', createdAt: TIMESTAMP } },
    coinGifts: { g1: { fromUid: 'ami1', toUid: 'me', amount: 20, status: 'pending', createdAt: TIMESTAMP } },
    coinFlips: { f1: { fromUid: 'me', toUid: 'ami1', fromChoice: 'pile', amount: 10, status: 'pending', createdAt: TIMESTAMP } }
  };
}

/* Mock Firestore : écritures fusionnées avec sentinelles (delete / timestamp),
   lots (batch) bornés à 500 écritures, et la règle `resetGen` des
   playerSaves : une écriture dont la génération diffère de celle du document
   est refusée (permission-denied), comme avec firestore.rules. */
function makeFirestore(store, stats, options = {}) {
  const applyWrite = (target, data) => {
    const merged = { ...(target || {}) };
    for (const [key, value] of Object.entries(data)) {
      if (value === DELETE) delete merged[key];
      /* structuredClone : les valeurs viennent du contexte vm du jeu (autres
         prototypes) ; on les ramène dans le royaume du test. */
      else if (value === TIMESTAMP) merged[key] = new Date();
      else merged[key] = structuredClone(value);
    }
    return merged;
  };
  const guardGen = (coll, id, data) => {
    const current = (store[coll] || {})[id];
    if (coll !== 'playerSaves' || !current || !('resetGen' in data)) return;
    const stored = current.resetGen || 0;
    /* Chemin propriétaire (freshSave) : génération + 1 et état « nouvelle
       partie » ; chemin joueur : génération inchangée. */
    const fresh = data.resetGen === stored + 1
      && data.coins === 0 && data.firstPack === true
      && Array.isArray(data.collection) && data.collection.length === 0;
    if (data.resetGen !== stored && !fresh) throw denied();
  };
  const ensure = (coll, id) => {
    if (!Object.prototype.hasOwnProperty.call(store[coll] || {}, id)) {
      throw Object.assign(new Error('Document doesn\'t exist'), { code: 'not-found' });
    }
  };
  const docRef = (coll, id) => ({
    coll, id,
    async get() {
      const exists = Object.prototype.hasOwnProperty.call(store[coll] || {}, id);
      return { exists, data: () => (exists ? structuredClone(store[coll][id]) : undefined) };
    },
    async set(data, options) {
      if (options && options.merge === false) {
        guardGen(coll, id, data);
        store[coll][id] = applyWrite(null, data);
        return;
      }
      guardGen(coll, id, data);
      store[coll][id] = applyWrite(store[coll] && store[coll][id], data);
    },
    async update(patch) {
      ensure(coll, id);
      guardGen(coll, id, patch);
      store[coll][id] = applyWrite(store[coll][id], patch);
    },
    async delete() {
      ensure(coll, id);
      delete store[coll][id];
    }
  });
  const snapshot = (coll) => ({
    docs: Object.entries(store[coll] || {}).map(([id, d]) => ({ id, data: () => structuredClone(d) }))
  });
  const query = (coll, field, value) => ({
    get: async () => ({
      docs: Object.entries(store[coll] || {})
        .filter(([, d]) => d[field] === value)
        .map(([id, d]) => ({ id, data: () => structuredClone(d) }))
    }),
    onSnapshot: (cb) => {
      Promise.resolve().then(() => cb({
        docs: Object.entries(store[coll] || {})
          .filter(([, d]) => d[field] === value)
          .map(([id, d]) => ({ id, data: () => structuredClone(d) }))
      }));
      return () => {};
    }
  });
  return {
    collection: (coll) => {
      store[coll] = store[coll] || {};
      return {
        doc: (id) => docRef(coll, id),
        where: (field, op, value) => query(coll, field, value),
        /* `denySaveList` simule des règles publiées sans
           `allow list: if isGameOwner()` : lister les sauvegardes est refusé. */
        get: async () => {
          if (options.denySaveList && coll === 'playerSaves') throw denied();
          return snapshot(coll);
        }
      };
    },
    batch() {
      const ops = [];
      const api = {
        update(ref, patch) { ops.push(() => docRef(ref.coll, ref.id).update(patch)); return api; },
        delete(ref) { ops.push(() => docRef(ref.coll, ref.id).delete()); return api; },
        async commit() {
          stats.commits.push(ops.length);
          if (ops.length > 500) throw Object.assign(new Error('too many writes'), { code: 'invalid-argument' });
          for (const op of ops) await op();
        }
      };
      return api;
    },
    async runTransaction(fn) {
      const writes = [];
      const tx = {
        get: async (ref) => ({ exists: Object.prototype.hasOwnProperty.call(store[ref.coll] || {}, ref.id), data: () => structuredClone(store[ref.coll][ref.id]) }),
        set: (ref, data) => writes.push(() => { store[ref.coll][ref.id] = applyWrite(null, structuredClone(data)); }),
        update: (ref, patch) => writes.push(() => { store[ref.coll][ref.id] = applyWrite(store[ref.coll][ref.id], structuredClone(patch)); })
      };
      const result = await fn(tx);
      writes.forEach((write) => write());
      return result;
    }
  };
}

async function boot(store, email = ADMIN_EMAIL, options = {}) {
  const stats = { commits: [] };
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

  const authState = { onChange: null };
  const auth = () => ({
    onAuthStateChanged(next) { authState.onChange = next; },
    getRedirectResult: () => Promise.resolve(null),
    signOut: async () => { await authState.onChange(null); }
  });
  auth.GoogleAuthProvider = class { setCustomParameters() {} };
  const firestore = () => makeFirestore(store, stats, options);
  firestore.FieldValue = { serverTimestamp: () => TIMESTAMP, delete: () => DELETE };
  w.firebase = { apps: [], initializeApp() {}, auth, firestore };

  const context = dom.getInternalVMContext();
  vm.runInContext(fs.readFileSync('firebase-config.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('cards.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('quests.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('app.js', 'utf8'), context);
  await wait(40);
  await authState.onChange({ uid: 'me', email, displayName: 'Moi', photoURL: '' });
  await wait(250); // chargement du profil, premiers rendus, sauvegardes différées
  return { w, doc: w.document, store, stats, authState };
}

const text = (node) => (node ? String(node.textContent).replace(/\s+/g, ' ').trim() : '');
const freshPackStock = (ultra) => ({ classic: 0, rare: 0, legend: 0, video: 0, ultra, doubleRare: 0 });

(async () => {
  /* 0. Balisage, styles, règles : le bloc existe, est réservé au panneau
        admin, et les règles n'autorisent que le compte propriétaire. */
  {
    const html = fs.readFileSync('index.html', 'utf8');
    for (const id of ['admin-reset', 'admin-reset-title', 'admin-reset-gifts', 'admin-reset-run', 'admin-reset-count', 'admin-reset-msg']) {
      assert.match(html, new RegExp(`id="${id}"`), `index.html doit contenir #${id}`);
    }
    const dom = new JSDOM(html);
    const resetBlock = dom.window.document.getElementById('admin-reset');
    assert.ok(resetBlock.closest('#admin-panel'), 'le bloc de réinitialisation est dans le panneau admin (masqué pour les autres)');
    assert.equal(resetBlock.getAttribute('aria-labelledby'), 'admin-reset-title', 'bloc libellé');
    assert.equal(dom.window.document.getElementById('admin-reset-gifts').checked, true, 'cadeaux et défis supprimés par défaut');
    assert.equal(dom.window.document.getElementById('admin-reset-gift').value, '3', '3 Pack Ultra offerts à chaque ancien joueur par défaut');
    dom.window.close();
    assert.match(fs.readFileSync('styles.css', 'utf8'), /\.admin-reset\{/, 'styles.css habille le bloc de réinitialisation');
    /* La version n'est pas figée en dur : n'importe quel numéro daté suffit.
       Bloquer une version précise empêchait justement d'incrémenter les ?v=
       (or c'est ce qui force les navigateurs à oublier l'ancien cache). */
    const versionMatch = html.match(/<meta name="app-version" content="(\d{4}\.\d{2}\.\d{2}-\d+)">/);
    assert.ok(versionMatch, 'version déployée présente et datée');
    assert.match(html, new RegExp(`app\\.js\\?v=${versionMatch[1].replace(/\./g, '\\.')}`), 'app.js versionné');
    assert.match(html, new RegExp(`styles\\.css\\?v=${versionMatch[1].replace(/\./g, '\\.')}`), 'styles.css versionné');


    const rules = fs.readFileSync('firestore.rules', 'utf8');
    assert.match(rules, /function isGameOwner\(\) \{\s*return request\.auth != null\s*&& request\.auth\.token\.email == 'ninotelephone1006@gmail\.com';\s*\}/,
      'isGameOwner() : le compte propriétaire, et lui seul');
    const saves = rules.slice(rules.indexOf('match /playerSaves/{userId}'), rules.indexOf('match /playerProfiles/{userId}'));
    assert.match(saves, /allow list: if isGameOwner\(\);/, 'le propriétaire peut lister les sauvegardes');
    assert.doesNotMatch(saves, /allow read: if isGameOwner\(\)|allow get: if isGameOwner\(\)/, '…mais pas lire une sauvegarde précise');
    assert.match(saves, /allow update: if isGameOwner\(\) && freshSave\(\);/, '…ni écrire autre chose que l\'état « nouvelle partie »');
    assert.match(saves, /allow delete: if false;/, 'aucune suppression de sauvegarde, même par le propriétaire');
    assert.match(saves, /request\.resource\.data\.resetGen == resource\.data\.resetGen/, 'une sauvegarde de génération ancienne est refusée');
    const fresh = saves.slice(saves.indexOf('function freshSave()'), saves.indexOf('allow read:'));
    assert.match(fresh, /d\.resetGen is int\s*&& d\.resetGen == resource\.data\.get\('resetGen', 0\) \+ 1/, 'la réinitialisation incrémente la génération');
    assert.match(fresh, /d\.coins is int && d\.coins == 0/, 'la réinitialisation ne peut écrire que 0 pièce');
    assert.match(fresh, /d\.collection is list && d\.collection\.size\(\) == 0/, '…et une collection vide');
    assert.match(fresh, /d\.firstPack == true/, '…et ré-offre le pack de début');
    assert.match(fresh, /d\.resetGift is int && d\.resetGift >= 0 && d\.resetGift <= 10\s*&& stock\.ultra == d\.resetGift/, 'le cadeau (resetGift) est borné et égal au stock de Pack Ultra écrit');
    assert.match(fresh, /d\.diff\(resource\.data\)\.affectedKeys\(\)\.hasOnly\(\[/, 'seules les clés listées peuvent changer');
    for (const key of ['friends', 'decoOwned', 'decoEquipped', 'decoReleaseClaimed', 'leaderboardAnnounced']) {
      assert.doesNotMatch(fresh, new RegExp(`'${key}'`), `les clés d'identité (${key}) sont hors de portée du propriétaire`);
    }
    const profiles = rules.slice(rules.indexOf('match /playerProfiles/{userId}'), rules.indexOf('match /gameNews/{docId}'));
    assert.match(profiles, /allow update: if isGameOwner\(\) && freshProfileStats\(\);/, 'statistiques publiques remises à zéro par le propriétaire');
    assert.match(profiles, /hasOnly\(\['coins', 'packsOpened', 'totalCards', 'uniqueCards', 'bestRarity', 'collection', 'updatedAt'\]\)/,
      '…sans jamais toucher pseudo, avatar, friendCode, friends, deco ni creator');
    assert.doesNotMatch(profiles, /allow (create|delete): if isGameOwner/, 'ni création ni suppression de profil par le propriétaire');
    for (const coll of ['marketListings', 'marketOffers', 'coinGifts', 'coinFlips']) {
      const start = rules.indexOf(`match /${coll}/`);
      const block = rules.slice(start, rules.indexOf('\n    }', start));
      assert.match(block, /allow list: if isGameOwner\(\);/, `${coll} : liste autorisée au propriétaire`);
      assert.match(block, /allow delete: if isGameOwner\(\);/, `${coll} : suppression autorisée au propriétaire`);
      assert.doesNotMatch(block, /allow (create|update): if [^;]*isGameOwner/, `${coll} : pas d'écriture par le propriétaire`);
    }
    for (const coll of ['friendCodes', 'friendRequests', 'gameNews']) {
      const start = rules.indexOf(`match /${coll}/`);
      const block = rules.slice(start, rules.indexOf('\n    }', start));
      assert.doesNotMatch(block, /isGameOwner/, `${coll} : le propriétaire n'a aucun droit particulier`);
    }
    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
    assert.match(pkg.scripts.test, /tests\/admin-reset\.cjs/, 'le test est lancé par npm test');
    console.log('PASS balisage, styles et règles Firestore');
  }

  /* 1. Un joueur normal : le bloc est masqué avec le panneau, et un clic
        programmatique ne fait rien (aucune lecture, aucune écriture). */
  {
    const store = makeStore();
    const { w, doc } = await boot(store, 'joueur.lambda@example.com');
    doc.querySelector('[data-tab="account"]').click();
    await wait(30);
    assert.equal(doc.getElementById('admin-panel').hidden, true, 'panneau admin masqué');
    assert.equal(doc.getElementById('admin-reset').closest('#admin-panel').hidden, true, 'bloc de réinitialisation masqué');
    const before = JSON.stringify(store);
    doc.getElementById('admin-reset-run').click();
    await wait(80);
    assert.equal(doc.getElementById('confirm-sheet').hidden, true, 'pas de confirmation pour un joueur normal');
    assert.equal(JSON.stringify(store), before, 'aucune écriture pour un joueur normal');
    w.close();
    console.log('PASS joueur normal : bloc masqué, bouton inerte');
  }

  /* 2. Propriétaire : analyse (lectures seules) puis récapitulatif ; rien
        n'est écrit avant la confirmation. */
  {
    const store = makeStore();
    const { w, doc, stats } = await boot(store);
    doc.querySelector('[data-tab="account"]').click();
    await wait(30);
    assert.equal(doc.getElementById('admin-panel').hidden, false, 'panneau admin visible');
    const before = JSON.stringify(store);
    doc.getElementById('admin-reset-run').click();
    await wait(120);
    assert.equal(doc.getElementById('confirm-sheet').hidden, false, 'la boîte de confirmation s\'ouvre');
    assert.match(text(doc.getElementById('confirm-title')), /Réinitialiser tout le jeu/, 'titre explicite');
    const message = text(doc.getElementById('confirm-message'));
    assert.match(message, /3 joueurs remis à zéro/, `récapitulatif des joueurs, vu : ${message}`);
    assert.match(message, /2 annonces et 1 négociation du marché supprimées/, `récapitulatif du marché, vu : ${message}`);
    assert.match(message, /1 cadeau de pièces et 1 défi pile ou face/, `récapitulatif des transferts, vu : ${message}`);
    /* 3 sauvegardes + 4 profils + 2 annonces + 1 négociation + 1 cadeau + 1 défi. */
    assert.match(message, /12 écritures/, `nombre d'écritures annoncées, vu : ${message}`);
    assert.match(message, /comptes, pseudos, photos, amis et chapeaux conservés/, 'ce qui est conservé est dit');
    assert.match(message, /3× Pack Ultra Rare pour chaque joueur/, 'le cadeau de nouvelle saison est annoncé');
    assert.match(text(doc.getElementById('admin-reset-count')), /3 joueurs · 2 annonces · ≈ 12 écritures/, 'compteur résumé sous le bouton');
    assert.equal(doc.getElementById('admin-reset-run').disabled, false, 'bouton réactivé après l\'analyse');
    assert.equal(JSON.stringify(store), before, 'aucune écriture avant confirmation');
    assert.equal(stats.commits.length, 0, 'aucun lot envoyé avant confirmation');
    w.close();
    console.log('PASS propriétaire : analyse seule, récapitulatif, rien d\'écrit');
  }

  /* 3. Confirmation : sauvegardes, profils et marché remis à zéro ; identités
        intactes ; le propriétaire voit sa propre nouvelle partie. */
  {
    const store = makeStore();
    const { w, doc, stats } = await boot(store);
    doc.querySelector('[data-tab="account"]').click();
    await wait(30);
    assert.equal(doc.getElementById('admin-coins').value, '1200', 'solde du propriétaire avant réinitialisation');
    doc.getElementById('admin-reset-run').click();
    await wait(120);
    doc.getElementById('confirm-ok').click();
    await wait(150);

    /* Sauvegardes : état « nouvelle partie », génération + 1. */
    for (const uid of ['me', 'ami1', 'ami2']) {
      const save = store.playerSaves[uid];
      assert.equal(save.coins, 0, `${uid} : 0 pièce`);
      assert.equal(save.firstPack, true, `${uid} : pack de début ré-offert`);
      assert.deepEqual(save.collection, [], `${uid} : collection vide`);
      assert.equal(save.packsOpened, 0, `${uid} : boosters ouverts à 0`);
      assert.deepEqual(save.packStock, freshPackStock(3), `${uid} : inventaire vide sauf le cadeau (3 Pack Ultra)`);
      assert.equal(save.resetGift, 3, `${uid} : cadeau de nouvelle saison mémorisé`);
      for (const key of ['fusions', 'packsBought', 'freePacks', 'marketSales', 'marketEarned', 'marketBuys', 'xp', 'streak']) {
        assert.equal(save[key], 0, `${uid} : ${key} à 0`);
      }
      for (const key of ['quests', 'achievements', 'notifications', 'claimedDays']) {
        assert.deepEqual(save[key], [], `${uid} : ${key} vide`);
      }
      assert.equal(save.streakDate, '', `${uid} : série du calendrier à zéro`);
      assert.ok(save.updatedAt instanceof Date, `${uid} : updatedAt horodaté`);
      assert.ok(!('questBaseline' in save) && !('freeDate' in save) && !('freeUsed' in save), `${uid} : champs hérités supprimés`);
    }
    assert.equal(store.playerSaves.me.resetGen, 1, 'génération 0 → 1');
    assert.equal(store.playerSaves.ami1.resetGen, 1, 'génération 0 → 1 (ami sans génération)');
    assert.equal(store.playerSaves.ami2.resetGen, 2, 'génération 1 → 2 (déjà réinitialisé)');
    /* Identité conservée dans la sauvegarde. */
    assert.deepEqual(store.playerSaves.me.friends, ['ami1'], 'liste d\'amis conservée');
    assert.deepEqual(store.playerSaves.me.decoOwned, ['chapeau-noel', 'chapeau-cowboy'], 'chapeaux achetés conservés');
    assert.equal(store.playerSaves.me.decoEquipped, 'chapeau-noel', 'chapeau équipé conservé');
    assert.equal(store.playerSaves.me.decoReleaseClaimed, true, 'drapeau de récompense conservé');
    assert.equal(store.playerSaves.me.leaderboardAnnounced, true, 'drapeau classement conservé');

    /* Profils publics : statistiques à zéro, identité intacte. */
    for (const uid of ['me', 'ami1', 'ami2', 'ghost']) {
      const profile = store.playerProfiles[uid];
      assert.equal(profile.coins, 0, `${uid} : pièces publiques à 0`);
      assert.equal(profile.packsOpened, 0, `${uid} : boosters publics à 0`);
      assert.equal(profile.totalCards, 0, `${uid} : totalCards à 0`);
      assert.equal(profile.uniqueCards, 0, `${uid} : uniqueCards à 0`);
      assert.equal(profile.bestRarity, null, `${uid} : meilleure rareté remise à null`);
      assert.deepEqual(profile.collection, [], `${uid} : collection publique vide`);
    }
    assert.equal(store.playerProfiles.me.pseudo, 'Patron', 'pseudo conservé');
    assert.equal(store.playerProfiles.me.avatar, 'data:image/jpeg;base64,AAAA', 'photo conservée');
    assert.equal(store.playerProfiles.me.friendCode, 'REFS-AAAAAA', 'code ami conservé');
    assert.deepEqual(store.playerProfiles.me.friends, ['ami1'], 'amis publics conservés');
    assert.equal(store.playerProfiles.me.deco, 'chapeau-noel', 'décor public conservé');
    assert.equal(store.playerProfiles.me.creator, true, 'drapeau créateur conservé');
    assert.deepEqual(store.playerProfiles.me.decoLayout, { 'chapeau-noel': { x: 54, y: 54, scale: 1, rotate: -11 } }, 'réglage des chapeaux conservé');
    assert.equal(store.playerProfiles.ami1.pseudo, 'AmiUn', 'pseudo d\'un autre joueur conservé');

    /* Marché et transferts supprimés ; social intact. */
    assert.deepEqual(store.marketListings, {}, 'toutes les annonces supprimées (ouvertes et vendues)');
    assert.deepEqual(store.marketOffers, {}, 'toutes les négociations supprimées');
    assert.deepEqual(store.coinGifts, {}, 'cadeaux en cours supprimés');
    assert.deepEqual(store.coinFlips, {}, 'défis en cours supprimés');
    assert.deepEqual(Object.keys(store.friendCodes), ['REFS-AAAAAA', 'REFS-BBBBBB'], 'annuaire des codes amis intact');
    assert.equal(store.friendRequests['ami1__me'].status, 'pending', 'demandes d\'ami intactes');

    /* Lots : 12 écritures en un seul lot (≤ 400). */
    assert.deepEqual(stats.commits, [12], 'un seul lot de 12 écritures');

    /* Le propriétaire voit sa nouvelle partie : solde 0, collection vide,
       message de fin. */
    assert.match(text(doc.getElementById('admin-reset-msg')), /Réinitialisation terminée : 12 écritures/, 'message de fin');
    assert.equal(doc.getElementById('admin-reset-run').disabled, false, 'bouton réactivé');
    assert.equal(doc.getElementById('admin-reset-count').textContent, '', 'compteur vidé');
    assert.equal(doc.getElementById('admin-coins').value, '0', 'le panneau reflète la nouvelle partie (0 pièce)');
    assert.equal(doc.getElementById('confirm-sheet').hidden, true, 'boîte de confirmation refermée');
    /* Le propriétaire voit l'annonce « Nouvelle saison » : aperçu exact de
       ce que verront les joueurs, avec le cadeau. */
    assert.equal(doc.getElementById('season-sheet').hidden, false, 'annonce « Nouvelle saison » ouverte pour le propriétaire');
    assert.equal(text(doc.getElementById('season-x3')), '×3', 'badge ×3');
    assert.equal(text(doc.getElementById('season-gift-amount')), '3× Pack Ultra Rare', 'cadeau présenté');
    assert.equal(doc.getElementById('season-gift').hidden, false, 'vitrine du cadeau visible');
    assert.equal(doc.getElementById('notif-badge').hidden, false, 'notification dans la cloche');
    assert.ok(Number(doc.getElementById('notif-badge').textContent) >= 1, 'au moins une notification non lue (la nouvelle saison)');
    /* La sauvegarde du propriétaire a été rechargée, puis resauvegardée avec
       la génération courante : le pack de début est crédité, les pièces 0. */
    await wait(400);
    assert.match(String(store.playerSaves.me.notifications[0] && store.playerSaves.me.notifications[0].title), /Nouvelle saison : 3× Pack Ultra/, 'notification de nouvelle saison persistée');
    doc.getElementById('season-ok').click();
    await wait(60);
    assert.equal(doc.getElementById('season-sheet').hidden, true, 'annonce refermée');
    assert.equal(store.playerSaves.me.resetGen, 1, 'génération inchangée par la sauvegarde suivante');
    assert.equal(store.playerSaves.me.coins, 0, 'aucune ancienne donnée réécrite');
    assert.deepEqual(store.playerSaves.me.collection, [], 'collection toujours vide');
    w.close();
    console.log('PASS réinitialisation : sauvegardes, profils, marché ; identités intactes ; nouvelle partie affichée');
  }

  /* 4. Case « cadeaux et défis » décochée : cadeaux et défis conservés. */
  {
    const store = makeStore();
    const { w, doc } = await boot(store);
    doc.querySelector('[data-tab="account"]').click();
    await wait(30);
    doc.getElementById('admin-reset-gifts').checked = false;
    doc.getElementById('admin-reset-gift').value = '0';
    doc.getElementById('admin-reset-run').click();
    await wait(120);
    assert.match(text(doc.getElementById('confirm-message')), /cadeaux de pièces et défis en cours conservés/i, 'le récapitulatif le dit');
    assert.match(text(doc.getElementById('confirm-message')), /Aucun Pack Ultra offert/, 'pas de cadeau quand le champ vaut 0');
    doc.getElementById('confirm-ok').click();
    await wait(150);
    assert.deepEqual(store.marketListings, {}, 'annonces supprimées');
    assert.deepEqual(store.marketOffers, {}, 'négociations supprimées');
    assert.ok(store.coinGifts.g1, 'cadeau conservé');
    assert.ok(store.coinFlips.f1, 'défi conservé');
    assert.deepEqual(store.playerSaves.ami1.packStock, freshPackStock(0), 'aucun Pack Ultra crédité');
    assert.equal(store.playerSaves.ami1.resetGift, 0, 'resetGift à 0');
    assert.equal(doc.getElementById('season-sheet').hidden, false, 'annonce quand même (sans cadeau)');
    assert.equal(doc.getElementById('season-gift').hidden, true, 'vitrine masquée');
    assert.match(text(doc.getElementById('season-hint')), /pack offert du début/, 'le pack de début est rappelé');
    w.close();
    console.log('PASS option : cadeaux et défis conservés quand la case est décochée');
  }

  /* 5. Beaucoup de joueurs : écritures réparties en lots de 400 max. */
  {
    const store = makeStore();
    for (let i = 0; i < 450; i += 1) {
      store.playerSaves[`p${i}`] = { coins: 10, firstPack: false, collection: ['chasseur-royer'], friends: [], packsOpened: 1, packStock: { classic: 0, rare: 0, legend: 0, video: 0 }, updatedAt: TIMESTAMP };
      store.playerProfiles[`p${i}`] = { pseudo: `P${i}`, avatar: '', friendCode: `REFS-P${i}`, coins: 10, totalCards: 1, uniqueCards: 1, bestRarity: 'common', collection: ['chasseur-royer'], friends: [] };
    }
    const { w, doc, stats } = await boot(store);
    doc.querySelector('[data-tab="account"]').click();
    await wait(30);
    doc.getElementById('admin-reset-run').click();
    await wait(200);
    doc.getElementById('confirm-ok').click();
    await wait(300);
    const total = Object.keys(store.playerSaves).length + Object.keys(store.playerProfiles).length + 5;
    assert.equal(stats.commits.reduce((a, b) => a + b, 0), total, 'toutes les écritures sont passées');
    assert.ok(stats.commits.length >= 3, `plusieurs lots (${stats.commits.length})`);
    assert.ok(stats.commits.every((size) => size <= 400), `aucun lot au-delà de 400 écritures : ${stats.commits.join(', ')}`);
    assert.ok(Object.values(store.playerSaves).every((save) => save.coins === 0 && save.collection.length === 0), 'toutes les sauvegardes sont vides');
    assert.ok(Object.keys(store.playerSaves).length === 453, 'toutes les sauvegardes ont été traitées');
    assert.match(text(doc.getElementById('admin-reset-msg')), /Réinitialisation terminée/, 'message de fin');
    w.close();
    console.log(`PASS lots : ${stats.commits.length} commits de ${stats.commits.join(' / ')} écritures`);
  }

  /* 6. Règles non publiées : Firestore refuse, le message explique quoi faire,
        et l'opération peut être relancée. */
  {
    const store = makeStore();
    const { w, doc } = await boot(store, ADMIN_EMAIL, { denySaveList: true });
    doc.querySelector('[data-tab="account"]').click();
    await wait(30);
    doc.getElementById('admin-reset-run').click();
    await wait(120);
    assert.equal(doc.getElementById('confirm-sheet').hidden, true, 'pas de confirmation sans analyse');
    assert.match(text(doc.getElementById('admin-reset-msg')), /publie d'abord les règles/i, 'le message parle des règles à publier');
    assert.equal(doc.getElementById('admin-reset-run').disabled, false, 'bouton réactivé');
    assert.equal(store.playerSaves.me.coins, 1200, 'rien n\'a été modifié');
    w.close();
    console.log('PASS règles non publiées : refus expliqué, rien de modifié');
  }

  /* 7. Joueur connecté pendant une réinitialisation : sa sauvegarde (génération
        ancienne) est refusée, le jeu recharge la sauvegarde cloud et prévient. */
  {
    const store = makeStore();
    const { w, doc } = await boot(store);
    doc.querySelector('[data-tab="account"]').click();
    await wait(30);
    await wait(400); // les sauvegardes différées du chargement sont passées
    /* Le propriétaire (ailleurs) réinitialise : génération 1, tout à zéro. */
    store.playerSaves.me = {
      ...store.playerSaves.me, coins: 0, collection: [], firstPack: true, resetGen: 1,
      packStock: { ...freshPackStock }, xp: 0, quests: [], achievements: [], notifications: []
    };
    /* Le joueur clique « Définir » (500 pièces) avec son état local périmé :
        l'écriture porte resetGen 0 ≠ 1 → refusée. */
    doc.getElementById('admin-coins').value = '500';
    doc.getElementById('admin-coins-set').click();
    await wait(300);
    assert.equal(store.playerSaves.me.coins, 0, 'l\'écriture de génération ancienne a été refusée : 0 pièce dans le cloud');
    assert.deepEqual(store.playerSaves.me.collection, [], 'les anciennes cartes n\'ont pas été réécrites');
    assert.equal(doc.getElementById('admin-coins').value, '0', 'l\'interface montre la sauvegarde cloud rechargée');
    assert.equal(doc.getElementById('season-sheet').hidden, false, 'le joueur est prévenu par l\'annonce « Nouvelle saison »');
    assert.equal(doc.getElementById('season-gift').hidden, true, 'pas de vitrine de cadeau (resetGift absent)');
    assert.equal(doc.getElementById('season-nogift').hidden, false, 'message « pas de cadeau » affiché');
    doc.getElementById('season-ok').click();
    await wait(60);
    /* La sauvegarde suivante (génération à jour) est acceptée. */
    doc.getElementById('admin-coins').value = '777';
    doc.getElementById('admin-coins-set').click();
    await wait(400);
    assert.equal(store.playerSaves.me.coins, 777, 'la sauvegarde à jour passe');
    assert.equal(store.playerSaves.me.resetGen, 1, 'génération conservée');
    w.close();
    console.log('PASS joueur connecté pendant la réinitialisation : écriture refusée, rechargement, prévenu');
  }

  /* 8. Déconnexion : les messages de réinitialisation sont vidés avec le panneau. */
  {
    const store = makeStore();
    const { w, doc, authState } = await boot(store);
    doc.querySelector('[data-tab="account"]').click();
    await wait(30);
    doc.getElementById('admin-reset-run').click();
    await wait(120);
    assert.notEqual(doc.getElementById('admin-reset-count').textContent, '', 'compteur affiché');
    doc.querySelector('#confirm-sheet [data-close]').click(); // annule la confirmation
    await authState.onChange(null);
    await wait(50);
    assert.equal(doc.getElementById('admin-panel').hidden, true, 'panneau masqué à la déconnexion');
    assert.equal(doc.getElementById('admin-reset-count').textContent, '', 'compteur vidé');
    assert.equal(doc.getElementById('admin-reset-msg').textContent, '', 'message vidé');
    w.close();
    console.log('PASS déconnexion : panneau et messages vidés');
  }

  console.log('✅ admin-reset: tous les tests passent');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
