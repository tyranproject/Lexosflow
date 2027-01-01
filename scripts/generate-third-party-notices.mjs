#!/usr/bin/env node
// generate-third-party-notices.mjs — menulis docs/THIRD_PARTY_NOTICES.md
// dari dependensi yang BENAR-BENAR terpasang, bukan dari ingatan.
//
// Sumber:
//   - Frontend: frontend/package-lock.json (paket produksi yang ikut
//     terbundel ke dist + caniuse-lite CC-BY-4.0) dan file LICENSE di
//     frontend/node_modules/<paket>/ (teks lisensi disalin apa adanya).
//   - Go: daftar modul di go.mod; teks LICENSE diambil dari module cache
//     lokal (GOMODCACHE atau ~/go/pkg/mod) bila ada. Jalankan
//     `go mod download` dulu agar teks lisensi Go ikut lengkap; modul
//     yang teksnya tidak ditemukan ditandai jelas di hasil + peringatan.
//
// Pemakaian (setelah npm ci dan go mod download):
//   node scripts/generate-third-party-notices.mjs
// Jalankan ulang setiap kali dependensi berubah, lalu commit hasilnya.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'docs', 'THIRD_PARTY_NOTICES.md');

function teksLisensi(dir) {
  if (!existsSync(dir)) return null;
  const berkas = readdirSync(dir)
    .filter((f) => /^(licen[cs]e|notice|copying)/i.test(f))
    .sort();
  if (berkas.length === 0) return null;
  return berkas
    .map((f) => readFileSync(join(dir, f), 'utf8').trim())
    .join('\n\n');
}

const bagian = [];
bagian.push(`# Pemberitahuan pihak ketiga (Third-Party Notices)

Lexosflow dilisensikan di bawah Apache License 2.0 (lihat \`LICENSE\` dan
\`NOTICE\`). Aplikasi ini menyertakan komponen pihak ketiga berikut;
hak cipta masing-masing komponen tetap milik pemiliknya dan lisensinya
berlaku sebagaimana tertulis di bawah ini.

Berkas ini dihasilkan oleh \`scripts/generate-third-party-notices.mjs\`
dari \`frontend/package-lock.json\`, \`go.mod\`, dan teks LICENSE paket
yang terpasang. Jangan disunting manual; jalankan ulang skripnya setelah
dependensi berubah.
`);

// --- Frontend -------------------------------------------------------------
const lock = JSON.parse(readFileSync(join(root, 'frontend', 'package-lock.json'), 'utf8'));
const paketFrontend = Object.entries(lock.packages)
  .filter(([path, info]) => path.startsWith('node_modules/') && (!info.dev || path === 'node_modules/caniuse-lite'))
  .map(([path, info]) => ({ nama: path.slice('node_modules/'.length), ...info }))
  .sort((a, b) => a.nama.localeCompare(b.nama));

bagian.push('## Komponen frontend (terbundel ke aplikasi)\n');
for (const p of paketFrontend) {
  const catatan = p.nama === 'caniuse-lite'
    ? '\n\n> Data caniuse-lite dipakai saat build (browserslist); lisensinya CC-BY-4.0 sehingga atribusi ini disertakan.'
    : '';
  const teks = teksLisensi(join(root, 'frontend', 'node_modules', p.nama));
  bagian.push(
    `### ${p.nama} ${p.version} — ${p.license ?? 'lisensi tidak tercatat di lockfile'}${catatan}\n\n` +
      (teks
        ? '```text\n' + teks + '\n```\n'
        : '> Teks LICENSE tidak ditemukan di node_modules; jalankan `npm ci` lalu hasilkan ulang berkas ini.\n'),
  );
}

// --- Go -------------------------------------------------------------------
// Escape huruf besar ala module cache Go: A -> !a.
const escapeMod = (s) => s.replace(/[A-Z]/g, (c) => '!' + c.toLowerCase());
const modCache = process.env.GOMODCACHE || join(homedir(), 'go', 'pkg', 'mod');
const goMod = readFileSync(join(root, 'go.mod'), 'utf8');
const modulGo = [...goMod.matchAll(/^\s*([\w./~@-]+)\s+(v[\w.+-]+)/gm)]
  .map((m) => ({ nama: m[1], versi: m[2] }))
  .sort((a, b) => a.nama.localeCompare(b.nama));

bagian.push('## Modul Go (terkompilasi ke exe)\n');
let goTanpaTeks = 0;
for (const m of modulGo) {
  const dir = join(modCache, `${escapeMod(m.nama)}@${m.versi}`);
  const teks = teksLisensi(dir);
  if (!teks) goTanpaTeks += 1;
  bagian.push(
    `### ${m.nama} ${m.versi}\n\n` +
      (teks
        ? '```text\n' + teks + '\n```\n'
        : '> Teks LICENSE tidak ada di module cache lokal saat berkas ini dihasilkan. ' +
          'Jalankan `go mod download` lalu hasilkan ulang dengan ' +
          '`node scripts/generate-third-party-notices.mjs` agar teks lisensinya ikut.\n'),
  );
}

writeFileSync(out, bagian.join('\n'));
console.log(`[OK] ${out} ditulis (${paketFrontend.length} paket frontend, ${modulGo.length} modul Go).`);
if (goTanpaTeks > 0) {
  console.error(`[!] ${goTanpaTeks} modul Go tanpa teks LICENSE di module cache — jalankan go mod download lalu ulangi.`);
}
