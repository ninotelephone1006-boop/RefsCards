// Verrou anti-comptes multiples : « je crée un autre compte, je touche sa
// prime de bienvenue et je la reverse au compte principal ».
//
// Le jeu crée les pièces côté client (récompenses de cartes, quêtes, cadeau du
// jour, primes de bienvenue et de saison). Un compte secondaire est donc une
// source de pièces fraîche : sans garde-fou, il suffisait de s'inscrire,
// empocher la prime, puis tout donner au compte principal (don, défi pile ou
// face, marché à 1 pièce).
//
// Ce test vérifie le correctif, dans les deux couches :
//  - côté app : un compte dont le sceau d'inscription (playerSaves.createdAt)
//    a moins de 48 h ne peut ni envoyer, ni récupérer de pièces — message
//    explicite, rien d'écrit dans Firestore ; au-delà du délai, tout
//    fonctionne normalement, et un compte ANCIEN (sauvegarde sans sceau, donc
//    tous les joueurs d'avant ce correctif) n'est jamais bloqué ;
//  - côté règles Firestore : le sceau est scellé à la création (pas
//    d'antidatage, pas de rajeunissement), et les transferts (cadeaux, défis)
//    exigent un compte de plus de 48 h, vérifié avec l'horloge serveur.
const { JSDOM } = require('jsdom');
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/* Horodatage Firestore (Timestamp serveur) daté d'il y a `ageMs` : c'est le
   sceau d'inscription `playerSaves.createdAt`, posé par le serveur à la
   création du compte et jamais modifiable ensuite. */
const stamp = (ageMs) => {
  const ms = Date.now() - ageMs;
  return { seconds: Math.floor(ms / 1000), nanoseconds: 0, toMillis: () => ms };
};

/* Firestore simulé : la plupart des documents sont de simples objets ; pour
   ceux qui portent un `exists: false` on renvoie un instantané inexistant,
   comme le vrai SDK. */
function makeStore({ me, friend, gifts = {} } = {}) {
  const saves = {
    friend1: { friends: ['me'], packsOpened: 1, firstPack: false, decoReleaseClaimed: true, ...friend }
  };
  /* `me: null` = compte qui s'inscrit (aucune sauvegarde cloud : le sceau
     d'inscription sera écrit par la première sauvegarde). */
  if (me !== null) saves.me = { friends: ['friend1'], packsOpened: 2, firstPack: false, decoReleaseClaimed: true, ...me };
  return {
    playerSaves: saves,
    playerProfiles: {
      me: { pseudo: 'Moi', avatar: '', friendCode: 'REFS-MOI111', collection: [], coins: 0 },
      friend1: { pseudo: 'AmiJoueur', avatar: '', friendCode: 'REFS-ABC123', collection: [], coins: 0 }
    },
    friendCodes: { 'REFS-MOI111': { uid: 'me' }, 'REFS-ABC123': { uid: 'friend1' } },
    friendRequests: {},
    trades: {},
    marketListings: {},
    marketOffers: {},
    coinGifts: gifts,
    coinFlips: {}
  };
}

function makeFirestore(store) {
  let nextId = 0;
  /* Copie d'un document : le faux sceau porte une méthode `toMillis`, que
     structuredClone refuse ; on retombe alors sur une copie JSON (le champ
     `seconds` suffit au jeu). */
  const clone = (value) => {
    try { return structuredClone(value); }
    catch (error) { return JSON.parse(JSON.stringify(value)); }
  };
  const snapOf = (coll, id) => {
    const d = store[coll] && store[coll][id];
    if (!d) return { exists: false, data: () => undefined };
    return { exists: true, data: () => d };
  };
  const docRef = (coll, id) => ({
    coll,
    id,
    get: async () => snapOf(coll, id),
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
      onSnapshot: (cb) => {
        Promise.resolve().then(() => cb(snap()));
        return () => {};
      }
    };
  };
  return {
    collection: (coll) => ({
      doc: (id) => docRef(coll, id || `generated${++nextId}`),
      where: (field, op, value) => query(coll, field, value)
    }),
    async runTransaction(fn) {
      const writes = [];
      const tx = {
        get: async (ref) => (ref.coll
          ? { exists: true, data: () => clone(store[ref.coll][ref.id]) }
          : ref.get().then((s) => ({ ...s, data: () => clone(s.data()) }))),
        set: (ref, data) => writes.push(() => {
          store[ref.coll][ref.id] = { ...(store[ref.coll][ref.id] || {}), ...clone(data) };
        }),
        update: (ref, data) => writes.push(() => {
          store[ref.coll][ref.id] = { ...store[ref.coll][ref.id], ...clone(data) };
        })
      };
      const result = await fn(tx);
      writes.forEach((write) => write());
      return result;
    }
  };
}

/* `createdAt` du compte Firebase (`currentUser.metadata.creationTime`) : c'est
   la date utilisée quand la sauvegarde n'a pas encore de sceau serveur. */
async function boot(store, { uid = 'me', accountAgeMs = 30 * DAY } = {}) {
  const dom = new JSDOM(fs.readFileSync('index.html', 'utf8'), {
    url: 'https://refs-cards.test/', runScripts: 'outside-only', pretendToBeVisual: true
  });
  const w = dom.window;
  w.matchMedia = () => ({ matches: true, addEventListener() {} });
  const noop = () => {};
  w.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: () => noop, set: () => true });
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
  for (const file of ['firebase-config.js', 'cards.js', 'quests.js', 'app.js']) {
    vm.runInContext(fs.readFileSync(file, 'utf8'), context);
  }
  await wait(40);
  const creationTime = String(Date.now() - accountAgeMs);
  await authState.onChange({
    uid, email: `${uid}@test`, displayName: uid, photoURL: '',
    metadata: { creationTime, lastSignInTime: String(Date.now()) }
  });
  await wait(220);
  return { w, doc: w.document, store, db };
}

const buttonByText = (root, text) => [...root.querySelectorAll('button')].find((b) => b.textContent.includes(text));

/* Ouvre la fiche d'un ami et soumet le formulaire de don. Renvoie l'état de la
   boîte de confirmation (true = la demande de confirmation s'est ouverte). */
async function tryGift(session, amount) {
  const { w, doc } = session;
  doc.querySelector('[data-tab="online"]').click();
  await wait(40);
  const row = doc.querySelector('.friend-row');
  assert.ok(row, 'la liste d’amis doit afficher friend1');
  await buttonByText(row, 'Voir').click();
  await wait(80);
  const input = doc.getElementById('gift-amount');
  input.value = String(amount);
  doc.getElementById('gift-form').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  await wait(30);
  const opened = doc.getElementById('confirm-sheet').hidden === false;
  if (opened) {
    doc.getElementById('confirm-ok').click();
    await wait(220);
  }
  return opened;
}

const messagesOf = (doc) => [
  doc.getElementById('market-message').textContent,
  doc.getElementById('toast').textContent,
  doc.getElementById('gift-lock-hint').textContent
].join(' ');

function checkRulesSource() {
  const rules = fs.readFileSync('firestore.rules', 'utf8');

  /* Le sceau d'inscription existe et n'est accepté qu'à la création, sans
     antidatage : c'est ce qui empêche un compte neuf de se dater « vieux ». */
  assert.match(rules, /function createdAtOnCreate\(\)/,
    'les règles doivent contrôler le sceau d’inscription createdAt');
  const sealed = rules.slice(rules.indexOf('function createdAtOnCreate()'), rules.indexOf('function createdAtKept()'));
  assert.match(sealed, /request\.resource\.data\.createdAt is timestamp/, 'le sceau est un horodatage');
  assert.match(sealed, /request\.resource\.data\.createdAt <= request\.time/,
    'pas d’antidatage : le sceau ne peut pas être dans le futur');
  assert.match(sealed, /request\.resource\.data\.createdAt >= request\.time - duration\.value\(5, 'm'\)/,
    'le sceau est l’heure du serveur (tolérance de 5 min), jamais une date choisie');
  assert.match(rules, /function createdAtKept\(\)[\s\S]{0,200}request\.resource\.data\.get\('createdAt', 0\) == resource\.data\.get\('createdAt', 0\)/,
    'le sceau est immuable : impossible de rajeunir un compte');
  assert.match(rules, /allow create: if ownsSave\(\) && createdAtOnCreate\(\) && saveFieldsValid\(\)/,
    'une inscription doit porter le sceau');
  assert.match(rules, /allow update: if ownsSave\(\) && createdAtKept\(\) && saveFieldsValid\(\)/,
    'ensuite le sceau est figé (les anciennes sauvegardes restent valides)');
  assert.match(rules, /function validSaveKeys\(\)[\s\S]{0,700}'createdAt', 'updatedAt'/,
    'la sauvegarde accepte la clé createdAt');
  assert.match(rules, /'resetGen', 'resetGift', 'createdAt', 'updatedAt'\]/,
    'la réinitialisation globale conserve le sceau (freshSave)');

  /* Le verrou : 48 h, horloge serveur, appliqué aux débits ET aux crédits. */
  assert.match(rules, /function transferUnlocked\(\)/,
    'les règles doivent définir le verrou des transferts');
  const lock = rules.slice(rules.indexOf('function transferUnlocked()'), rules.indexOf('match /coinGifts/'));
  assert.match(lock, /documents\/playerSaves\/\$\(request\.auth\.uid\)[\s\S]*?'createdAt' in save\.data/,
    'le verrou lit le sceau de la sauvegarde');
  assert.match(lock, /!\('createdAt' in save\.data\) \|\| save\.data\.createdAt \+ duration\.value\(48, 'h'\) <= request\.time/,
    'sans sceau (ancien joueur), le compte n’est jamais bloqué ; avec sceau, le verrou dure 48 h');
  assert.match(lock, /duration\.value\(48, 'h'\)/, 'le verrou dure 48 h');
  assert.match(lock, /<= request\.time/, 'la comparaison utilise l’horloge du serveur');

  for (const [name, slice, minimum] of [
    ['cadeaux', rules.slice(rules.indexOf('match /coinGifts/'), rules.indexOf('match /coinFlips/')), 2],
    ['défis pile ou face', rules.slice(rules.indexOf('match /coinFlips/')), 3]
  ]) {
    const requires = (slice.match(/transferUnlocked\(\)/g) || []).length;
    assert.ok(requires >= minimum,
      `${name} : le verrou s’applique au débit et à l’encaissement (${requires} occurrences, ${minimum} attendues)`);
  }
  /* Le marché est l'autre chemin : vendre une carte à un prix gonflé (ou
     acheter une annonce à 0 pièce) transférait des pièces sans cadeau. */
  const market = rules.slice(rules.indexOf('match /marketListings/'), rules.indexOf('match /marketOffers/'));
  assert.match(market, /function validPrice\(\)[\s\S]{0,220}request\.resource\.data\.price >= 1/,
    'une annonce coûte au moins 1 pièce (les ventes à 0 servaient de don déguisé)');
  assert.match(market, /allow create: if signedIn\(\) && \([\s\S]{0,400}transferUnlocked\(\)/,
    'un compte de moins de 48 h ne peut pas mettre en vente');
  assert.match(market, /L'acheteur paie et reçoit la carte \/ le pack dans la même transaction\.\s*\/\/ Marché global[\s\S]{0,200}transferUnlocked\(\)/,
    'un compte de moins de 48 h ne peut pas acheter');
  for (const action of ['cancelled', 'sold']) {
    const part = market.slice(market.indexOf(`request.resource.data.status == '${action}'`));
    assert.ok(part.length > 0, `le marché gère l’état ${action}`);
  }
  // Retirer une annonce ne déplace pas de pièces : toujours possible.
  const cancelBlock = market.slice(market.indexOf("// Le vendeur retire une annonce ouverte"), market.indexOf("// L'acheteur paie et reçoit"));
  assert.doesNotMatch(cancelBlock, /transferUnlocked/, 'retirer une annonce reste possible pour un compte récent (aucune pièce ne circule)');

  const gifts = rules.slice(rules.indexOf('match /coinGifts/'), rules.indexOf('match /coinFlips/'));
  assert.match(gifts, /allow create: if signedIn\(\) && transferUnlocked\(\)/, 'envoyer un cadeau exige un compte débloqué');
  assert.match(gifts, /resource\.data\.toUid == request\.auth\.uid && transferUnlocked\(\)[\s\S]{0,120}récupéré une seule fois|resource\.data\.toUid == request\.auth\.uid && transferUnlocked\(\)/,
    'encaisser un cadeau exige un compte débloqué (on ne vide pas la prime d’un compte neuf)');
  console.log('PASS règles Firestore : sceau d’inscription scellé, transferts bloqués 48 h côté serveur');
}

(async () => {
  checkRulesSource();

  /* 1. Le scénario de la faille, bloqué : compte secondaire créé il y a 10
        minutes avec sa prime de bienvenue (2 000 🪙 + packs), ami du compte
        principal. Le don de 2 000 🪙 est refusé AVANT toute écriture. */
  {
    const store = makeStore({
      me: { coins: 2000, collection: [], createdAt: stamp(10 * 60 * 1000) }, // compte secondaire (frais)
      friend: { coins: 500, collection: [] }                                 // le compte principal
    });
    const session = await boot(store, { uid: 'me', accountAgeMs: 10 * 60 * 1000 });
    const opened = await tryGift(session, 2000);
    assert.equal(opened, false, 'aucune confirmation proposée pour un compte trop récent');
    assert.equal(Object.keys(store.coinGifts).length, 0, 'aucun cadeau écrit dans Firestore');
    assert.equal(store.playerSaves.me.coins, 2000, 'la prime reste sur le compte secondaire, rien n’est parti');
    assert.equal(store.playerSaves.friend1.coins, 500, 'le compte principal ne reçoit rien');
    assert.match(messagesOf(session.doc), /Compte récent[\s\S]*transferts de pièces/i,
      'le joueur lit pourquoi (et quand ça se débloque)');
    assert.match(messagesOf(session.doc), /48|moins de 2 jours|h après la création/i,
      'le message annonce le délai');
    assert.equal(session.doc.getElementById('gift-lock-hint').hidden, false, 'l’explication est affichée sous le formulaire');
    assert.equal(session.doc.getElementById('gift-amount').disabled, true, 'le champ est désactivé');
    session.w.close();
    console.log('PASS compte secondaire (< 48 h) : don de sa prime refusé, aucune écriture');
  }

  /* 2. Un compte frais ne peut pas non plus VIDER un cadeau qu'il a reçu :
        le verrou protège aussi le crédit (sinon on viderait la prime d'un
        compte neuf depuis un compte plus ancien). */
  {
    const store = makeStore({
      me: { coins: 100, collection: [], createdAt: stamp(2 * HOUR) },
      friend: { coins: 0, collection: [] }
    });
    store.coinGifts.g1 = { fromUid: 'friend1', toUid: 'me', amount: 2000, status: 'pending' };
    const session = await boot(store, { uid: 'me', accountAgeMs: 2 * HOUR });
    session.doc.querySelector('[data-tab="online"]').click();
    await wait(60);
    session.doc.querySelector('[data-online-tab="inbox"]').click();
    await wait(60);
    const claim = buttonByText(session.doc.getElementById('market-inbox'), 'Récupérer');
    assert.ok(claim, 'le cadeau reçu est listé');
    claim.click();
    await wait(220);
    assert.equal(store.coinGifts.g1.status, 'pending', 'le cadeau reste en attente');
    assert.equal(store.playerSaves.me.coins, 100, 'aucune pièce créditée sur le compte récent');
    assert.match(messagesOf(session.doc), /Compte récent/i, 'le refus est expliqué');
    session.w.close();
    console.log('PASS compte récent : récupération d’un cadeau reçu refusée (aucun crédit)');
  }

  /* 3. Passé 48 h, tout fonctionne : le don part, le destinataire encaisse. */
  {
    const store = makeStore({
      me: { coins: 2000, collection: [], createdAt: stamp(49 * HOUR) },
      friend: { coins: 500, collection: [] }
    });
    const session = await boot(store, { uid: 'me', accountAgeMs: 49 * HOUR });
    const opened = await tryGift(session, 2000);
    assert.equal(opened, true, 'après le délai, la confirmation s’ouvre normalement');
    const gift = Object.values(store.coinGifts)[0];
    assert.ok(gift, 'le cadeau est créé');
    assert.equal(gift.amount, 2000);
    assert.equal(gift.status, 'pending');
    assert.equal(store.playerSaves.me.coins, 0, 'le don est débité');
    assert.equal(session.doc.getElementById('gift-amount').disabled, false, 'champ réactivé après le délai');
    session.w.close();
    console.log('PASS compte de plus de 48 h : le don de pièces fonctionne normalement');
  }

  /* 4. Les joueurs EXISTANTS ne sont pas pénalisés : une sauvegarde créée
        avant ce correctif n'a pas de sceau (`createdAt` absent). Aucun verrou,
        même si le compte a été ouvert récemment sur cet appareil. */
  {
    const store = makeStore({
      me: { coins: 500, collection: [] },
      friend: { coins: 40, collection: [] }
    });
    const session = await boot(store, { uid: 'me', accountAgeMs: HOUR });
    const opened = await tryGift(session, 300);
    assert.equal(opened, true, 'un compte sans sceau (ancien joueur) n’est pas bloqué');
    assert.equal(Object.values(store.coinGifts)[0].amount, 300, 'le cadeau part normalement');
    assert.equal(store.playerSaves.me.coins, 200, 'le débit est appliqué');
    assert.equal(session.doc.getElementById('transfer-lock').hidden, true, 'aucune mention de verrou sur le compte');
    session.w.close();
    console.log('PASS joueur existant (sauvegarde sans sceau) : transferts toujours autorisés');
  }

  /* 5. Une inscription écrit le sceau dans la sauvegarde. */
  {
    const store = makeStore({ me: null, friend: { coins: 0, collection: [] } });
    const session = await boot(store, { uid: 'me', accountAgeMs: 0 });
    // La sauvegarde d'inscription part quelques centaines de ms après l'affichage.
    for (let tries = 0; tries < 40 && !(store.playerSaves.me && 'createdAt' in store.playerSaves.me); tries++) {
      await wait(50);
    }
    assert.ok(store.playerSaves.me, 'la sauvegarde du nouveau compte est créée');
    assert.ok('createdAt' in store.playerSaves.me, 'la première sauvegarde pose le sceau d’inscription');
    const sealedAt = store.playerSaves.me.createdAt;
    /* Sans SDK Firebase (mock), le repli de serverTimestamp() est une Date du
       contexte jsdom (autre realm : `instanceof Date` échoue, on regarde donc
       la forme). Avec le vrai SDK, c'est un FieldValue.serverTimestamp() que
       le serveur remplace par son horloge. */
    assert.ok(sealedAt && typeof sealedAt === 'object'
      && (typeof sealedAt.getTime === 'function' || Number.isFinite(Number(sealedAt.seconds))),
      'le sceau est un horodatage serveur (Date avec le mock, Timestamp avec le vrai SDK)');
    session.w.close();
    console.log('PASS inscription : le sceau createdAt est écrit dans la sauvegarde');
  }

  /* 5 bis. Même verrou sur les défis pile ou face : un compte frais ne peut
        pas miser sa prime dans un défi (c'était l'autre chemin de transfert). */
  {
    const store = makeStore({
      me: { coins: 2000, collection: [], createdAt: stamp(3 * HOUR) },
      friend: { coins: 0, collection: [] }
    });
    const session = await boot(store, { uid: 'me', accountAgeMs: 3 * HOUR });
    session.doc.querySelector('[data-tab="online"]').click();
    await wait(60);
    session.doc.querySelector('[data-online-tab="games"]').click();
    await wait(80);
    session.doc.getElementById('flip-amount').value = '2000';
    session.doc.getElementById('flip-create-form').dispatchEvent(new session.w.Event('submit', { bubbles: true, cancelable: true }));
    await wait(40);
    assert.equal(Object.keys(store.coinFlips).length, 0, 'aucun défi créé par un compte trop récent');
    assert.match(session.doc.getElementById('flip-message').textContent, /Compte récent/i, 'le refus est expliqué');
    session.w.close();
    console.log('PASS défis pile ou face : mise refusée pour un compte de moins de 48 h');
  }

  /* 5 ter. Le marché ne permet pas non plus de contourner le verrou par un
        prix de 0 pièce : la saisie est refusée avant toute écriture, et le
        compte reçoit le message du verrou s'il tente de vendre. */
  {
    const store = makeStore({
      me: { coins: 2000, collection: ['pieds-de-rapace'], createdAt: stamp(HOUR) },
      friend: { coins: 0, collection: [] }
    });
    const session = await boot(store, { uid: 'me', accountAgeMs: HOUR });
    session.doc.querySelector('[data-tab="online"]').click();
    await wait(60);
    session.doc.querySelector('[data-online-tab="sell"]').click();
    await wait(60);
    const card = session.doc.getElementById('market-card');
    card.value = 'pieds-de-rapace';
    session.doc.getElementById('market-price').value = '0';
    session.doc.getElementById('market-list-form').dispatchEvent(new session.w.Event('submit', { bubbles: true, cancelable: true }));
    await wait(40);
    assert.equal(session.doc.getElementById('confirm-sheet').hidden, true, 'aucune confirmation à 0 pièce');
    assert.match(session.doc.getElementById('market-message').textContent, /Compte récent|entre 1 et/i);
    assert.equal(Object.keys(store.marketListings).length, 0, 'aucune annonce écrite');

    session.doc.getElementById('market-price').value = '1500';
    session.doc.getElementById('market-list-form').dispatchEvent(new session.w.Event('submit', { bubbles: true, cancelable: true }));
    await wait(40);
    assert.equal(session.doc.getElementById('confirm-sheet').hidden, true, 'un compte récent ne met rien en vente');
    assert.match(session.doc.getElementById('market-message').textContent, /Compte récent/i,
      'la vente est refusée avec le message du verrou');
    assert.equal(Object.keys(store.marketListings).length, 0, 'toujours aucune annonce');
    session.w.close();
    console.log('PASS marché : prix 0 refusé, vente bloquée pour un compte de moins de 48 h');
  }

  /* 6. Interface : le verrou est expliqué dans Compte tant qu'il est actif. */
  {
    const store = makeStore({
      me: { coins: 2000, collection: [], createdAt: stamp(HOUR) },
      friend: { coins: 0, collection: [] }
    });
    const session = await boot(store, { uid: 'me', accountAgeMs: HOUR });
    session.doc.querySelector('[data-tab="account"]').click();
    await wait(80);
    const lockEl = session.doc.getElementById('transfer-lock');
    assert.equal(lockEl.hidden, false, 'la page Compte affiche l’explication du verrou');
    assert.match(lockEl.textContent, /transferts de pièces/i);
    assert.match(lockEl.textContent, /47 h|moins de 2 jours/, 'le temps restant est annoncé');
    session.w.close();
    console.log('PASS page Compte : verrou expliqué avec le temps restant');
  }

  console.log('transfer-lock : compte secondaire neutralisé, joueurs existants intacts, règles scellées');
})().catch((error) => { console.error(error); process.exitCode = 1; });
