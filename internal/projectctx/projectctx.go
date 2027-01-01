// Package projectctx memberi agent bawaan Lexosflow akses BACA yang aman ke
// folder proyek yang sedang dibuka (v2.4.0): daftar file, baca file, dan
// cari teks, semuanya dengan path guard ketat.
//
// Keamanan:
//   - Semua path yang diminta wajib relatif terhadap root proyek. Path
//     absolut (termasuk bentuk Windows C:\... dan UNC \\...), traversal
//     ../, dan symlink yang menunjuk keluar root ditolak.
//   - File sensitif (.env*, *.pem, *.key, id_rsa*, *secret*, *credential*,
//     dan sejenisnya; lihat IsSensitive) TIDAK pernah dibaca tanpa izin
//     eksplisit pemanggil (allowSensitive=true), dan selalu dilewati oleh
//     SearchText. ListFiles tetap mencantumkan namanya agar agent tahu file
//     itu ada, tetapi isinya tidak pernah ikut.
//   - Folder berat/umumnya bukan sumber (node_modules, .git, vendor, dist,
//     build, ...) dan file binary dilewati listing/pencarian.
//   - .gitignore root dihormati secara sederhana: pola nama folder/file,
//     *.ext, pola berawalan / (jangkar root), pola folder berakhiran /, dan
//     negasi !. .gitignore di subfolder tidak dibaca (batas jujur).
//   - Semua keluaran dibatasi ukurannya dan pemotongan selalu ditandai
//     dengan jelas, tidak diam-diam.
package projectctx

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"
)

// Batas keluaran konteks proyek.
const (
	// MaxListEntries adalah jumlah entri maksimum ListFiles.
	MaxListEntries = 400
	// MaxReadBytes adalah batas isi file yang dikembalikan ReadFile;
	// file lebih besar dipotong dan diberi tanda pemotongan.
	MaxReadBytes = 200 << 10 // 200 KB
	// MaxSearchHits adalah jumlah hasil maksimum SearchText.
	MaxSearchHits = 50

	maxSearchFileBytes = 512 << 10 // file lebih besar dilewati pencarian
	maxSearchPerFile   = 10        // hasil maksimum per file
	maxPreviewRunes    = 200       // panjang cuplikan per hasil pencarian
	maxGitignoreBytes  = 64 << 10
)

// ErrSensitive dikembalikan ReadFile bila file sensitif diminta tanpa izin
// eksplisit. Isi file tidak ikut dalam error maupun hasil.
var ErrSensitive = errors.New("file sensitif")

// ErrBinary dikembalikan ReadFile untuk file binary.
var ErrBinary = errors.New("file binary")

// skippedDirs adalah folder yang selalu dilewati listing/pencarian:
// metadata VCS, dependensi terpasang, dan keluaran build besar.
var skippedDirs = map[string]bool{
	".git": true, "node_modules": true, "vendor": true,
	"dist": true, "build": true, "out": true, "target": true,
	".next": true, ".cache": true, "__pycache__": true,
	".venv": true, "venv": true, "coverage": true,
}

// binaryExts adalah ekstensi yang dianggap binary untuk listing/pencarian.
// ReadFile tetap memeriksa isi (byte NUL / bukan UTF-8) sebagai penentu.
var binaryExts = map[string]bool{
	".exe": true, ".dll": true, ".so": true, ".dylib": true, ".bin": true,
	".o": true, ".a": true, ".obj": true, ".class": true, ".jar": true,
	".zip": true, ".tar": true, ".gz": true, ".xz": true, ".7z": true,
	".rar": true, ".pdf": true, ".png": true, ".jpg": true, ".jpeg": true,
	".gif": true, ".webp": true, ".ico": true, ".bmp": true, ".mp3": true,
	".mp4": true, ".mov": true, ".avi": true, ".wav": true, ".ogg": true,
	".woff": true, ".woff2": true, ".ttf": true, ".otf": true, ".eot": true,
	".db": true, ".sqlite": true, ".sqlite3": true, ".wasm": true,
	".pyc": true, ".DS_Store": true,
}

// sensitiveDirSegments adalah folder yang seluruh isinya dianggap sensitif.
var sensitiveDirSegments = map[string]bool{
	".ssh": true, ".aws": true, ".gnupg": true, ".git": true,
	".kube": true, ".azure": true, ".docker": true,
	".password-store": true, ".terraform": true,
}

var windowsAbsRe = regexp.MustCompile(`^[A-Za-z]:[\\/]`)

// sensitiveExactNames adalah nama file persis yang selalu sensitif.
var sensitiveExactNames = map[string]bool{
	".envrc": true, ".npmrc": true, ".netrc": true, ".pypirc": true,
	".dockercfg": true, ".git-credentials": true, ".htpasswd": true,
	".pgpass": true, ".my.cnf": true, ".curlrc": true, ".wgetrc": true,
	".vault-token": true, ".terraformrc": true, "kubeconfig": true,
	"credentials": true, "credential": true, "auth.json": true,
	"wp-config.php": true, ".yarnrc.yml": true, ".yarnrc.yaml": true,
	"terraform.tfstate": true, "terraform.tfstate.backup": true,
}

// sensitiveSuffixes adalah akhiran nama file sensitif (kunci, keystore,
// state infrastruktur, brankas kata sandi, profil provisioning, dll).
var sensitiveSuffixes = []string{
	".pem", ".key", ".p12", ".pfx", ".pkcs12", ".ppk", ".keystore",
	".jks", ".bks", ".keytab", ".kdbx", ".tfvars", ".tfstate",
	".ovpn", ".p8", ".mobileprovision", ".provisionprofile",
	".keychain", ".agilekeychain", ".der", ".gpg", ".asc",
	".tfvars.json", ".env",
}

// sensitiveContains adalah potongan nama yang menandai kredensial/rahasia.
var sensitiveContains = []string{
	"secret", "credential", "password", "passwd", "private_key",
	"privatekey", "api_key", "apikey", "access_token", "refresh_token",
	"service-account", "serviceaccount", "kubeconfig",
}

// IsSensitive melaporkan apakah path relatif menunjuk file sensitif yang
// tidak boleh dibaca/dikirim tanpa izin eksplisit pengguna. Pemeriksaan
// konservatif berdasarkan nama file (huruf kecil) dan folder induk:
// .env*, .envrc, .npmrc, .netrc, *.pem, *.key, *.p12, *.pfx,
// *.keystore, *.jks, *.tfvars, *.tfstate, kubeconfig, id_rsa* dan kunci
// privat SSH lain, *secret*, *credential*, *password*, *api_key*,
// *access_token*, serta apa pun di dalam .ssh/.aws/.gnupg/.git/.kube/
// .azure/.docker/.password-store. Daftar ini SATU-SATUNYA daftar sensitif
// backend: Agent dan MCP sama-sama memakainya.
func IsSensitive(rel string) bool {
	rel = strings.ReplaceAll(strings.TrimSpace(rel), "\\", "/")
	if rel == "" {
		return false
	}
	segments := strings.Split(rel, "/")
	for _, seg := range segments[:len(segments)-1] {
		lower := strings.ToLower(seg)
		if sensitiveDirSegments[lower] {
			return true
		}
		// Folder kredensial cloud di bawah .config, mis. .config/gcloud.
		if lower == "gcloud" {
			return true
		}
	}
	name := strings.ToLower(segments[len(segments)-1])
	if sensitiveDirSegments[name] {
		return true // path itu sendiri folder sensitif (.ssh, .aws, ...)
	}
	if sensitiveExactNames[name] {
		return true
	}
	if name == ".env" || strings.HasPrefix(name, ".env.") ||
		strings.HasPrefix(name, "kubeconfig.") || strings.HasPrefix(name, "kubeconfig-") {
		return true
	}
	for _, suffix := range sensitiveSuffixes {
		if strings.HasSuffix(name, suffix) {
			return true
		}
	}
	if strings.HasPrefix(name, "id_rsa") || strings.HasPrefix(name, "id_ed25519") ||
		strings.HasPrefix(name, "id_ecdsa") || strings.HasPrefix(name, "id_dsa") ||
		strings.HasPrefix(name, "id_ecdsa_sk") || strings.HasPrefix(name, "id_ed25519_sk") {
		return true
	}
	for _, needle := range sensitiveContains {
		if strings.Contains(name, needle) {
			return true
		}
	}
	return false
}

// IsHardlinkedPath melaporkan apakah path adalah file reguler dengan
// lebih dari satu hardlink. Hardlink alias tidak bisa dibedakan dari
// nama aslinya (mis. link.txt yang inode-nya sama dengan .env), jadi
// jalur Agent/MCP memperlakukan file ber-hardlink sebagai sensitif:
// Agent wajib minta izin, MCP memblokir. Kegagalan memeriksa metadata
// dianggap tidak ber-hardlink (pemeriksaan nama/target tetap berjalan).
func IsHardlinkedPath(path string) bool {
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	n, ok := linkCount(path, info)
	return ok && n > 1
}

func isHardlinked(info os.FileInfo, path string) bool {
	if info == nil || !info.Mode().IsRegular() {
		return false
	}
	n, ok := linkCount(path, info)
	return ok && n > 1
}

// TargetInfo adalah hasil resolusi satu path proyek: nama yang diminta,
// nama target sebenarnya setelah symlink dievaluasi, dan apakah target
// itu sensitif (nama permintaan sensitif, nama target sensitif, atau
// file ber-hardlink). SHA256 terisi untuk file sensitif reguler sampai
// 10 MB agar persetujuan baca bisa diikat ke isi persis (anti-TOCTOU).
type TargetInfo struct {
	Rel         string
	ResolvedRel string
	Sensitive   bool
	Hardlinked  bool
	IsDir       bool
	Size        int64
	SHA256      string
}

// InspectTarget meresolusi rel di dalam root (menolak symlink keluar
// root) dan melaporkan sensitivitas TARGET sebenarnya, bukan hanya nama
// yang diminta. Inilah yang wajib dipakai sebelum membaca: link.txt ->
// .env terdeteksi sensitif walau namanya polos.
func InspectTarget(root, rel string) (TargetInfo, error) {
	rootAbs, err := resolveRoot(root)
	if err != nil {
		return TargetInfo{}, err
	}
	clean, err := NormalizeRel(rel)
	if err != nil {
		return TargetInfo{}, err
	}
	return inspectTarget(rootAbs, clean)
}

func inspectTarget(rootAbs, clean string) (TargetInfo, error) {
	target, err := resolveInRoot(rootAbs, clean)
	if err != nil {
		return TargetInfo{}, err
	}
	info, err := os.Stat(target)
	if err != nil {
		return TargetInfo{}, fmt.Errorf("file %s tidak bisa dibuka: %w", clean, err)
	}
	resolvedRel, err := filepath.Rel(rootAbs, target)
	if err != nil {
		return TargetInfo{}, err
	}
	resolvedRel = filepath.ToSlash(resolvedRel)
	hardlinked := isHardlinked(info, target)
	ti := TargetInfo{
		Rel: clean, ResolvedRel: resolvedRel, Hardlinked: hardlinked,
		IsDir: info.IsDir(), Size: info.Size(),
		Sensitive: IsSensitive(clean) || IsSensitive(resolvedRel) || hardlinked,
	}
	if ti.Sensitive && info.Mode().IsRegular() && info.Size() <= 10<<20 {
		if sum, herr := hashFile(target); herr == nil {
			ti.SHA256 = sum
		}
	}
	return ti, nil
}

func hashFile(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, io.LimitReader(f, (10<<20)+1)); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// NormalizeRel membersihkan path relatif dari model/pengguna menjadi bentuk
// kanonis dengan pemisah "/" (mis. "src\\main.go" -> "src/main.go",
// "./main.go" -> "main.go"). Path absolut, traversal keluar root, dan path
// kosong/root ditolak.
func NormalizeRel(rel string) (string, error) {
	raw := strings.TrimSpace(rel)
	if raw == "" {
		return "", errors.New("path file kosong")
	}
	if strings.ContainsRune(raw, 0) {
		return "", fmt.Errorf("path file tidak valid: %q", rel)
	}
	if filepath.IsAbs(raw) || windowsAbsRe.MatchString(raw) ||
		strings.HasPrefix(raw, "\\\\") || strings.HasPrefix(raw, "/") {
		return "", fmt.Errorf("path harus relatif terhadap folder proyek, bukan absolut: %q", rel)
	}
	clean := path.Clean(strings.ReplaceAll(raw, "\\", "/"))
	if clean == "." || clean == "" {
		return "", fmt.Errorf("path menunjuk root proyek, bukan file: %q", rel)
	}
	if clean == ".." || strings.HasPrefix(clean, "../") {
		return "", fmt.Errorf("path keluar dari folder proyek: %q", rel)
	}
	return clean, nil
}

// resolveRoot memvalidasi root proyek (harus ada dan folder) dan
// mengembalikan path absolutnya yang symlink-nya sudah dievaluasi.
func resolveRoot(root string) (string, error) {
	if strings.TrimSpace(root) == "" {
		return "", errors.New("folder proyek kosong")
	}
	abs, err := filepath.Abs(root)
	if err != nil {
		return "", fmt.Errorf("folder proyek tidak valid %q: %w", root, err)
	}
	info, err := os.Stat(abs)
	if err != nil {
		return "", fmt.Errorf("folder proyek tidak bisa dibuka %q: %w", root, err)
	}
	if !info.IsDir() {
		return "", fmt.Errorf("path proyek bukan folder: %q", root)
	}
	if evaluated, err := filepath.EvalSymlinks(abs); err == nil {
		abs = evaluated
	}
	return filepath.Clean(abs), nil
}

// ValidateRoot memeriksa root proyek bisa dipakai sebagai konteks agent.
func ValidateRoot(root string) error {
	_, err := resolveRoot(root)
	return err
}

// resolveInRoot mengubah rel ternormalisasi menjadi path absolut di dalam
// root terevaluasi, menolak symlink yang keluar root. Target harus ada.
func resolveInRoot(rootAbs, rel string) (string, error) {
	target := filepath.Join(rootAbs, filepath.FromSlash(rel))
	evaluated, err := filepath.EvalSymlinks(target)
	if err != nil {
		if os.IsNotExist(err) {
			return "", fmt.Errorf("file tidak ditemukan di proyek: %s", rel)
		}
		return "", fmt.Errorf("file %s tidak bisa dibuka: %w", rel, err)
	}
	evaluated = filepath.Clean(evaluated)
	if evaluated != rootAbs && !strings.HasPrefix(evaluated, rootAbs+string(filepath.Separator)) {
		return "", fmt.Errorf("path keluar dari folder proyek (symlink): %s", rel)
	}
	return evaluated, nil
}

// --- .gitignore sederhana ---

type ignorePattern struct {
	pattern  string // tanpa awalan / dan akhiran /
	anchored bool   // berawalan / atau memuat / di tengah: cocok dari root
	dirOnly  bool   // berakhiran /
	negate   bool   // berawalan !
}

func loadGitignore(rootAbs string) []ignorePattern {
	f, err := os.Open(filepath.Join(rootAbs, ".gitignore"))
	if err != nil {
		return nil
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxGitignoreBytes))
	if err != nil {
		return nil
	}
	var patterns []ignorePattern
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(strings.TrimSuffix(line, "\r"))
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		p := ignorePattern{}
		if strings.HasPrefix(line, "!") {
			p.negate = true
			line = strings.TrimSpace(line[1:])
		}
		if strings.HasSuffix(line, "/") {
			p.dirOnly = true
			line = strings.TrimSuffix(line, "/")
		}
		if strings.HasPrefix(line, "/") {
			p.anchored = true
			line = strings.TrimPrefix(line, "/")
		} else if strings.Contains(line, "/") {
			p.anchored = true
		}
		p.pattern = strings.ReplaceAll(line, "\\", "/")
		if p.pattern != "" {
			patterns = append(patterns, p)
		}
	}
	return patterns
}

// ignored melaporkan apakah rel (pemisah "/") terabaikan pola .gitignore;
// pola terakhir yang cocok menang (negasi membatalkan).
func ignored(patterns []ignorePattern, rel string, isDir bool) bool {
	result := false
	name := path.Base(rel)
	for _, p := range patterns {
		if p.dirOnly && !isDir {
			// Pola folder juga mengabaikan isi di bawahnya; isi tidak akan
			// dikunjungi karena foldernya dilewati saat walk. Untuk file
			// yang diperiksa langsung, cek segmen induknya.
			if !hasDirSegment(rel, p) {
				continue
			}
		}
		matched := false
		if p.anchored {
			if ok, _ := path.Match(p.pattern, rel); ok {
				matched = true
			} else if strings.HasPrefix(rel, strings.TrimSuffix(p.pattern, "/*")+"/") &&
				!strings.ContainsAny(p.pattern, "*?[") {
				matched = true // isi di bawah folder berpola path polos
			}
		} else {
			if ok, _ := path.Match(p.pattern, name); ok {
				matched = true
			} else if hasDirSegment(rel, p) {
				matched = true
			}
		}
		if matched {
			result = !p.negate
		}
	}
	return result
}

// hasDirSegment melaporkan apakah ada segmen folder induk rel yang cocok
// dengan pola nama folder.
func hasDirSegment(rel string, p ignorePattern) bool {
	segments := strings.Split(rel, "/")
	for _, seg := range segments[:len(segments)-1] {
		if p.anchored {
			continue
		}
		if ok, _ := path.Match(p.pattern, seg); ok {
			return true
		}
	}
	return false
}

// --- Listing ---

// Listing adalah hasil ListFiles: entri relatif (folder berakhiran "/"),
// dibatasi MaxListEntries; Truncated menandai daftar dipotong.
type Listing struct {
	Entries   []string
	Truncated bool
}

// Text merender listing sebagai teks untuk model, termasuk tanda
// pemotongan yang jelas bila daftar dipotong.
func (l Listing) Text() string {
	var sb strings.Builder
	for _, e := range l.Entries {
		sb.WriteString(e)
		sb.WriteString("\n")
	}
	if l.Truncated {
		fmt.Fprintf(&sb, "[...daftar dipotong: hanya %d entri pertama ditampilkan; gunakan search_text atau list_files pada subfolder untuk melihat sisanya...]\n", len(l.Entries))
	}
	if len(l.Entries) == 0 {
		sb.WriteString("(folder proyek kosong atau semua isinya terabaikan)\n")
	}
	return sb.String()
}

// ListFiles mendaftar struktur proyek dari root.
func ListFiles(root string) (Listing, error) {
	return ListFilesAt(root, "")
}

// ListFilesAt mendaftar struktur proyek mulai subfolder rel ("" = root).
// Entri yang dikembalikan tetap relatif terhadap root proyek. Folder
// skippedDirs, pola .gitignore root, dan file binary (berdasarkan
// ekstensi) dilewati; symlink folder tidak diikuti dan symlink file yang
// keluar root dilewati.
func ListFilesAt(root, rel string) (Listing, error) {
	rootAbs, err := resolveRoot(root)
	if err != nil {
		return Listing{}, err
	}
	startAbs := rootAbs
	startRel := ""
	if strings.TrimSpace(rel) != "" {
		clean, err := NormalizeRel(rel)
		if err != nil {
			return Listing{}, err
		}
		startAbs, err = resolveInRoot(rootAbs, clean)
		if err != nil {
			return Listing{}, err
		}
		info, err := os.Stat(startAbs)
		if err != nil {
			return Listing{}, err
		}
		if !info.IsDir() {
			return Listing{}, fmt.Errorf("path bukan folder: %s", clean)
		}
		// Subfolder symlink ke folder sensitif (mis. tautan -> .ssh)
		// tidak boleh didaftar isinya tanpa izin; daftar nama file
		// sensitif di folder biasa tetap boleh (isi tidak ikut).
		if ti, ierr := inspectTarget(rootAbs, clean); ierr == nil && ti.Sensitive {
			return Listing{}, fmt.Errorf("%w: folder %s (target %s) tidak boleh didaftar agent", ErrSensitive, clean, ti.ResolvedRel)
		}
		startRel = clean
	}
	patterns := loadGitignore(rootAbs)
	listing := Listing{Entries: []string{}}
	err = filepath.WalkDir(startAbs, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			if d != nil && d.IsDir() {
				return filepath.SkipDir
			}
			return nil // entri tak terbaca dilewati, bukan menggagalkan daftar
		}
		if p == startAbs {
			return nil
		}
		relToRoot, err := filepath.Rel(rootAbs, p)
		if err != nil {
			return nil
		}
		relSlash := filepath.ToSlash(relToRoot)
		if startRel != "" && !strings.HasPrefix(relSlash, startRel+"/") {
			// Symlink subfolder yang menunjuk folder lain di dalam root:
			// entri ditampilkan relatif terhadap subfolder yang diminta.
			if relToStart, err := filepath.Rel(startAbs, p); err == nil {
				relSlash = startRel + "/" + filepath.ToSlash(relToStart)
			}
		}
		if d.IsDir() {
			if skippedDirs[d.Name()] || ignored(patterns, relSlash, true) {
				return filepath.SkipDir
			}
			if len(listing.Entries) >= MaxListEntries {
				listing.Truncated = true
				return filepath.SkipAll
			}
			listing.Entries = append(listing.Entries, relSlash+"/")
			return nil
		}
		if d.Type()&fs.ModeSymlink != 0 {
			if _, err := resolveInRoot(rootAbs, relSlash); err != nil {
				return nil // symlink keluar root / rusak: lewati
			}
		}
		if ignored(patterns, relSlash, false) || isBinaryName(d.Name()) {
			return nil
		}
		if len(listing.Entries) >= MaxListEntries {
			listing.Truncated = true
			return filepath.SkipAll
		}
		listing.Entries = append(listing.Entries, relSlash)
		return nil
	})
	if err != nil {
		return Listing{}, fmt.Errorf("mendaftar file proyek: %w", err)
	}
	return listing, nil
}

func isBinaryName(name string) bool {
	return binaryExts[strings.ToLower(filepath.Ext(name))]
}

// --- Baca file ---

// ReadFile membaca file teks rel di dalam root proyek. Sensitivitas
// dinilai dari TARGET sebenarnya setelah symlink dievaluasi (dan
// hardlink): alias polos ke .env tetap sensitif. File sensitif hanya
// dibaca bila allowSensitive=true (izin eksplisit pengguna untuk target
// itu); tanpa izin dikembalikan ErrSensitive tanpa isi apa pun. File
// binary ditolak (ErrBinary). Isi dibatasi MaxReadBytes; pemotongan
// ditandai di akhir teks.
func ReadFile(root, rel string, allowSensitive bool) (string, error) {
	return readFileBound(root, rel, allowSensitive, "", "")
}

// ReadFileApproved seperti ReadFile dengan allowSensitive=true, tetapi
// hanya bila target teresolusi dan hash isi masih persis seperti saat
// pengguna menyetujui (expectedResolvedRel/expectedSHA256 dari
// InspectTarget). Bila file ditukar di antara persetujuan dan baca
// (TOCTOU), pembacaan gagal dan persetujuan harus diminta ulang.
func ReadFileApproved(root, rel, expectedResolvedRel, expectedSHA256 string) (string, error) {
	return readFileBound(root, rel, true, expectedResolvedRel, expectedSHA256)
}

func readFileBound(root, rel string, allowSensitive bool, expectedResolvedRel, expectedSHA256 string) (string, error) {
	rootAbs, err := resolveRoot(root)
	if err != nil {
		return "", err
	}
	clean, err := NormalizeRel(rel)
	if err != nil {
		return "", err
	}
	ti, err := inspectTarget(rootAbs, clean)
	if err != nil {
		// Nama sensitif yang tidak ada tetap dilaporkan sensitif lebih
		// dulu agar keberadaan file sensitif tidak dibocorkan beda error.
		if IsSensitive(clean) && !allowSensitive {
			return "", fmt.Errorf("%w: %s hanya bisa dibaca setelah izin eksplisit pengguna", ErrSensitive, clean)
		}
		return "", err
	}
	if ti.Sensitive && !allowSensitive {
		if ti.ResolvedRel != clean {
			return "", fmt.Errorf("%w: %s menunjuk file sensitif %s; hanya bisa dibaca setelah izin eksplisit pengguna", ErrSensitive, clean, ti.ResolvedRel)
		}
		return "", fmt.Errorf("%w: %s hanya bisa dibaca setelah izin eksplisit pengguna", ErrSensitive, clean)
	}
	if expectedResolvedRel != "" && ti.ResolvedRel != expectedResolvedRel {
		return "", fmt.Errorf("file %s berubah target sejak persetujuan (%s -> %s); tidak dibaca, minta persetujuan ulang", clean, expectedResolvedRel, ti.ResolvedRel)
	}
	if expectedSHA256 != "" && ti.SHA256 != expectedSHA256 {
		return "", fmt.Errorf("isi file %s berubah sejak persetujuan; tidak dibaca, minta persetujuan ulang", clean)
	}
	target, err := resolveInRoot(rootAbs, clean)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(target)
	if err != nil {
		return "", fmt.Errorf("file %s tidak bisa dibuka: %w", clean, err)
	}
	if info.IsDir() {
		return "", fmt.Errorf("path adalah folder, bukan file: %s (gunakan list_files)", clean)
	}
	f, err := os.Open(target)
	if err != nil {
		return "", fmt.Errorf("file %s tidak bisa dibuka: %w", clean, err)
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, MaxReadBytes+1))
	if err != nil {
		return "", fmt.Errorf("membaca file %s: %w", clean, err)
	}
	truncated := false
	if len(data) > MaxReadBytes {
		data = data[:MaxReadBytes]
		truncated = true
	}
	if looksBinary(data) {
		return "", fmt.Errorf("%w: %s tidak bisa dibaca sebagai teks", ErrBinary, clean)
	}
	text := strings.TrimSuffix(string(data), "\x00")
	for len(text) > 0 && !utf8.ValidString(text) {
		text = text[:len(text)-1]
	}
	if truncated {
		text += fmt.Sprintf("\n[...isi dipotong: file lebih besar dari %d KB, hanya bagian awal yang ditampilkan...]", MaxReadBytes>>10)
	}
	return text, nil
}

// looksBinary memeriksa byte NUL dan kevalidan UTF-8 pada sampel awal.
func looksBinary(data []byte) bool {
	sample := data
	if len(sample) > 8192 {
		sample = sample[:8192]
	}
	if bytes.IndexByte(sample, 0) >= 0 {
		return true
	}
	// Sampel bisa terpotong di tengah karakter multi-byte; longgarkan
	// sampai 3 byte terakhir sebelum menilai.
	trimmed := sample
	for i := 0; i < 3 && len(trimmed) > 0 && !utf8.Valid(trimmed); i++ {
		trimmed = trimmed[:len(trimmed)-1]
	}
	return !utf8.Valid(trimmed)
}

// --- Cari teks ---

// Hit adalah satu hasil SearchText.
type Hit struct {
	Rel     string
	Line    int
	Preview string
}

// String merender hasil sebagai "path:baris:cuplikan".
func (h Hit) String() string {
	return fmt.Sprintf("%s:%d:%s", h.Rel, h.Line, h.Preview)
}

// SearchText mencari query (substring, tidak peka huruf besar/kecil) di
// file teks proyek. File sensitif, binary, folder skippedDirs, pola
// .gitignore, dan file lebih besar dari batas pencarian selalu dilewati.
// Hasil dibatasi MaxSearchHits.
func SearchText(root, query string) ([]Hit, error) {
	rootAbs, err := resolveRoot(root)
	if err != nil {
		return nil, err
	}
	query = strings.TrimSpace(query)
	if query == "" {
		return nil, errors.New("query pencarian kosong")
	}
	if len(query) > 500 {
		return nil, errors.New("query pencarian terlalu panjang (maks 500 karakter)")
	}
	needle := strings.ToLower(query)
	patterns := loadGitignore(rootAbs)
	hits := []Hit{}
	err = filepath.WalkDir(rootAbs, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			if d != nil && d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if len(hits) >= MaxSearchHits {
			return filepath.SkipAll
		}
		if p == rootAbs {
			return nil
		}
		relToRoot, err := filepath.Rel(rootAbs, p)
		if err != nil {
			return nil
		}
		relSlash := filepath.ToSlash(relToRoot)
		if d.IsDir() {
			if skippedDirs[d.Name()] || ignored(patterns, relSlash, true) {
				return filepath.SkipDir
			}
			return nil
		}
		if IsSensitive(relSlash) || ignored(patterns, relSlash, false) || isBinaryName(d.Name()) {
			return nil
		}
		// Alias symlink/hardlink ke file sensitif tidak boleh bocor
		// lewat pencarian: nilai target sebenarnya, bukan namanya.
		ti, ierr := inspectTarget(rootAbs, relSlash)
		if ierr != nil || ti.Sensitive || ti.IsDir {
			return nil
		}
		info, err := os.Stat(p)
		if err != nil || info.Size() > maxSearchFileBytes {
			return nil
		}
		data, err := os.ReadFile(p)
		if err != nil || looksBinary(data) {
			return nil
		}
		perFile := 0
		for i, line := range strings.Split(string(data), "\n") {
			if perFile >= maxSearchPerFile || len(hits) >= MaxSearchHits {
				break
			}
			if strings.Contains(strings.ToLower(line), needle) {
				hits = append(hits, Hit{
					Rel:     relSlash,
					Line:    i + 1,
					Preview: truncateRunes(strings.TrimSpace(line), maxPreviewRunes),
				})
				perFile++
			}
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("mencari teks di proyek: %w", err)
	}
	return hits, nil
}

func truncateRunes(s string, max int) string {
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	return string(runes[:max]) + "…"
}
