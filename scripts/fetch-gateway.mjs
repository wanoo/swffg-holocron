#!/usr/bin/env node
// fetch-gateway.mjs — télécharge le binaire foundry-mcp-gateway (Rust) en
// vendor/ pour le mode sidecar. Lancé en postinstall (Clever comme dev local).
// Épinglé par tag + SHA-256 ; échec NON fatal (l'app peut tourner en mode
// FOUNDRY_MCP_URL externe, ou le binaire être fourni via FOUNDRY_GATEWAY_BIN).
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, chmodSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = 'wanoo/foundry-mcp-gateway';
const TAG = 'v1.8.2';
// sha256 des archives de la release — à mettre à jour à chaque bump de TAG.
// linux-x64 : binaire musl (statique) → tourne aussi bien sur glibc (Clever) qu'Alpine (Dockerfile).
const ASSETS = {
  'linux-x64': { name: 'foundry-mcp-x86_64-unknown-linux-musl.tar.gz', sha256: '4824bcf3b9f3ad18517fdaba11fa1510801640ef967d2081abfafb10add0d358' },
  'linux-arm64': { name: 'foundry-mcp-aarch64-unknown-linux-gnu.tar.gz', sha256: '38c0617e4ae95fc5a478d7e46a21b1814bdb2d92b70ba123699332fcb627726e' },
  'darwin-arm64': { name: 'foundry-mcp-aarch64-apple-darwin.tar.gz', sha256: '6c8f9f94ff51d2f48f958b9f2ef1e32e6be81b99fc675b71600ef2b0aac1f771' },
};

const plat = `${process.platform}-${process.arch}`;
const key = plat in ASSETS ? plat : null;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dest = join(root, 'vendor', 'foundry-mcp');
const stamp = dest + '.sha256'; // sha de l'ARCHIVE dont le binaire en place est issu

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function main() {
  if (!key) { console.log(`[fetch-gateway] plateforme ${plat} non couverte — mode sidecar indisponible (utiliser FOUNDRY_MCP_URL ou FOUNDRY_GATEWAY_BIN)`); return; }
  const { name, sha256: want } = ASSETS[key];
  if (existsSync(dest) && existsSync(stamp) && readFileSync(stamp, 'utf8').trim() === want) {
    console.log(`[fetch-gateway] binaire déjà présent et vérifié (${TAG}, ${key})`);
    return;
  }
  const url = `https://github.com/${REPO}/releases/download/${TAG}/${name}`;
  console.log(`[fetch-gateway] téléchargement ${url}`);
  const r = await fetch(url, { redirect: 'follow' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  const got = sha256(buf);
  if (got !== want) throw new Error(`SHA-256 inattendu (${got.slice(0, 12)}… ≠ ${want.slice(0, 12)}…)`);
  mkdirSync(dirname(dest), { recursive: true });
  const archive = dest + '.tar.gz';
  writeFileSync(archive, buf);
  execFileSync('tar', ['-xzf', archive, '-C', dirname(dest), 'foundry-mcp']); // l'archive ne contient que ce binaire
  rmSync(archive);
  chmodSync(dest, 0o755);
  writeFileSync(stamp, want);
  console.log(`[fetch-gateway] OK → vendor/foundry-mcp (${(buf.length / 1e6).toFixed(1)} Mo, ${key})`);
}

main().catch((e) => {
  console.warn(`[fetch-gateway] échec (non bloquant) : ${e.message}`);
  process.exitCode = 0;
});
