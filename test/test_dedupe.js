const assert = require('assert');
const RC = require('../www/relay-core.js');
assert.strictEqual(RC.normIdent(' John.Doe+x@Gmail.com '), 'johndoe@gmail.com');
assert.strictEqual(RC.normIdent('a@googlemail.com'), 'a@gmail.com');
assert.strictEqual(RC.normIdent('Akun  Satu'), 'akun satu');
const L = [
  { id: '1', name: 'john.doe@gmail.com', projects: [] },
  { id: '2', name: 'Johndoe@gmail.com', projects: ['p1'], chatUrl: 'https://claude.ai/chat/x' },
  { id: '3', name: 'Akun B', email: 'johndoe@gmail.com', projects: ['p2'] },
  { id: '4', name: 'akun b ', projects: [] },
  { id: '5', name: 'Lain', projects: [] },
];
const d = RC.dedupeAccounts(L);
assert.strictEqual(d.list.length, 2);
assert.strictEqual(d.removed.length, 3);
assert.strictEqual(d.list[0].id, '2'); assert.deepStrictEqual(d.list[0].projects.sort(), ['p1', 'p2']);
assert.strictEqual(d.list[1].id, '5');
assert.strictEqual(RC.dedupeAccounts([{ id: 'a', name: 'x' }, { id: 'b', name: 'y' }]).removed.length, 0);
assert.strictEqual(RC.findDupAccount(L, { name: 'LAIN' }).id, '5');
assert.strictEqual(RC.findDupAccount(L, { name: 'LAIN' }, '5'), null);
assert.strictEqual(RC.findDupAccount(L, { name: 'baru' }), null);
console.log('dedupe ok');
