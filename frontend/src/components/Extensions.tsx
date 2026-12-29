import { useEffect, useState } from 'react';
import { ArrowUp, ArrowDown, Trash2, Plus, ScanSearch, Download, Bell, FolderSearch } from 'lucide-react';
import { useApp } from '../ctx';
import { bridge } from '../bridge';
import {
  EXT_META, uid, now, mdToHtml, newTask, fmtTime,
  type ExtId, type DesignBlock, type VibeFinding,
} from '../state';
import { Badge, Empty, Field, Toggle } from './ui';

const UICRAFT_ITEMS = [
  'Kontras teks ≥ 4.5:1 di tema gelap & terang',
  'Semua tombol punya state hover/focus/disabled yang terlihat',
  'State loading, kosong, dan error dirancang (bukan layar blank)',
  'Target sentuh/klik minimal 36px, jarak antar aksi destruktif cukup',
  'Tipografi: satu skala ukuran, hierarki judul jelas',
  'Spacing konsisten kelipatan 4/8px',
  'Tidak ada tombol mati / fitur palsu',
  'Bisa dipakai keyboard: fokus terlihat, urutan tab masuk akal',
  'Responsif di jendela sempit (sidebar jadi rail)',
  'Ikon konsisten satu set, label teks untuk aksi penting',
];

export default function Extensions({ focus }: { focus: ExtId | null }) {
  const { state, project, per, update, approve, notify, hasKey, navigate, addActivity } = useApp();
  const [selected, setSelected] = useState<ExtId>(focus ?? 'prd');
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (focus) setSelected(focus); }, [focus]);

  if (!project || !per) return <Empty title="Belum ada proyek aktif">Tambahkan proyek lewat pemilih proyek di bilah atas.</Empty>;
  const ext = per.extensions;
  const selectedEnabled = state.settings.extensionsEnabled[selected];
  const sim = bridge.isPreview() ? '[simulasi] ' : '';
  /** Ekstensi nonaktif: aksinya benar-benar tidak jalan, bukan hanya tab disembunyikan. */
  const requireEnabled = (id: ExtId): boolean => {
    if (state.settings.extensionsEnabled[id]) return true;
    notify(`Ekstensi ${EXT_META.find((m) => m.id === id)?.label ?? id} nonaktif — aktifkan dulu untuk menjalankan aksinya.`);
    return false;
  };
  const patchExt = (fn: (e: typeof ext) => void) => update((d) => { fn(d.perProject[project.id].extensions); });
  const toggleExt = (id: ExtId, v: boolean) => update((d) => { d.settings.extensionsEnabled[id] = v; });

  /* ---------- PRD ---------- */
  const generatePrd = () => {
    if (!requireEnabled('prd')) return;
    const brief = (ext.prd.brief ?? '').trim();
    if (!brief) { notify('Isi brief dulu.'); return; }
    const sentences = brief.split(/[.\n]/).map((s) => s.trim()).filter((s) => s.length > 8);
    const fitur = sentences.slice(0, 6);
    const md = [
      `# PRD — ${project.name}`, '',
      '## 1. Ringkasan', brief, '',
      '## 2. Persona',
      '- Pengguna utama: orang yang masalahnya disebut di brief, memakai produk tiap hari kerja.',
      '- Pengguna sekunder: admin/pemilik yang memantau hasil dan mengatur akses.', '',
      '## 3. Fitur inti',
      ...(fitur.length ? fitur.map((f, i) => `- F${i + 1}: ${f}`) : ['- F1: (turunkan dari brief)']),
      '- Setiap fitur wajib punya acceptance criteria yang bisa diuji.', '',
      '## 4. Milestone',
      '- M1: Fondasi + alur utama paling sempit yang berfungsi ujung-ke-ujung.',
      '- M2: Fitur inti lengkap + penanganan error/kosong.',
      '- M3: Poles, tes regresi, dokumentasi, rilis.', '',
      '## 5. Risiko',
      '- Scope melebar: kunci M1 sebelum menambah fitur.',
      '- Data/keamanan: validasi di server, secret tidak di kode.',
      '- Ketergantungan eksternal: siapkan mode degradasi yang jujur.', '',
      '## 6. Di luar cakupan', '- Hal yang tidak disebut brief sampai M1 terbukti.',
    ].join('\n');
    patchExt((e) => { e.prd.markdown = md; });
    notify('PRD dihasilkan secara lokal dari brief (tanpa API).');
  };
  const savePrd = async () => {
    if (!requireEnabled('prd')) return;
    if (!ext.prd.markdown) return;
    if (!(await approve('Simpan PRD.md?', `Menulis PRD.md ke folder proyek ${project.path} (menimpa bila sudah ada).`))) return;
    try { await bridge.writeFile(project.path, 'PRD.md', ext.prd.markdown); notify(`${sim}PRD.md tersimpan di proyek.`); addActivity('PRD.md disimpan dari ekstensi PRD.'); }
    catch (e) { notify(`Gagal menyimpan: ${(e as Error).message}`); }
  };

  /* ---------- Vibe Guard ---------- */
  const scanVibe = async () => {
    if (!requireEnabled('vibe')) return;
    setBusy(true);
    const patterns: [string, string][] = [
      ['console.log', 'console-log'], ['TODO', 'todo'], ['FIXME', 'todo'],
      ['apiKey', 'kemungkinan-secret'], ['secret', 'kemungkinan-secret'], ['eval(', 'eval'],
    ];
    const findings: VibeFinding[] = [];
    try {
      for (const [q, rule] of patterns) {
        const hits = await bridge.searchFiles(project.path, q, 'content');
        for (const h of hits) findings.push({ rel: h.rel, line: h.line ?? 0, rule, preview: h.preview ?? q });
      }
      patchExt((e) => { e.vibe.findings = findings; e.vibe.scannedAt = now(); });
      notify(`${sim}Vibe Guard: ${findings.length} temuan.`);
    } catch (e) { notify(`Scan gagal: ${(e as Error).message}`); }
    finally { setBusy(false); }
  };

  /* ---------- UI Craft ---------- */
  const saveDesignMd = async () => {
    if (!requireEnabled('uicraft')) return;
    const checks = ext.uicraft.checks ?? {};
    const md = ['# DESIGN.md — ' + project.name, '',
      'Konteks desain per proyek (ekstensi UI Craft Lexosflow).', '',
      '## Checklist kualitas UI',
      ...UICRAFT_ITEMS.map((item) => `- [${checks[item] ? 'x' : ' '}] ${item}`), '',
      `Aksen: ${state.settings.accent} · Kepadatan: ${state.settings.density}`].join('\n');
    if (!(await approve('Simpan DESIGN.md?', `Menulis .lexosflow/ui/DESIGN.md di ${project.path}.`))) return;
    try {
      await bridge.fileOp('mkdir', project.path, '.lexosflow', '');
      await bridge.fileOp('mkdir', project.path, '.lexosflow/ui', '');
      await bridge.writeFile(project.path, '.lexosflow/ui/DESIGN.md', md);
      notify(`${sim}DESIGN.md tersimpan.`);
    } catch (e) { notify(`Gagal: ${(e as Error).message}`); }
  };

  /* ---------- Design canvas ---------- */
  const blocks: DesignBlock[] = ext.design.blocks ?? [];
  const setBlocks = (b: DesignBlock[]) => patchExt((e) => { e.design.blocks = b; });
  const saveDesignHtml = async () => {
    if (!requireEnabled('design')) return;
    const html = ['<!doctype html><html lang="id"><head><meta charset="utf-8"><title>Design — ' + project.name + '</title></head>',
      '<body style="font-family:system-ui;background:#111;color:#eee;margin:0;padding:24px">',
      ...blocks.map((b) => `<section style="background:${b.color};width:${b.width}%;border-radius:12px;padding:20px;margin:0 auto 16px">${b.text.replace(/</g, '&lt;')}</section>`),
      '</body></html>'].join('\n');
    if (!(await approve('Simpan design.html?', `Menulis design.html ke ${project.path}.`))) return;
    try { await bridge.writeFile(project.path, 'design.html', html); notify(`${sim}design.html tersimpan.`); }
    catch (e) { notify(`Gagal: ${(e as Error).message}`); }
  };

  /* ---------- Rewrite ---------- */
  const scanRewrite = async () => {
    if (!requireEnabled('rewrite')) return;
    const ref = ext.rewrite.refPath;
    if (!ref) { notify('Pilih folder referensi dulu.'); return; }
    setBusy(true);
    try {
      const files: string[] = [];
      const walk = async (rel: string, depth: number) => {
        if (depth > 3 || files.length > 400) return;
        const entries = await bridge.listDir(ref, rel);
        for (const e of entries) {
          if (e.isDir) await walk(e.rel, depth + 1);
          else files.push(e.rel);
        }
      };
      await walk('', 0);
      const byExt = new Map<string, number>();
      for (const f of files) { const x = f.includes('.') ? '.' + f.split('.').pop() : '(tanpa ekstensi)'; byExt.set(x, (byExt.get(x) ?? 0) + 1); }
      const keyFiles = files.filter((f) => /(^|\/)(README|package\.json|main\.|index\.|app\.|PRD)/i.test(f)).slice(0, 12);
      const report = [
        `Referensi: ${ref}`,
        `Total file terpindai (kedalaman ≤3): ${files.length}`,
        'Komposisi ekstensi: ' + [...byExt.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ×${v}`).join(', '),
        'File kunci:', ...keyFiles.map((f) => `- ${f}`),
        '', 'Kemampuan yang terpetakan (dari struktur, bukan menyalin kode):',
        ...[...byExt.keys()].slice(0, 6).map((x) => `- Modul ${x} — pelajari polanya, tulis implementasi orisinal`),
      ].join('\n');
      patchExt((e) => { e.rewrite.report = report; });
      notify(`${sim}Pemetaan referensi selesai.`);
    } catch (e) { notify(`Scan referensi gagal: ${(e as Error).message}`); }
    finally { setBusy(false); }
  };
  const rewriteToBacklog = () => {
    if (!requireEnabled('rewrite')) return;
    const lines = (ext.rewrite.report ?? '').split('\n').filter((l) => l.startsWith('- Modul'));
    if (!lines.length) { notify('Jalankan pemetaan dulu.'); return; }
    update((d) => {
      const pp = d.perProject[project.id];
      for (const l of lines) pp.tasks.push(newTask(pp.tasks, { title: `Rewrite: ${l.replace('- ', '')}`, status: 'backlog', agentCtx: 'Referensi read-only; implementasi orisinal, jangan menyalin kode/aset.' }));
    });
    notify(`${lines.length} draft task Rewrite masuk Backlog.`);
    navigate('board');
  };

  /* ---------- Notion (ekspor lokal) ---------- */
  const exportNotion = async () => {
    if (!requireEnabled('notion')) return;
    const cols = ['backlog', 'queue', 'inprogress', 'waiting', 'done', 'archived'] as const;
    const md = [`# Board ${project.name} — ekspor untuk Notion`, '',
      '_Ekspor Markdown lokal dari Lexosflow; bukan sinkronisasi OAuth Notion. Impor file ini ke Notion secara manual._', '',
      ...cols.flatMap((c) => [`## ${c}`, ...per.tasks.filter((t) => t.status === c)
        .map((t) => `- [${t.status === 'done' ? 'x' : ' '}] ${t.ticket} ${t.title} (${t.priority})`), ''])].join('\n');
    const path = await bridge.saveTextFile(`board-${project.name}-notion.md`, md);
    if (path) { patchExt((e) => { e.notion.lastExportAt = now(); }); notify(`${sim}Diekspor: ${path}`); }
  };

  const waiting = per.tasks.filter((t) => t.status === 'waiting');
  const reminders = ext.companion.reminders ?? [];

  return (
    <div className="page">
      <div className="toolbar"><strong>Extensions</strong>
        <span className="hint">Ekstensi nonaktif benar-benar tidak bisa menjalankan aksinya (tombol di panelnya nonaktif), bukan hanya tab disembunyikan. Menonaktifkan tidak menghapus data.</span></div>
      <div className="ext-grid">
        {EXT_META.map((m) => (
          <article key={m.id} className={`ext-card${selected === m.id ? ' active' : ''}`}
            role="button" tabIndex={0} aria-label={`Pilih ekstensi ${m.label}`}
            onKeyDown={(e) => {
              if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                e.preventDefault(); setSelected(m.id);
              }
            }}
            onClick={() => setSelected(m.id)}>
            <div className="row-between"><strong>{m.label}</strong>
              <span onClick={(e) => e.stopPropagation()}>
                <Toggle label={`Aktifkan ${m.label}`} checked={state.settings.extensionsEnabled[m.id]} onChange={(v) => toggleExt(m.id, v)} />
              </span>
            </div>
            <p className="hint">{m.desc}</p>
            <Badge tone={state.settings.extensionsEnabled[m.id] ? 'ok' : 'info'}>{state.settings.extensionsEnabled[m.id] ? 'aktif' : 'nonaktif'}</Badge>
          </article>
        ))}
      </div>

      <section className="panel">
        <h3>{EXT_META.find((m) => m.id === selected)?.label}</h3>
        {!selectedEnabled && (
          <div className="banner banner-warn">
            <span className="grow">Ekstensi ini nonaktif — semua aksi di panel ini tidak jalan sampai diaktifkan.</span>
            <button className="btn btn-small btn-accent" onClick={() => toggleExt(selected, true)}>
              Aktifkan {EXT_META.find((m) => m.id === selected)?.label}
            </button>
          </div>
        )}
        <fieldset className="ext-fieldset" disabled={!selectedEnabled}
          aria-label={selectedEnabled ? undefined : 'Panel ekstensi nonaktif'}>

        {selected === 'prd' && (
          <div>
            <Field label="Brief produk">
              <textarea rows={4} value={ext.prd.brief ?? ''} placeholder="Masalah, pengguna, fitur yang diinginkan…"
                onChange={(e) => patchExt((x) => { x.prd.brief = e.target.value; })} />
            </Field>
            <div className="row">
              <button className="btn btn-accent btn-small" onClick={generatePrd}>Generate node PRD (lokal)</button>
              <button className="btn btn-small" disabled={!ext.prd.markdown} onClick={() => void savePrd()}>Simpan PRD.md (persetujuan)</button>
            </div>
            {ext.prd.markdown && <div className="md-preview bordered" dangerouslySetInnerHTML={{ __html: mdToHtml(ext.prd.markdown) }} />}
          </div>
        )}

        {selected === 'vibe' && (
          <div>
            <div className="row-wrap">
              <span>Level:</span>
              {(['Nudge', 'Guarded', 'Strict'] as const).map((lvl) => (
                <button key={lvl} className={`btn btn-small${state.settings.vibeLevel === lvl ? ' btn-accent' : ''}`}
                  aria-pressed={state.settings.vibeLevel === lvl}
                  onClick={() => update((d) => { d.settings.vibeLevel = lvl; })}>{lvl}</button>
              ))}
              <button className="btn btn-small btn-accent" disabled={busy} onClick={() => void scanVibe()}><ScanSearch size={14} /> Scan proyek</button>
              {ext.vibe.scannedAt && <span className="hint">terakhir {fmtTime(ext.vibe.scannedAt)}</span>}
            </div>
            <p className="hint">Guarded/Strict menampilkan banner peringatan di Chat & Board. Scan mencari pola secret/TODO/console.log/eval di isi file.</p>
            {(ext.vibe.findings ?? []).map((f, i) => (
              <div key={i} className="row finding">
                <Badge tone={f.rule.includes('secret') || f.rule === 'eval' ? 'danger' : 'warn'}>{f.rule}</Badge>
                <span className="mono">{f.rel}:{f.line}</span><span className="hint grow">{f.preview}</span>
              </div>
            ))}
            {!ext.vibe.scannedAt && <p className="hint">Belum dipindai — status kebersihan belum diketahui. Tekan Scan proyek.</p>}
            {ext.vibe.scannedAt && ext.vibe.findings && !ext.vibe.findings.length && (
              <p className="hint">Tidak ada temuan pada scan terakhir ({fmtTime(ext.vibe.scannedAt)}){bridge.isPreview() ? ' [simulasi]' : ''} — bersih menurut pola yang dipindai.</p>
            )}
          </div>
        )}

        {selected === 'uicraft' && (
          <div>
            {UICRAFT_ITEMS.map((item) => (
              <label key={item} className="row check-row">
                <input type="checkbox" checked={!!ext.uicraft.checks?.[item]}
                  onChange={(e) => patchExt((x) => { x.uicraft.checks = { ...(x.uicraft.checks ?? {}), [item]: e.target.checked }; })} />
                <span>{item}</span>
              </label>
            ))}
            <p className="hint">{Object.values(ext.uicraft.checks ?? {}).filter(Boolean).length}/{UICRAFT_ITEMS.length} terpenuhi.</p>
            <button className="btn btn-small btn-accent" onClick={() => void saveDesignMd()}>Simpan .lexosflow/ui/DESIGN.md (persetujuan)</button>
          </div>
        )}

        {selected === 'design' && (
          <div>
            <div className="row">
              <button className="btn btn-small" onClick={() => setBlocks([...blocks, { id: uid(), text: 'Blok baru', color: '#2a3350', width: 80 }])}><Plus size={14} /> Tambah blok</button>
              <button className="btn btn-small btn-accent" disabled={!blocks.length} onClick={() => void saveDesignHtml()}>Simpan design.html (persetujuan)</button>
            </div>
            <div className="design-canvas">
              {blocks.map((b, i) => (
                <div key={b.id} className="design-block" style={{ background: b.color, width: `${b.width}%` }}>
                  <input aria-label="Teks blok desain" value={b.text} onChange={(e) => setBlocks(blocks.map((x) => x.id === b.id ? { ...x, text: e.target.value } : x))} />
                  <span className="row">
                    <input type="color" value={b.color} aria-label="Warna blok" onChange={(e) => setBlocks(blocks.map((x) => x.id === b.id ? { ...x, color: e.target.value } : x))} />
                    <input type="range" min={30} max={100} value={b.width} aria-label="Lebar blok" onChange={(e) => setBlocks(blocks.map((x) => x.id === b.id ? { ...x, width: Number(e.target.value) } : x))} />
                    <button className="icon-btn" title="Geser naik" aria-label="Geser blok naik" disabled={i === 0} onClick={() => { const n = [...blocks]; [n[i - 1], n[i]] = [n[i], n[i - 1]]; setBlocks(n); }}><ArrowUp size={13} /></button>
                    <button className="icon-btn" title="Geser turun" aria-label="Geser blok turun" disabled={i === blocks.length - 1} onClick={() => { const n = [...blocks]; [n[i + 1], n[i]] = [n[i], n[i + 1]]; setBlocks(n); }}><ArrowDown size={13} /></button>
                    <button className="icon-btn" title="Hapus blok" aria-label="Hapus blok desain" onClick={() => setBlocks(blocks.filter((x) => x.id !== b.id))}><Trash2 size={13} /></button>
                  </span>
                </div>
              ))}
              {!blocks.length && <p className="hint">Canvas kosong — tambah blok untuk menyusun section.</p>}
            </div>
          </div>
        )}

        {selected === 'rewrite' && (
          <div>
            <div className="row">
              <input className="grow mono" aria-label="Path folder referensi" placeholder="Path folder referensi (read-only)" value={ext.rewrite.refPath ?? ''}
                onChange={(e) => patchExt((x) => { x.rewrite.refPath = e.target.value; })} />
              <button className="btn btn-small" onClick={async () => {
                const p = await bridge.pickFolder();
                if (p) patchExt((x) => { x.rewrite.refPath = p; });
              }}><FolderSearch size={14} /> Pilih folder</button>
              <button className="btn btn-small btn-accent" disabled={busy} onClick={() => void scanRewrite()}>Petakan kemampuan</button>
            </div>
            <p className="hint">Referensi hanya dibaca untuk memetakan kemampuan; implementasi ditulis orisinal, bukan menyalin kode/aset.</p>
            {ext.rewrite.report && <>
              <pre className="log-box">{ext.rewrite.report}</pre>
              <button className="btn btn-small btn-accent" onClick={rewriteToBacklog}>Buat draft task ke Backlog</button>
            </>}
          </div>
        )}

        {selected === 'notion' && (
          <div>
            <p>Ekspor board proyek ini menjadi Markdown yang bisa diimpor manual ke Notion.</p>
            <p className="banner">Label jujur: ini ekspor lokal, <strong>bukan</strong> sinkronisasi OAuth Notion dua arah.</p>
            {ext.notion.lastExportAt && <p className="hint">Ekspor terakhir: {fmtTime(ext.notion.lastExportAt)}</p>}
            <button className="btn btn-small btn-accent" onClick={() => void exportNotion()}><Download size={14} /> Export board Markdown</button>
          </div>
        )}

        {selected === 'companion' && (
          <div>
            <p className="banner">Companion versi ini: panel status + pengingat. <strong>Tanpa vision</strong> (tidak melihat layar) dan tanpa jendela melayang.</p>
            <div className="grid-2">
              <div>
                <h4>Status</h4>
                <p className="hint">Proyek: {project.name}<br />
                  Mode: {hasKey ? `API (${state.settings.model})` : 'lokal (belum ada API key)'}<br />
                  Queue: {per.tasks.filter((t) => t.status === 'queue').length} · In Progress: {per.tasks.filter((t) => t.status === 'inprogress').length}</p>
                <h4>Menunggu persetujuan Anda ({waiting.length})</h4>
                {waiting.map((t) => <p key={t.id}><button className="link-btn" onClick={() => navigate('board')}>{t.ticket} — {t.title}</button></p>)}
                {!waiting.length && <p className="hint">Tidak ada yang menunggu.</p>}
              </div>
              <div>
                <h4><Bell size={14} /> Pengingat</h4>
                {reminders.map((r, i) => (
                  <div key={i} className="row"><span className="grow">{r}</span>
                    <button className="icon-btn" aria-label="Hapus pengingat" onClick={() => patchExt((x) => { x.companion.reminders = reminders.filter((_, j) => j !== i); })}><Trash2 size={13} /></button>
                  </div>
                ))}
                <button className="btn btn-small" onClick={() => {
                  const v = window.prompt('Pengingat baru');
                  if (v?.trim()) patchExt((x) => { x.companion.reminders = [...reminders, v.trim()]; });
                }}><Plus size={14} /> Tambah pengingat</button>
              </div>
            </div>
          </div>
        )}
        </fieldset>
      </section>
    </div>
  );
}
