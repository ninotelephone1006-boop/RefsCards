// Run with: node tests/coin-debit.cjs
// Débit ponctuel de pièces par le propriétaire (tools/adjust-coins.cjs) :
// - les règles Firestore n'autorisent le propriétaire qu'à BAISSER `coins`
//   (plus `updatedAt`), jamais à écrire autre chose dans une sauvegarde ;
// - l'outil retrouve le joueur par pseudo EXACT (jamais un compte proche),
//   retire le montant demandé, ne descend pas sous 0, et gère --dry.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');

/* ------------------------------- règles ---------------------------------- */
const rules = fs.readFileSync(path.join(ROOT, 'firestore.rules'), 'utf8');
assert.match(rules, /function ownerCoinDebit\(\) \{[\s\S]*?affected\.hasOnly\(\['coins', 'updatedAt'\]\)[\s\S]*?affected\.hasAny\(\['coins'\]\)[\s\S]*?request\.resource\.data\.coins is int[\s\S]*?request\.resource\.data\.coins < resource\.data\.coins/,
  'ownerCoinDebit() : propriétaire, pièces + updatedAt seulement, toujours à la baisse');
assert.match(rules, /allow update: if ownerCoinDebit\(\);/, 'la sauvegarde accepte le débit du propriétaire');
const debitRule = rules.slice(rules.indexOf('function ownerCoinDebit()'), rules.indexOf('function ownerCoinDebit()') + 900);
assert.doesNotMatch(debitRule, /collection|packStock|quests|friends|deco/,
  'la règle de débit ne touche à aucun autre champ de la sauvegarde');
const saves = rules.slice(rules.indexOf('match /playerSaves/{userId}'), rules.indexOf('match /playerProfiles/{userId}'));
assert.match(saves, /allow update: if isGameOwner\(\) && freshSave\(\);/, 'la réinitialisation globale reste inchangée');
assert.match(saves, /allow delete: if false;/, 'aucune suppression de sauvegarde');
assert.doesNotMatch(saves, /allow read: if isGameOwner\(\)/, 'le propriétaire ne lit pas une sauvegarde précise');

/* ------------------------- faux firebase-admin --------------------------- */
const store = {
  profiles: {
    piter: { pseudo: 'Piter Riviere' },
    autre: { pseudo: 'Piter Riviere 2' }
  },
  saves: {
    piter: { coins: 400000, collection: ['a', 'b'], packStock: { ultra: 3 } },
    autre: { coins: 50, collection: [] }
  }
};
let writes = [];
const fakeDb = {
  collection(name) {
    return {
      doc(id) { return { __save: name === 'playerSaves' ? id : null }; },
      where(field, op, value) {
        return {
          limit() { return this; },
          async get() {
            if (name !== 'playerProfiles') return { empty: true, size: 0, docs: [] };
            const docs = Object.entries(store.profiles)
              .filter(([, data]) => data[field] === value)
              .map(([id, data]) => ({ id, data: () => data }));
            return { empty: docs.length === 0, size: docs.length, docs };
          }
        };
      }
    };
  },
  async runTransaction(fn) {
    return fn({
      async get(ref) {
        const data = store.saves[ref.__save];
        return { exists: Boolean(data), get: (key) => (data ? data[key] : undefined) };
      },
      update(ref, patch) {
        writes.push({ uid: ref.__save, patch });
        Object.assign(store.saves[ref.__save], patch);
      }
    });
  }
};
const fakeAdmin = {
  apps: [],
  initializeApp() { fakeAdmin.apps.push({}); },
  firestore: Object.assign(() => fakeDb, { FieldValue: { serverTimestamp: () => '<server-timestamp>' } }),
  cert: () => ({}),
  applicationDefault: () => ({})
};
const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'firebase-admin') return fakeAdmin;
  return originalLoad.call(this, request, parent, isMain);
};
process.env.GOOGLE_APPLICATION_CREDENTIALS = path.join(ROOT, 'tools', 'serviceAccount.json');

const tool = require(path.join(ROOT, 'tools', 'adjust-coins.cjs'));
const logs = [];
const originalLog = console.log;
const originalExit = process.exit;
console.log = (...args) => logs.push(args.join(' '));
process.exit = (code) => { throw new Error(`exit ${code}`); };

async function run(args) {
  writes = [];
  logs.length = 0;
  await tool.main(args);
  return logs.join('\n');
}

(async () => {
  /* 1. Mode --dry : rien n'est écrit. */
  const dry = await run(['--pseudo', 'Piter Riviere', '--remove', '150000', '--dry']);
  assert.match(dry, /simulation/, 'le mode --dry le dit');
  assert.equal(writes.length, 0, 'mode --dry : aucune écriture');
  assert.equal(store.saves.piter.coins, 400000, 'solde intact après simulation');

  /* 2. Débit réel : exactement le montant demandé, et uniquement coins + updatedAt. */
  await run(['--pseudo', 'Piter Riviere', '--remove', '150000']);
  assert.equal(writes.length, 1, 'une seule écriture');
  assert.equal(writes[0].uid, 'piter', 'écriture sur le bon uid');
  assert.deepEqual(Object.keys(writes[0].patch).sort(), ['coins', 'updatedAt'], 'seuls les pièces et l’horodatage changent');
  assert.equal(writes[0].patch.coins, 250000, '150 000 🪙 retirées (400 000 → 250 000)');
  assert.equal(store.saves.piter.collection.length, 2, 'collection intacte');
  assert.equal(store.saves.piter.packStock.ultra, 3, 'packs intacts');
  assert.equal(store.saves.autre.coins, 50, 'aucun autre joueur touché');

  /* 3. Le solde ne descend jamais sous 0. */
  await run(['--pseudo', 'Piter Riviere', '--remove', '999999']);
  assert.equal(store.saves.piter.coins, 0, 'plancher à 0');

  /* 4. Un pseudo inexact ne débite personne. */
  await assert.rejects(() => run(['--pseudo', 'Piter Rivier', '--remove', '1000']), /exit 1/, 'pseudo approximatif refusé');
  assert.equal(writes.length, 0, 'aucune écriture pour un pseudo inconnu');
  assert.equal(store.saves.autre.coins, 50, 'le compte au pseudo proche est intact');

  /* 5. Le montant est obligatoire. */
  await assert.rejects(() => run(['--pseudo', 'Piter Riviere']), /exit 1/, 'un montant est requis');

  /* 6. L'outil ne contient aucun identifiant Firebase. */
  const source = fs.readFileSync(path.join(ROOT, 'tools', 'adjust-coins.cjs'), 'utf8');
  assert.doesNotMatch(source, /private_key|BEGIN PRIVATE KEY/, 'aucun compte de service committé');

  console.log = originalLog;
  process.exit = originalExit;
  console.log('PASS coin-debit = débit ponctuel du propriétaire (règles + outil), aucun autre champ touché');
})().catch((error) => {
  console.log = originalLog;
  process.exit = originalExit;
  console.error(error);
  process.exitCode = 1;
});
