// Un inventaire long doit défiler depuis son en-tête jusqu'au dernier pack.
const assert = require('node:assert/strict');
const fs = require('node:fs');

const css = fs.readFileSync('styles.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)]
  .filter(([, selectors]) => selectors.split(',').some((s) => s.trim() === '.inventory-view'))
  .map(([, , declarations]) => declarations).join(';');
assert.match(rules, /justify-content\s*:\s*flex-start\s*;/, 'le début du contenu doit rester accessible');
assert.match(rules, /align-items\s*:\s*stretch\s*;/, 'la grille doit utiliser la largeur disponible');
assert.match(rules, /min-height\s*:\s*0\s*;/, 'la zone doit pouvoir se réduire dans la page');
assert.match(rules, /overflow-y\s*:\s*auto\s*;/, 'la zone doit pouvoir défiler');
console.log('Inventory layout checks passed');
