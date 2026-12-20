import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { sanitizeNotifications, fetchNotifications, _resetNotificationCache } from '../src/notifications.js';

const now = Date.parse('2026-12-20');
const data = { notifications: [
  { id: 'a', title: '<script>x</script>Hi', message: 'Hello <b>world</b>', link: 'https://example.com', linkText: 'Go', expires: '2027-01-01' },
  { id: 'b', title: 'Old', message: 'expired', expires: '2026-01-01' },
  { id: 'c', title: 'Bad link', message: 'x', link: 'javascript:alert(1)', linkText: 'x' },
  { id: 'd', title: 'Dismissed', message: 'x' },
]};
const out = sanitizeNotifications(data, ['d'], now);
assert.equal(out.length, 2);
assert.ok(!out[0].title.includes('<') && !out[0].message.includes('<'));
assert.equal(out[0].links[0].link, 'https://example.com/');
assert.equal(out[1].links.length, 0); // javascript: link dropped

// shipped JSON is valid and yields the 300-downloads message
const shipped = JSON.parse(readFileSync(new URL('../docs/notifications.json', import.meta.url), 'utf8'));
const first = sanitizeNotifications(shipped, [], now);
assert.equal(first[0].id, '300-downloads-2026-12');
assert.equal(first[0].links.length, 2);

// offline fails silently; cache avoids refetch spam
_resetNotificationCache();
assert.deepEqual(await fetchNotifications([], async () => { throw new Error('offline'); }), []);
let calls = 0;
const fake = async () => { calls++; return { ok: true, json: async () => shipped }; };
assert.equal((await fetchNotifications([], fake)).length, 1);
assert.equal((await fetchNotifications(['300-downloads-2026-12'], fake)).length, 0);
assert.equal(calls, 1); // second call served from 6h cache
console.log('notification tests ok');
