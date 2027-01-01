#!/usr/bin/env node
// check-frontend-dist.mjs — gagal keras bila frontend/dist belum dibangun
// atau tidak lengkap.
//
// Kenapa ada: main.go menanam frontend/dist apa adanya (go:embed).
// `go build` sendirian pada clone segar (dist kosong/sebagian) pernah
// SUKSES tetapi menghasilkan exe berlayar kosong diam-diam. Skrip ini
// dipanggil CI dan file .bat sebelum build Go/Wails, dan bisa dijalankan
// manual:  node scripts/check-frontend-dist.mjs
//
// Pemeriksaan: index.html ada; setiap aset yang dirujuk index.html ada;
// folder assets berisi bundle JS+CSS dan font codicon Monaco; ukuran
// total masuk akal (> 1 MB; dist sehat belasan MB).
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'frontend', 'dist');
const masalah = [];

function ukuranTotal(dir) {
  let total = 0;
  for (const entri of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entri.name);
    total += entri.isDirectory() ? ukuranTotal(p) : statSync(p).size;
  }
  return total;
}

const indexHtml = join(dist, 'index.html');
if (!existsSync(indexHtml)) {
  masalah.push('frontend/dist/index.html tidak ada');
} else {
  const html = readFileSync(indexHtml, 'utf8');
  const rujukan = [...html.matchAll(/(?:src|href)="(\.\/[^"]+)"/g)].map((m) => m[1]);
  if (rujukan.length === 0) masalah.push('index.html tidak merujuk aset JS/CSS apa pun');
  for (const ref of rujukan) {
    if (!existsSync(join(dist, ref))) masalah.push(`aset yang dirujuk index.html hilang: ${ref}`);
  }
  const assetsDir = join(dist, 'assets');
  if (!existsSync(assetsDir)) {
    masalah.push('frontend/dist/assets/ tidak ada (dist hanya sebagian)');
  } else {
    const aset = readdirSync(assetsDir);
    if (!aset.some((f) => f.endsWith('.js'))) masalah.push('tidak ada bundle .js di frontend/dist/assets');
    if (!aset.some((f) => f.endsWith('.css'))) masalah.push('tidak ada bundle .css di frontend/dist/assets');
    if (!aset.some((f) => /^codicon-.*\.ttf$/.test(f))) {
      masalah.push('font codicon Monaco (codicon-*.ttf) hilang dari frontend/dist/assets');
    }
  }
  const total = ukuranTotal(dist);
  if (total < 1024 * 1024) {
    masalah.push(`ukuran frontend/dist hanya ${total} byte (< 1 MB) — hampir pasti belum dibangun penuh`);
  }
}

if (masalah.length > 0) {
  console.error('[X] frontend/dist belum siap dibangun menjadi aplikasi:');
  for (const m of masalah) console.error(`    - ${m}`);
  console.error('');
  console.error('JANGAN membangun dengan `go build` sendirian pada clone segar:');
  console.error('hasilnya exe berlayar kosong. Bangun frontend dulu, contoh:');
  console.error('  cd frontend');
  console.error('  npm ci');
  console.error('  npm run build');
  console.error('  cd ..');
  console.error('lalu `wails build -platform windows/amd64 -clean`,');
  console.error('atau cukup jalankan BUAT-EXE-WINDOWS.bat (melakukan semuanya).');
  process.exit(1);
}
console.log('[OK] frontend/dist lengkap dan siap ditanam ke exe.');
