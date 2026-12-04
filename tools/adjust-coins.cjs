#!/usr/bin/env node
'use strict';

/* Débit (ou crédit ponctuel) de pièces sur le compte d'UN joueur, par le
   propriétaire du jeu.

   C'est un outil d'administration à usage exceptionnel — pas une
   fonctionnalité du site : rien n'est ajouté dans l'interface, aucun joueur ne
   peut l'utiliser. Il sert à corriger un solde précis (par exemple retirer
   150 000 🪙 à un joueur).

   Utilisation
     node tools/adjust-coins.cjs --pseudo "Piter Riviere" --remove 150000 --dry
     node tools/adjust-coins.cjs --pseudo "Piter Riviere" --remove 150000

   Options
     --pseudo <nom>   pseudo exact tel qu'il apparaît dans playerProfiles
     --uid <uid>      (alternative, si tu connais l'uid Firebase du joueur)
     --remove <n>     pièces à RETIRER (débit ; le solde ne descend jamais
                      sous 0) — la règle Firestore ownerCoinDebit() n'autorise
                      que ce sens
     --add <n>        pièces à AJOUTER. Nécessite en plus la règle
                      `allow update: if isGameOwner()` : les règles livrées ne
                      l'autorisent pas, l'écriture sera donc refusée.
     --dry            n'écrit rien, affiche seulement le solde avant/après

   Prérequis
     1. firebase login            (une fois, sur la machine de l'admin)
     2. firebase deploy --only firestore:rules
        — les règles doivent contenir ownerCoinDebit() ; sans elles,
        l'écriture est refusée par « Accès refusé » (permission-denied).
     3. npm install --no-save firebase-admin   (dépendance de l'outil only)

   Ce que fait le script
     - cherche le profil public (playerProfiles) par pseudo exact, ou par uid ;
     - lit la sauvegarde playerSaves/{uid} ;
     - écrit coins = max(0, coins - n) et updatedAt, en UNE transaction ;
     - n'émet aucune notification, ne touche ni à la collection, ni aux packs,
       ni aux quêtes. Le joueur voit simplement son nouveau solde au prochain
       chargement (ou tout de suite s'il est en ligne et que la sauvegarde est
       rafraîchie).
*/

const fs = require('node:fs');
const path = require('node:path');

function fail(message) {
  console.error(`\n✖ ${message}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { dry: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) fail(`Option ${arg} : valeur manquante.`);
      return value;
    };
    if (arg === '--pseudo') opts.pseudo = next();
    else if (arg === '--uid') opts.uid = next();
    else if (arg === '--remove') opts.remove = Math.round(Number(next()));
    else if (arg === '--add') opts.add = Math.round(Number(next()));
    else if (arg === '--dry' || arg === '--dry-run') opts.dry = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else fail(`Option inconnue : ${arg}`);
  }
  return opts;
}

function loadServiceAccount() {
  /* Le compte de service n'est JAMAIS committé : on le lit à côté du script
     (tools/serviceAccount.json), dans le dossier du projet, ou depuis la
     variable d'environnement GOOGLE_APPLICATION_CREDENTIALS. */
  const candidates = [
    process.env.GOOGLE_APPLICATION_CREDENTIALS,
    path.join(__dirname, 'serviceAccount.json'),
    path.join(__dirname, '..', 'serviceAccount.json')
  ].filter(Boolean);
  for (const file of candidates) {
    if (fs.existsSync(file)) {
      const json = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { projectId: json.project_id, credential: require('firebase-admin').cert(json) };
    }
  }
  try {
    return { credential: require('firebase-admin').applicationDefault() };
  } catch {
    return null;
  }
}

async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^[\s\S]*?\n/, ''));
    return;
  }
  if (!opts.pseudo && !opts.uid) fail('Indique le joueur : --pseudo "Piter Riviere" ou --uid <uid>.');
  if (opts.remove && opts.add) fail('Choisis --remove OU --add, pas les deux.');
  const delta = opts.remove ? -Math.abs(opts.remove) : opts.add ? Math.abs(opts.add) : 0;
  if (!delta) fail('Indique le montant : --remove 150000 (débit) ou --add <n>.');
  if (opts.add) {
    console.warn('⚠ --add : les règles firestore.rules livrées n’autorisent que le débit (ownerCoinDebit()).');
  }

  let admin;
  try {
    admin = require('firebase-admin');
  } catch {
    fail('firebase-admin est requis : npm install --no-save firebase-admin');
  }
  const serviceAccount = loadServiceAccount();
  if (!serviceAccount) fail('Aucun identifiant Firebase : firebase login, ou place le compte de service dans tools/serviceAccount.json.');
  if (!admin.apps.length) {
    admin.initializeApp({
      credential: serviceAccount.credential,
      ...(serviceAccount.projectId ? { projectId: serviceAccount.projectId } : {})
    });
  }
  const db = admin.firestore();

  /* 1. Retrouver le joueur. Par uid directement, sinon par pseudo EXACT
        (playerProfiles.pseudo) — un pseudo approximatif ne doit jamais
        débiter le mauvais compte. */
  let uid = opts.uid;
  let pseudo = opts.pseudo || '';
  if (!uid) {
    const snapshot = await db.collection('playerProfiles').where('pseudo', '==', opts.pseudo).limit(5).get();
    if (snapshot.empty) fail(`Aucun profil avec le pseudo exact « ${opts.pseudo} ». Vérifie l’orthographe (accents, espaces).`);
    if (snapshot.size > 1) {
      const list = snapshot.docs.map((doc) => `  - ${doc.data().pseudo} (uid ${doc.id})`).join('\n');
      fail(`Plusieurs profils portent ce pseudo :\n${list}\nRelance avec --uid.`);
    }
    uid = snapshot.docs[0].id;
    pseudo = snapshot.docs[0].data().pseudo;
  }

  const saveRef = db.collection('playerSaves').doc(uid);
  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(saveRef);
    if (!snap.exists) throw new Error(`Aucune sauvegarde pour l’uid ${uid}.`);
    const before = Number(snap.get('coins')) || 0;
    const after = Math.max(0, before + delta);
    if (!opts.dry) {
      /* Uniquement les pièces et l'horodatage : la règle ownerCoinDebit()
         refuse tout autre champ, et le joueur ne perd rien d'autre. */
      tx.update(saveRef, { coins: after, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
    }
    return { before, after };
  });

  console.log(`\nJoueur   : ${pseudo || opts.pseudo || uid}`);
  console.log(`uid      : ${uid}`);
  console.log(`Avant    : ${result.before.toLocaleString('fr-FR')} 🪙`);
  console.log(`Opération: ${delta > 0 ? '+' : ''}${delta.toLocaleString('fr-FR')} 🪙${opts.dry ? '  (simulation, rien écrit)' : ''}`);
  console.log(`Après    : ${result.after.toLocaleString('fr-FR')} 🪙`);
  if (delta < 0 && Math.abs(delta) > result.before) {
    console.log(`\nNote : le solde ne descend pas sous 0, ${(Math.abs(delta) - result.before).toLocaleString('fr-FR')} 🪙 n’ont donc pas pu être retirés.`);
  }
  if (opts.dry) console.log('\nRelance sans --dry pour appliquer.\n');
  else console.log('\n✔ Pièces retirées. Aucune notification n’a été envoyée.\n');
}

module.exports = { main, parseArgs };

if (require.main === module) {
  main().catch((error) => {
    const message = String((error && error.message) || error);
    if (/PERMISSION_DENIED|Missing or insufficient permissions/i.test(message)) {
      fail('Accès refusé par Firestore : déploie les règles (`firebase deploy --only firestore:rules`) et vérifie que tu utilises bien le compte propriétaire.');
    }
    fail(message);
  });
}
