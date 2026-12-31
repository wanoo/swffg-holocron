// Garde-fous de sécurité du serveur (audit) : limite d'essais, corps trop gros, session, HTML actif, CSP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rateLimited, readBody, makeStatic } from '../lib/http.mjs';
import { configureAuth, setSessionCookie, sessionFrom, isGM } from '../lib/auth.mjs';
import { stripActiveHtml } from '../lib/board.mjs';
import { escBasic } from '../lib/session-tools.mjs';

test('limite d’essais : une fausse adresse en tête de X-Forwarded-For ne remet pas le compteur à zéro', () => {
  const req = (fake) => ({ headers: { 'x-forwarded-for': `${fake}, 203.0.113.7` }, socket: {} });
  const seen = [];
  for (let i = 0; i < 7; i++) seen.push(rateLimited(req(`10.0.0.${i}`), 5));
  assert.deepEqual(seen, [false, false, false, false, false, true, true]);
});

test('corps trop volumineux : rejet ET connexion coupée', async () => {
  const req = new EventEmitter(); let destroyed = false; req.destroy = () => { destroyed = true; };
  const p = readBody(req, 10);
  req.emit('data', 'x'.repeat(11));
  await assert.rejects(p, /volumineux/);
  assert.ok(destroyed);
});

test('session : le rôle est relu, un compte supprimé perd sa session', () => {
  configureAuth({ sessionSecret: 'test-secret', foundryBaseUrl: 'http://foundry.test' });
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; } };
  setSessionCookie(res, { userId: 'u1', name: 'Ana', role: 4 }, true);
  assert.match(res.headers['Set-Cookie'], /; Secure$/);
  const req = { headers: { cookie: res.headers['Set-Cookie'].split(';')[0] } };
  assert.ok(isGM(sessionFrom(req)));                                               // avant la 1re synchro : le cookie
  assert.ok(!isGM(sessionFrom(req, [{ _id: 'u1', name: 'Ana', role: 1 }])));      // rétrogradée dans Foundry
  assert.equal(sessionFrom(req, [{ _id: 'u2', name: 'Bob', role: 4 }]), null);   // supprimée de Foundry
  assert.equal(sessionFrom({ headers: { cookie: 'holocron_session=%E0%A4%A' } }, []), null); // cookie illisible
});

test('HTML de joueur : ni script ni handler vers Foundry, texte échappé dans le chat', () => {
  const out = stripActiveHtml('<p onclick="x()">a</p><img src=x onerror=alert(1)><script>y()</script><a href="javascript:z()">b</a>');
  assert.ok(!/onclick|onerror|<script|javascript:/i.test(out));
  assert.match(out, /<p>a<\/p>/);
  assert.equal(escBasic('<img src=x onerror=1>'), '&lt;img src=x onerror=1&gt;');
});

test('pages HTML servies avec une CSP qui interdit les scripts en ligne', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'holo-'));
  writeFileSync(join(dir, 'index.html'), '<p>ok</p>'); writeFileSync(join(dir, 'a.js'), '1');
  const serve = makeStatic(dir);
  const call = async (path) => { const res = { writeHead(c, h) { this.h = h; }, end() {} }; await serve({}, res, path); return res.h; };
  assert.match((await call('/'))['Content-Security-Policy'], /script-src 'self'/);
  assert.equal((await call('/a.js'))['Content-Security-Policy'], undefined);
});
