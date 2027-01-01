package projectctx

// Penulisan file proyek oleh agent (v2.4.0): write_file (buat baru / timpa
// penuh) dan edit_file (ganti potongan persis). Alurnya dua tahap agar UI
// bisa meminta izin pengguna dengan pratinjau diff SEBELUM file berubah:
//
//	plan, err := PlanWrite(root, rel, content) // validasi + diff, belum menulis
//	// ... tampilkan plan.Diff, tunggu izin pengguna ...
//	err = plan.Apply(root)                     // baru menulis (atomik)
//
// Keamanan:
//   - Path guard sama ketatnya dengan baca: hanya di dalam root proyek,
//     tolak ../, absolut, dan symlink yang keluar root. Menulis menembus
//     symlink file ditolak; folder induk dibuat bila perlu (di dalam root).
//   - File sensitif (IsSensitive) TIDAK boleh ditulis/ditimpa sama sekali,
//     tanpa jalur izin. Path di dalam .git juga ditolak mutlak.
//   - Konten dibatasi MaxWriteBytes dan tidak boleh binary.
//   - Apply memeriksa ulang isi file saat ini sama dengan isi saat rencana
//     dibuat; bila file berubah selama menunggu izin, Apply gagal jelas
//     dan tidak menulis apa pun (diff yang disetujui sudah basi).
//   - Tulis atomik: file sementara di folder yang sama lalu rename.

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// MaxWriteBytes adalah batas konten write_file / hasil edit_file.
const MaxWriteBytes = 500 << 10 // 500 KB

// Diff pratinjau TIDAK dipotong: persetujuan pengguna wajib melihat
// perubahan utuh (isi dibatasi MaxWriteBytes, jadi diff terikat).

// WritePlan adalah rencana penulisan yang sudah divalidasi dan dilengkapi
// diff pratinjau, tetapi belum diterapkan ke disk.
type WritePlan struct {
	Rel   string // path relatif ternormalisasi
	IsNew bool   // file belum ada (akan dibuat, termasuk folder induk)
	Diff  string // diff terpadu UTUH (tidak dipotong); file baru ditandai
	// BaseSHA256/NewSHA256 mengikat persetujuan ke isi persis yang
	// dipratinjau; BaseBytes/NewBytes ukuran isi lama/baru.
	BaseSHA256 string
	NewSHA256  string
	BaseBytes  int
	NewBytes   int

	baseContent string // isi saat rencana dibuat ("" bila baru)
	newContent  string
	exists      bool
	mode        os.FileMode
}

func (p *WritePlan) fillHashes() {
	base := sha256.Sum256([]byte(p.baseContent))
	next := sha256.Sum256([]byte(p.newContent))
	p.BaseSHA256 = hex.EncodeToString(base[:])
	p.NewSHA256 = hex.EncodeToString(next[:])
	p.BaseBytes = len(p.baseContent)
	p.NewBytes = len(p.newContent)
}

// PlanWrite memvalidasi penulisan penuh content ke rel dan menyusun diff
// terhadap isi sekarang (atau menandai file baru). Belum menulis apa pun.
func PlanWrite(root, rel, content string) (WritePlan, error) {
	clean, rootAbs, target, exists, err := prepareWrite(root, rel)
	if err != nil {
		return WritePlan{}, err
	}
	if len(content) > MaxWriteBytes {
		return WritePlan{}, fmt.Errorf("konten terlalu besar untuk ditulis: %d byte (maks %d KB)", len(content), MaxWriteBytes>>10)
	}
	if looksBinary([]byte(content)) {
		return WritePlan{}, fmt.Errorf("konten untuk %s terdeteksi binary; hanya teks yang boleh ditulis", clean)
	}
	plan := WritePlan{Rel: clean, IsNew: !exists, exists: exists, newContent: content, mode: 0o644}
	if exists {
		base, mode, err := readExistingForWrite(target, clean)
		if err != nil {
			return WritePlan{}, err
		}
		plan.baseContent = base
		plan.mode = mode
	}
	plan.Diff = unifiedDiff(clean, plan.baseContent, content, plan.IsNew)
	plan.fillHashes()
	_ = rootAbs
	return plan, nil
}

// PlanEdit memvalidasi penggantian potongan persis oldText -> newText di
// file rel yang sudah ada. Gagal jelas (tanpa mengubah apa pun) bila file
// tidak ada, oldText kosong, tidak ditemukan, atau muncul lebih dari sekali
// (ambigu). Belum menulis apa pun.
func PlanEdit(root, rel, oldText, newText string) (WritePlan, error) {
	clean, _, target, exists, err := prepareWrite(root, rel)
	if err != nil {
		return WritePlan{}, err
	}
	if !exists {
		return WritePlan{}, fmt.Errorf("file tidak ditemukan di proyek: %s (edit_file hanya untuk file yang sudah ada; gunakan write_file untuk membuat baru)", clean)
	}
	if oldText == "" {
		return WritePlan{}, errors.New("oldText kosong; sebutkan potongan teks persis yang ingin diganti")
	}
	base, mode, err := readExistingForWrite(target, clean)
	if err != nil {
		return WritePlan{}, err
	}
	switch count := strings.Count(base, oldText); {
	case count == 0:
		return WritePlan{}, fmt.Errorf("oldText tidak ditemukan di %s; file tidak diubah. Baca file dulu lalu salin potongan persisnya", clean)
	case count > 1:
		return WritePlan{}, fmt.Errorf("oldText muncul %d kali di %s (ambigu); file tidak diubah. Sertakan konteks sekitarnya agar potongan unik", count, clean)
	}
	content := strings.Replace(base, oldText, newText, 1)
	if len(content) > MaxWriteBytes {
		return WritePlan{}, fmt.Errorf("hasil edit terlalu besar: %d byte (maks %d KB)", len(content), MaxWriteBytes>>10)
	}
	if looksBinary([]byte(newText)) {
		return WritePlan{}, fmt.Errorf("newText untuk %s terdeteksi binary; hanya teks yang boleh ditulis", clean)
	}
	plan := WritePlan{
		Rel: clean, IsNew: false, exists: true,
		baseContent: base, newContent: content, mode: mode,
		Diff: unifiedDiff(clean, base, content, false),
	}
	plan.fillHashes()
	return plan, nil
}

// prepareWrite menjalankan guard bersama write/edit: normalisasi path,
// tolak sensitif dan .git, pastikan target (atau leluhur terdekatnya yang
// sudah ada) berada di dalam root terevaluasi, dan tolak target symlink.
func prepareWrite(root, rel string) (clean, rootAbs, target string, exists bool, err error) {
	rootAbs, err = resolveRoot(root)
	if err != nil {
		return "", "", "", false, err
	}
	clean, err = NormalizeRel(rel)
	if err != nil {
		return "", "", "", false, err
	}
	if IsSensitive(clean) {
		return "", "", "", false, fmt.Errorf("%w: %s tidak boleh ditulis atau ditimpa oleh agent sama sekali", ErrSensitive, clean)
	}
	for _, seg := range strings.Split(clean, "/") {
		if seg == ".git" {
			return "", "", "", false, fmt.Errorf("path di dalam .git tidak boleh ditulis oleh agent: %s", clean)
		}
	}
	target = filepath.Join(rootAbs, filepath.FromSlash(clean))
	if info, lerr := os.Lstat(target); lerr == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return "", "", "", false, fmt.Errorf("path adalah symlink dan tidak boleh ditulis menembusnya: %s", clean)
		}
		if info.IsDir() {
			return "", "", "", false, fmt.Errorf("path adalah folder, bukan file: %s", clean)
		}
		// Hardlink alias ke file sensitif (atau file lain) tidak boleh
		// ditulis agent: inode yang sama berarti nama lain ikut berubah
		// pada penulisan in-place, dan rename atomik akan memutus tautan
		// diam-diam. Tolak mutlak seperti file sensitif.
		if isHardlinked(info, target) {
			return "", "", "", false, fmt.Errorf("%w: %s adalah hardlink (inode bersama, mungkin alias file sensitif) dan tidak boleh ditulis agent", ErrSensitive, clean)
		}
		exists = true
	} else if !os.IsNotExist(lerr) {
		return "", "", "", false, fmt.Errorf("path %s tidak bisa diperiksa: %w", clean, lerr)
	}
	// Leluhur terdekat yang sudah ada harus terevaluasi tetap di dalam root
	// (menolak folder induk symlink yang keluar proyek).
	ancestor := target
	for {
		if _, serr := os.Lstat(ancestor); serr == nil {
			break
		}
		parent := filepath.Dir(ancestor)
		if parent == ancestor {
			return "", "", "", false, fmt.Errorf("path tidak valid: %s", clean)
		}
		ancestor = parent
	}
	evaluated, err := filepath.EvalSymlinks(ancestor)
	if err != nil {
		return "", "", "", false, fmt.Errorf("path %s tidak bisa diperiksa: %w", clean, err)
	}
	evaluated = filepath.Clean(evaluated)
	if evaluated != rootAbs && !strings.HasPrefix(evaluated, rootAbs+string(filepath.Separator)) {
		return "", "", "", false, fmt.Errorf("path keluar dari folder proyek (symlink): %s", clean)
	}
	// Folder induk symlink ke folder sensitif (mis. tautan -> .ssh)
	// membuat target sebenarnya sensitif walau nama permintaan polos.
	if rest, rerr := filepath.Rel(ancestor, target); rerr == nil {
		evalTarget := filepath.Join(evaluated, rest)
		if relEval, rerr := filepath.Rel(rootAbs, evalTarget); rerr == nil &&
			IsSensitive(filepath.ToSlash(relEval)) {
			return "", "", "", false, fmt.Errorf("%w: %s menunjuk target sensitif %s dan tidak boleh ditulis agent", ErrSensitive, clean, filepath.ToSlash(relEval))
		}
	}
	return clean, rootAbs, target, exists, nil
}

// readExistingForWrite membaca isi file yang akan ditimpa/diedit untuk diff
// dan pemeriksaan perubahan. File binary atau terlalu besar ditolak.
func readExistingForWrite(target, clean string) (string, os.FileMode, error) {
	info, err := os.Stat(target)
	if err != nil {
		return "", 0, fmt.Errorf("file %s tidak bisa dibuka: %w", clean, err)
	}
	if info.Size() > MaxWriteBytes {
		return "", 0, fmt.Errorf("file %s terlalu besar untuk diedit agent: %d byte (maks %d KB)", clean, info.Size(), MaxWriteBytes>>10)
	}
	data, err := os.ReadFile(target)
	if err != nil {
		return "", 0, fmt.Errorf("file %s tidak bisa dibaca: %w", clean, err)
	}
	if looksBinary(data) {
		return "", 0, fmt.Errorf("%w: %s tidak bisa ditimpa/diedit sebagai teks", ErrBinary, clean)
	}
	return string(data), info.Mode().Perm(), nil
}

// Apply menerapkan rencana ke disk secara atomik (temp + rename), membuat
// folder induk bila perlu. Isi file diperiksa ulang: bila berubah sejak
// rencana dibuat (mis. selama menunggu izin), Apply gagal dan tidak
// menulis apa pun.
func (p WritePlan) Apply(root string) error {
	clean, rootAbs, target, exists, err := prepareWrite(root, p.Rel)
	if err != nil {
		return err
	}
	if clean != p.Rel {
		return fmt.Errorf("rencana tulis tidak cocok dengan path: %s", p.Rel)
	}
	if p.exists != exists {
		if exists {
			return fmt.Errorf("file %s baru saja dibuat pihak lain sejak pratinjau; tidak ditimpa. Minta agent mengulang agar diff terbaru ditinjau", p.Rel)
		}
		return fmt.Errorf("file %s sudah dihapus sejak pratinjau; tidak dibuat ulang. Minta agent mengulang", p.Rel)
	}
	if exists {
		current, _, err := readExistingForWrite(target, p.Rel)
		if err != nil {
			return err
		}
		if current != p.baseContent {
			return fmt.Errorf("file %s berubah sejak pratinjau diff; tidak ditimpa. Minta agent mengulang agar diff terbaru ditinjau", p.Rel)
		}
	}
	_ = rootAbs
	dir := filepath.Dir(target)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("membuat folder induk untuk %s: %w", p.Rel, err)
	}
	// Folder induk yang baru dibuat mengikuti guard leluhur di atas; periksa
	// sekali lagi hasil akhirnya tetap di dalam root (symlink balapan).
	if evaluated, err := filepath.EvalSymlinks(dir); err == nil {
		rootEval, rerr := resolveRoot(root)
		if rerr != nil {
			return rerr
		}
		if evaluated != rootEval && !strings.HasPrefix(filepath.Clean(evaluated), rootEval+string(filepath.Separator)) {
			return fmt.Errorf("path keluar dari folder proyek (symlink): %s", p.Rel)
		}
	}
	tmp, err := os.CreateTemp(dir, ".lexosflow-write-*")
	if err != nil {
		return fmt.Errorf("menulis %s: %w", p.Rel, err)
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName) // no-op setelah rename berhasil
	if _, err := tmp.WriteString(p.newContent); err != nil {
		tmp.Close()
		return fmt.Errorf("menulis %s: %w", p.Rel, err)
	}
	mode := p.mode
	if mode == 0 {
		mode = 0o644
	}
	if err := tmp.Chmod(mode); err != nil {
		tmp.Close()
		return fmt.Errorf("menulis %s: %w", p.Rel, err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("menulis %s: %w", p.Rel, err)
	}
	if err := os.Rename(tmpName, target); err != nil {
		return fmt.Errorf("menulis %s: %w", p.Rel, err)
	}
	return nil
}

// WriteFile menulis content ke rel (buat baru / timpa penuh) dalam satu
// langkah. Pemanggil yang butuh izin pengguna memakai PlanWrite + Apply.
func WriteFile(root, rel, content string) error {
	plan, err := PlanWrite(root, rel, content)
	if err != nil {
		return err
	}
	return plan.Apply(root)
}

// EditFile mengganti potongan persis oldText -> newText di rel dalam satu
// langkah. Pemanggil yang butuh izin pengguna memakai PlanEdit + Apply.
func EditFile(root, rel, oldText, newText string) error {
	plan, err := PlanEdit(root, rel, oldText, newText)
	if err != nil {
		return err
	}
	return plan.Apply(root)
}

// --- Diff terpadu terbatas ---

// unifiedDiff menyusun diff terpadu sederhana (konteks 3 baris) antara isi
// lama dan baru, UTUH tanpa pemotongan agar persetujuan tidak buta.
// File baru ditandai pada header.
func unifiedDiff(rel, oldContent, newContent string, isNew bool) string {
	var sb strings.Builder
	if isNew {
		fmt.Fprintf(&sb, "--- /dev/null (file baru)\n+++ b/%s\n", rel)
	} else {
		fmt.Fprintf(&sb, "--- a/%s\n+++ b/%s\n", rel, rel)
	}
	if oldContent == newContent {
		sb.WriteString("(tidak ada perubahan isi)\n")
		return sb.String()
	}
	oldLines := splitLines(oldContent)
	newLines := splitLines(newContent)
	ops := diffOps(oldLines, newLines)
	// Tandai baris yang dekat dengan perubahan untuk konteks.
	keep := make([]bool, len(ops))
	for i, op := range ops {
		if op.kind != ' ' {
			for j := max(0, i-3); j <= min(len(ops)-1, i+3); j++ {
				keep[j] = true
			}
		}
	}
	skipped := false
	for i, op := range ops {
		if !keep[i] {
			if !skipped {
				sb.WriteString("@@ ... @@\n")
				skipped = true
			}
			continue
		}
		skipped = false
		sb.WriteByte(op.kind)
		sb.WriteString(op.text)
		sb.WriteString("\n")
	}
	return sb.String()
}

type diffOp struct {
	kind byte // ' ', '-', '+'
	text string
}

func splitLines(s string) []string {
	if s == "" {
		return nil
	}
	lines := strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n")
	if lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	return lines
}

// diffOps menghitung operasi baris: awalan/akhiran sama dipangkas dulu,
// bagian tengah dihitung dengan LCS bila ukurannya wajar; bila terlalu
// besar, tengah ditampilkan sebagai blok hapus lalu blok tambah (tetap
// jujur sebagai pratinjau, dan pemotongan ditandai unifiedDiff).
func diffOps(oldLines, newLines []string) []diffOp {
	prefix := 0
	for prefix < len(oldLines) && prefix < len(newLines) && oldLines[prefix] == newLines[prefix] {
		prefix++
	}
	suffix := 0
	for suffix < len(oldLines)-prefix && suffix < len(newLines)-prefix &&
		oldLines[len(oldLines)-1-suffix] == newLines[len(newLines)-1-suffix] {
		suffix++
	}
	var ops []diffOp
	for _, l := range oldLines[:prefix] {
		ops = append(ops, diffOp{' ', l})
	}
	oldMid := oldLines[prefix : len(oldLines)-suffix]
	newMid := newLines[prefix : len(newLines)-suffix]
	if len(oldMid)*len(newMid) <= 250_000 {
		ops = append(ops, lcsOps(oldMid, newMid)...)
	} else {
		for _, l := range oldMid {
			ops = append(ops, diffOp{'-', l})
		}
		for _, l := range newMid {
			ops = append(ops, diffOp{'+', l})
		}
	}
	for _, l := range oldLines[len(oldLines)-suffix:] {
		ops = append(ops, diffOp{' ', l})
	}
	return ops
}

func lcsOps(oldLines, newLines []string) []diffOp {
	// dp[i][j] = panjang LCS oldLines[i:], newLines[j:].
	dp := make([][]int, len(oldLines)+1)
	for i := range dp {
		dp[i] = make([]int, len(newLines)+1)
	}
	for i := len(oldLines) - 1; i >= 0; i-- {
		for j := len(newLines) - 1; j >= 0; j-- {
			if oldLines[i] == newLines[j] {
				dp[i][j] = dp[i+1][j+1] + 1
			} else {
				dp[i][j] = max(dp[i+1][j], dp[i][j+1])
			}
		}
	}
	var ops []diffOp
	i, j := 0, 0
	for i < len(oldLines) && j < len(newLines) {
		switch {
		case oldLines[i] == newLines[j]:
			ops = append(ops, diffOp{' ', oldLines[i]})
			i++
			j++
		case dp[i+1][j] >= dp[i][j+1]:
			ops = append(ops, diffOp{'-', oldLines[i]})
			i++
		default:
			ops = append(ops, diffOp{'+', newLines[j]})
			j++
		}
	}
	for ; i < len(oldLines); i++ {
		ops = append(ops, diffOp{'-', oldLines[i]})
	}
	for ; j < len(newLines); j++ {
		ops = append(ops, diffOp{'+', newLines[j]})
	}
	return ops
}
