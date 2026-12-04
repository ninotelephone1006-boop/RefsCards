// Bannières de profil : le GIF doit être téléversé tel quel dans Storage,
// publié dans playerProfiles.banner, visible sur le compte et la fiche d'un
// ami, remplaçable/retirable, avec restauration de l'ancienne valeur si le
// profil cloud refuse l'écriture.
const { JSDOM } = require('jsdom');
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const OLD_BANNER = 'https://firebasestorage.googleapis.com/v0/b/refscard/o/profile-banners%2Fme%2Fold.gif?alt=media&token=old';
const FRIEND_BANNER = 'https://firebasestorage.googleapis.com/v0/b/refscard/o/profile-banners%2Ffriend1%2Fami.gif?alt=media&token=ami';
const denied = () => Object.assign(new Error('Missing or insufficient permissions.'), { code: 'permission-denied' });

function makeStore({ banner = '', withFriend = false } = {}) {
  return {
    playerSaves: {
      me: {
        coins: 500,
        firstPack: false,
        decoReleaseClaimed: true,
        collection: ['pieds-de-rapace', 'chasseur-royer'],
        friends: withFriend ? ['friend1'] : [],
        packsOpened: 3
      }
    },
    playerProfiles: {
      me: {
        pseudo: 'Moi',
        avatar: '',
        banner,
        friendCode: 'REFS-ABC123',
        coins: 500,
        totalCards: 2,
        uniqueCards: 2,
        bestRarity: 'common',
        collection: ['pieds-de-rapace', 'chasseur-royer'],
        friends: withFriend ? ['friend1'] : []
      },
      ...(withFriend ? {
        friend1: {
          pseudo: 'AmiJoueur',
          avatar: '',
          banner: FRIEND_BANNER,
          friendCode: 'REFS-FRIEND',
          coins: 50,
          totalCards: 1,
          uniqueCards: 1,
          bestRarity: 'common',
          collection: ['chasseur-royer'],
          friends: []
        }
      } : {})
    },
    friendCodes: { 'REFS-ABC123': { uid: 'me' }, 'REFS-FRIEND': { uid: 'friend1' } },
    friendRequests: {},
    marketListings: {},
    coinGifts: {},
    coinFlips: {}
  };
}

function makeFirestore(store, control) {
  const docRef = (coll, id) => ({
    get: async () => ({
      exists: Object.prototype.hasOwnProperty.call(store[coll] || {}, id),
      data: () => store[coll] && store[coll][id]
    }),
    set: async (data) => {
      if (control.failProfileSet && coll === 'playerProfiles') throw denied();
      store[coll] = store[coll] || {};
      store[coll][id] = { ...(store[coll][id] || {}), ...data };
    },
    update: async (patch) => {
      store[coll] = store[coll] || {};
      store[coll][id] = { ...(store[coll][id] || {}), ...patch };
    }
  });
  const query = (coll, field, value) => {
    const snap = () => ({
      docs: Object.entries(store[coll] || {})
        .filter(([, d]) => d[field] === value)
        .map(([id, d]) => ({ id, data: () => d }))
    });
    return {
      get: async () => snap(),
      onSnapshot: (cb) => { Promise.resolve().then(() => cb(snap())); return () => {}; },
      limit() { return this; }
    };
  };
  return {
    collection: (coll) => ({
      doc: (id) => docRef(coll, id),
      where: (field, op, value) => query(coll, field, value),
      orderBy: () => query(coll, 'coins', 0)
    })
  };
}

function makeStorage({ hangPut = false } = {}) {
  const objects = new Map();
  const calls = [];
  const makeRef = (path) => ({
    path,
    fullPath: path,
    put: (file, metadata) => {
      calls.push({ kind: 'put', path, file, metadata });
      objects.set(path, { file, metadata });
      if (hangPut) {
        /* Tâche qui ne se termine jamais : c'est le délai de l'app
           (REFS_BANNER_TIMEOUT_MS) qui doit prendre le relais. */
        return { on() {}, cancel() { calls.push({ kind: 'cancel', path }); }, then() {} };
      }
      return Promise.resolve();
    },
    getDownloadURL: async () => `https://firebasestorage.googleapis.com/v0/b/refscard/o/${encodeURIComponent(path)}?alt=media&token=${objects.size}`,
    delete: async () => {
      calls.push({ kind: 'delete', path });
      objects.delete(path);
    }
  });
  return {
    objects,
    calls,
    ref: (path) => makeRef(path),
    refFromURL: (url) => {
      const pathname = new URL(url).pathname;
      const marker = '/o/';
      const index = pathname.indexOf(marker);
      if (index < 0) throw new Error('URL Storage invalide');
      return makeRef(decodeURIComponent(pathname.slice(index + marker.length)));
    }
  };
}

async function boot({ banner = '', withFriend = false, hangPut = false, bannerTimeoutMs = 0 } = {}) {
  const store = makeStore({ banner, withFriend });
  const control = { failProfileSet: false };
  const storage = makeStorage({ hangPut });
  const dom = new JSDOM(fs.readFileSync('index.html', 'utf8'), {
    url: 'https://refs-cards.test/',
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const w = dom.window;
  if (bannerTimeoutMs > 0) w.REFS_BANNER_TIMEOUT_MS = bannerTimeoutMs;
  w.matchMedia = () => ({ matches: true, addEventListener() {} });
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
  w.firebase = {
    apps: [],
    initializeApp() {},
    auth,
    firestore: () => makeFirestore(store, control),
    storage: () => storage
  };

  const context = dom.getInternalVMContext();
  vm.runInContext(fs.readFileSync('firebase-config.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('cards.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('quests.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('app.js', 'utf8'), context);
  await wait(40);
  await authState.onChange({ uid: 'me', email: 'moi@test', displayName: 'Moi', photoURL: '' });
  await wait(180);
  return { w, doc: w.document, store, storage, control };
}

function chooseFile(w, input, file) {
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new w.Event('change', { bubbles: true }));
}

(async () => {
  /* 1. Balisage + règles : le champ public est borné et Storage isole chaque
        joueur. Le input accepte explicitement le GIF animé. */
  const html = fs.readFileSync('index.html', 'utf8');
  assert.match(html, /id="profile-banner"/);
  assert.match(html, /id="banner-input"[^>]*accept="image\/gif,image\/png,image\/jpeg,image\/webp"/);
  assert.match(html, /id="friend-banner"/);
  const firestoreRules = fs.readFileSync('firestore.rules', 'utf8');
  assert.match(firestoreRules, /request\.resource\.data\.banner is string/);
  assert.match(firestoreRules, /request\.resource\.data\.banner\.size\(\) <= 2048/);
  assert.match(firestoreRules, /request\.resource\.data\.banner\.matches\('\^https:\/\/'\)/);
  const storageRules = fs.readFileSync('storage.rules', 'utf8');
  assert.match(storageRules, /match \/profile-banners\/\{userId\}\/\{fileName\}/);
  assert.match(storageRules, /request\.auth\.uid == userId/);
  assert.match(storageRules, /image\/\(gif\|png\|jpeg\|webp\)/);
  console.log('PASS balisage et règles Firestore/Storage de la bannière');

  /* 2. Sans bannière : pas d'image cassée, bouton Retirer masqué, zone prête. */
  {
    const { w, doc } = await boot();
    doc.querySelector('[data-tab="account"]').click();
    await wait(30);
    assert.equal(doc.getElementById('profile-banner').hidden, true);
    assert.equal(doc.getElementById('banner-remove-btn').hidden, true);
    assert.equal(doc.getElementById('profile-banner-area').classList.contains('has-banner'), false);
    assert.match(doc.getElementById('banner-upload-btn').textContent, /Ajouter une bannière/);
    w.close();
    console.log('PASS sans bannière = emplacement discret et bouton Ajouter');
  }

  /* 3. Bannière existante : chargée depuis le profil public et affichée. */
  {
    const { w, doc, store } = await boot({ banner: OLD_BANNER });
    doc.querySelector('[data-tab="account"]').click();
    await wait(30);
    assert.equal(doc.getElementById('profile-banner').hidden, false);
    assert.equal(doc.getElementById('profile-banner').src, OLD_BANNER);
    assert.equal(doc.getElementById('profile-banner-area').classList.contains('has-banner'), true);
    assert.equal(doc.getElementById('banner-remove-btn').hidden, false);
    assert.equal(store.playerProfiles.me.banner, OLD_BANNER);
    w.close();
    console.log('PASS bannière existante = profil cloud → page Compte');
  }

  /* 4. Téléversement GIF : le fichier original est envoyé tel quel (aucun
        canvas), l'URL est publiée et l'ancienne bannière est nettoyée. */
  {
    const { w, doc, store, storage } = await boot({ banner: OLD_BANNER });
    doc.querySelector('[data-tab="account"]').click();
    await wait(30);
    const file = new w.File(['GIF89a-animation-originale'], 'banner.gif', { type: 'image/gif' });
    chooseFile(w, doc.getElementById('banner-input'), file);
    await wait(180);
    const put = storage.calls.find((call) => call.kind === 'put');
    assert.ok(put, 'le fichier doit être envoyé dans Storage');
    assert.equal(put.file, file, 'le GIF original doit être téléversé sans réencodage');
    assert.equal(put.metadata.contentType, 'image/gif');
    assert.match(put.path, /^profile-banners\/me\//);
    assert.equal(storage.objects.get(put.path).file, file);
    assert.match(store.playerProfiles.me.banner, /^https:\/\/firebasestorage\.googleapis\.com\//);
    assert.equal(doc.getElementById('profile-banner').src, store.playerProfiles.me.banner);
    assert.equal(doc.getElementById('banner-remove-btn').hidden, false);
    assert.match(doc.getElementById('profile-msg').textContent, /Bannière mise à jour/);
    await wait(30);
    assert.ok(storage.calls.some((call) => call.kind === 'delete' && call.path === 'profile-banners/me/old.gif'),
      'l’ancienne bannière doit être supprimée après le remplacement');
    w.close();
    console.log('PASS GIF téléversé tel quel, URL publiée et ancienne bannière nettoyée');
  }

  /* 5. Fichiers invalides : aucun envoi Storage. */
  {
    const { w, doc, storage } = await boot();
    doc.querySelector('[data-tab="account"]').click();
    await wait(30);
    chooseFile(w, doc.getElementById('banner-input'), new w.File(['texte'], 'note.txt', { type: 'text/plain' }));
    await wait(30);
    assert.equal(storage.calls.filter((call) => call.kind === 'put').length, 0);
    assert.match(doc.getElementById('profile-msg').textContent, /GIF, PNG, JPG ou WebP/);
    const tooBig = new w.File(['x'], 'trop-lourd.gif', { type: 'image/gif' });
    Object.defineProperty(tooBig, 'size', { value: 10 * 1024 * 1024 + 1 });
    chooseFile(w, doc.getElementById('banner-input'), tooBig);
    await wait(30);
    assert.equal(storage.calls.filter((call) => call.kind === 'put').length, 0);
    assert.match(doc.getElementById('profile-msg').textContent, /10 Mo/);
    w.close();
    console.log('PASS type et poids invalides refusés avant tout envoi');
  }

  /* 6. Échec Firestore après envoi : ancienne bannière restaurée et fichier
        téléversé supprimé, sans faux message de succès. */
  {
    const { w, doc, store, storage, control } = await boot({ banner: OLD_BANNER });
    doc.querySelector('[data-tab="account"]').click();
    await wait(30);
    control.failProfileSet = true;
    const file = new w.File(['GIF89a-echec'], 'echec.gif', { type: 'image/gif' });
    chooseFile(w, doc.getElementById('banner-input'), file);
    await wait(180);
    const put = storage.calls.find((call) => call.kind === 'put');
    assert.ok(put);
    assert.equal(store.playerProfiles.me.banner, OLD_BANNER);
    assert.equal(doc.getElementById('profile-banner').src, OLD_BANNER);
    assert.equal(storage.objects.has(put.path), false, 'le fichier non publié doit être nettoyé');
    assert.match(doc.getElementById('profile-msg').textContent, /Sauvegarde impossible/);
    assert.doesNotMatch(doc.getElementById('toast').textContent, /Bannière mise à jour/);
    w.close();
    console.log('PASS échec cloud = ancienne bannière restaurée + fichier nettoyé');
  }

  /* 7. Retrait : le profil est vidé, l'image disparaît et l'ancien objet
        Storage est supprimé. */
  {
    const { w, doc, store, storage } = await boot({ banner: OLD_BANNER });
    doc.querySelector('[data-tab="account"]').click();
    await wait(30);
    doc.getElementById('banner-remove-btn').click();
    await wait(120);
    assert.equal(store.playerProfiles.me.banner, '');
    assert.equal(doc.getElementById('profile-banner').hidden, true);
    assert.equal(doc.getElementById('banner-remove-btn').hidden, true);
    assert.match(doc.getElementById('profile-msg').textContent, /Bannière retirée/);
    await wait(30);
    assert.ok(storage.calls.some((call) => call.kind === 'delete' && call.path === 'profile-banners/me/old.gif'));
    w.close();
    console.log('PASS retrait = profil vidé, image masquée et ancien fichier supprimé');
  }

  /* 8. Échec du retrait : l'ancienne bannière reste visible et publiée. */
  {
    const { w, doc, store, control } = await boot({ banner: OLD_BANNER });
    doc.querySelector('[data-tab="account"]').click();
    await wait(30);
    control.failProfileSet = true;
    doc.getElementById('banner-remove-btn').click();
    await wait(120);
    assert.equal(store.playerProfiles.me.banner, OLD_BANNER);
    assert.equal(doc.getElementById('profile-banner').hidden, false);
    assert.equal(doc.getElementById('profile-banner').src, OLD_BANNER);
    assert.match(doc.getElementById('profile-msg').textContent, /Suppression impossible/);
    w.close();
    console.log('PASS échec du retrait = bannière conservée');
  }

  /* 9. Envoi qui se fige (Storage injoignable, bloqueur de pubs…) : le délai
         maximal annule la tâche, réactive le bouton et affiche un message
         clair — au lieu de rester sur « Téléversement… » indéfiniment. */
  {
    const { w, doc, store, storage } = await boot({ banner: OLD_BANNER, hangPut: true, bannerTimeoutMs: 150 });
    doc.querySelector('[data-tab="account"]').click();
    await wait(30);
    const file = new w.File(['GIF89a-bloque'], 'bloque.gif', { type: 'image/gif' });
    chooseFile(w, doc.getElementById('banner-input'), file);
    await wait(500);
    assert.equal(store.playerProfiles.me.banner, OLD_BANNER, 'l’ancienne bannière doit être conservée');
    assert.equal(doc.getElementById('banner-upload-btn').disabled, false, 'le bouton doit être réactivé');
    assert.match(doc.getElementById('banner-upload-btn').textContent, /Changer la bannière/);
    assert.match(doc.getElementById('profile-msg').textContent, /trop long/);
    assert.doesNotMatch(doc.getElementById('profile-msg').textContent, /Bannière mise à jour/);
    assert.ok(storage.calls.some((call) => call.kind === 'cancel' && call.path.startsWith('profile-banners/me/')),
      'la tâche figée doit être annulée');
    w.close();
    console.log('PASS envoi figé = délai écoulé, bouton réactivé, message clair, tâche annulée');
  }

  /* 10. Fiche d'un ami : sa bannière publique est affichée elle aussi. */
  {
    const { w, doc } = await boot({ withFriend: true });
    doc.querySelector('[data-tab="online"]').click();
    await wait(120);
    const view = [...doc.querySelectorAll('.friend-row button')].find((button) => button.textContent.includes('Voir'));
    assert.ok(view, 'la liste d’amis doit proposer Voir');
    view.click();
    await wait(120);
    assert.equal(doc.getElementById('friend-detail').hidden, false);
    assert.equal(doc.getElementById('friend-banner').hidden, false);
    assert.equal(doc.getElementById('friend-banner').src, FRIEND_BANNER);
    w.close();
    console.log('PASS bannière visible sur la fiche publique d’un ami');
  }

  console.log('PASS profile-banner : GIF animé, Storage, profil public, fiche ami, retrait et échecs');
})().catch((error) => { console.error(error); process.exitCode = 1; });
