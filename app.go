package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	wailsruntime "github.com/wailsapp/wails/v2/pkg/runtime"

	"lexosflow/internal/analyze"
	"lexosflow/internal/attach"
	"lexosflow/internal/chat"
	"lexosflow/internal/extract"
	"lexosflow/internal/files"
	"lexosflow/internal/gitx"
	"lexosflow/internal/mcp"
	"lexosflow/internal/proc"
	"lexosflow/internal/secret"
	"lexosflow/internal/store"
)

// Version adalah versi aplikasi Lexosflow.
const Version = "2.7.3"

// App adalah binding Wails (window.go.main.App). Semua method bertukar JSON
// string sesuai CONTRACT.md; kegagalan dikembalikan sebagai error.
type App struct {
	mu      sync.Mutex
	ctx     context.Context
	dataDir string
	store   *store.JSONStore
	secrets *secret.Store
	procs   *proc.Manager
	mcp     *mcp.Server
	chat    *chat.Client
	initErr error

	// Registry pembatalan ChatComplete yang sedang berjalan (CancelChat).
	chatMu      sync.Mutex
	chatCancels map[string]context.CancelFunc

	// Penantian keputusan izin agent (v2.4.0), per chatID -> path relatif:
	// sensitiveWaiters untuk baca file sensitif (ApproveSensitiveFile),
	// writeWaiters untuk tulis/edit file (ApproveWrite). CancelChat
	// menyelesaikan semuanya sebagai penolakan.
	sensitiveMu      sync.Mutex
	sensitiveWaiters map[string]map[string]chan bool
	writeWaiters     map[string]map[string]chan bool

	// Anti dialog lampiran dobel: PickAttachments dan PickTasksImport
	// berbagi satu trylock; panggilan kedua saat dialog pertama masih
	// terbuka langsung ditolak [attach:busy], bukan menumpuk dialog.
	attachMu sync.Mutex
}

// NewApp menyiapkan folder data, store, secret, proses, dan MCP.
// Kegagalan inisialisasi disimpan dan dilaporkan method yang membutuhkannya,
// supaya jendela tetap terbuka dan pengguna melihat pesan yang jelas.
func NewApp() *App {
	a := &App{
		chat:             chat.NewClient(),
		chatCancels:      map[string]context.CancelFunc{},
		sensitiveWaiters: map[string]map[string]chan bool{},
		writeWaiters:     map[string]map[string]chan bool{},
	}
	a.procs = proc.NewManager(a.emit)
	a.mcp = mcp.NewServer()
	a.mcp.OnApproval = func(payload string) { a.emit("mcp:approval", payload) }
	a.mcp.LoadState = func() (string, error) {
		if a.store == nil {
			return "", a.initErr
		}
		return a.store.Load()
	}
	a.mcp.SaveState = func(s string) error {
		if a.store == nil {
			return a.initErr
		}
		return a.store.Save(s)
	}
	// save_memory MCP memakai Update (load-modify-save di bawah lock
	// store) agar tidak menimpa save frontend yang bersamaan.
	a.mcp.UpdateState = func(fn func(current string) (string, error)) error {
		if a.store == nil {
			return a.initErr
		}
		return a.store.Update(fn)
	}
	dir, err := store.DataDir()
	if err != nil {
		a.initErr = err
		return a
	}
	a.dataDir = dir
	st, err := store.New(dir)
	if err != nil {
		a.initErr = err
		return a
	}
	a.store = st
	sec, err := secret.New(dir)
	if err != nil {
		a.initErr = err
		return a
	}
	a.secrets = sec
	return a
}

// startup dipanggil Wails saat aplikasi mulai (OnStartup).
func (a *App) startup(ctx context.Context) {
	a.mu.Lock()
	a.ctx = ctx
	a.mu.Unlock()
}

// shutdown dipanggil Wails saat aplikasi ditutup (OnShutdown).
func (a *App) shutdown(context.Context) {
	_ = a.CancelChat()
	_ = a.mcp.Stop()
	a.procs.KillAll()
	proc.KillAllPTY()
}

// emit meneruskan event ke frontend; aman dipanggil sebelum startup (dibuang).
func (a *App) emit(eventName, payloadJSON string) {
	a.mu.Lock()
	ctx := a.ctx
	a.mu.Unlock()
	if ctx == nil {
		return
	}
	wailsruntime.EventsEmit(ctx, eventName, payloadJSON)
}

func (a *App) ready() error {
	if a.initErr != nil {
		return fmt.Errorf("inisialisasi data aplikasi gagal: %w", a.initErr)
	}
	if a.store == nil || a.secrets == nil {
		return errors.New("penyimpanan aplikasi belum siap")
	}
	return nil
}

func (a *App) dialogCtx() (context.Context, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.ctx == nil {
		return nil, errors.New("dialog hanya tersedia di aplikasi desktop")
	}
	return a.ctx, nil
}

func jsonString(v any) (string, error) {
	data, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	return string(data), nil
}

func requireNonEmpty(name, value string) error {
	if strings.TrimSpace(value) == "" {
		return fmt.Errorf("%s kosong", name)
	}
	return nil
}

// --- Info & state ---

// AppInfo mengembalikan JSON {version, os, arch, dataDir, secretBackend, shells}.
func (a *App) AppInfo() (string, error) {
	return jsonString(map[string]any{
		"version":       Version,
		"os":            runtime.GOOS,
		"arch":          runtime.GOARCH,
		"dataDir":       a.dataDir,
		"secretBackend": secret.Backend,
		"shells":        proc.Shells(),
	})
}

// GetState mengembalikan state JSON tersimpan, atau "" bila file state
// memang belum ada. File korup dikarantina backend dan dikembalikan
// sebagai error (bukan state kosong), agar frontend menampilkan layar
// pemulihan dan tidak menimpa data lama.
func (a *App) GetState() (string, error) {
	if err := a.ready(); err != nil {
		return "", err
	}
	return a.store.Load()
}

// SaveState menulis state atomik; JSON tidak valid / >20MB ditolak, begitu
// pula gambar latar (settings.appearance.bgImage) yang terlalu besar,
// formatnya salah, atau dimensinya melebihi batas aman render — dengan
// error jelas dan tanpa menimpa state lama (lihat internal/store).
func (a *App) SaveState(stateJSON string) error {
	if err := a.ready(); err != nil {
		return err
	}
	return a.store.Save(stateJSON)
}

// ExportState membuka dialog simpan dan menulis state tersimpan (tanpa secret).
func (a *App) ExportState() (string, error) {
	if err := a.ready(); err != nil {
		return "", err
	}
	ctx, err := a.dialogCtx()
	if err != nil {
		return "", err
	}
	path, err := wailsruntime.SaveFileDialog(ctx, wailsruntime.SaveDialogOptions{
		Title:           "Ekspor state Lexosflow",
		DefaultFilename: "lexosflow-state.json",
		Filters:         []wailsruntime.FileFilter{{DisplayName: "JSON (*.json)", Pattern: "*.json"}},
	})
	if err != nil || path == "" {
		return path, err
	}
	state, err := a.store.Load()
	if err != nil {
		return "", err
	}
	if state == "" {
		state = "{}"
	}
	if err := os.WriteFile(path, []byte(state), 0o600); err != nil {
		return "", err
	}
	return path, nil
}

// ImportState membuka dialog buka dan mengembalikan isi file (maks 20MB);
// frontend memvalidasi sebelum menerapkan.
func (a *App) ImportState() (string, error) {
	ctx, err := a.dialogCtx()
	if err != nil {
		return "", err
	}
	path, err := wailsruntime.OpenFileDialog(ctx, wailsruntime.OpenDialogOptions{
		Title:   "Impor state Lexosflow",
		Filters: []wailsruntime.FileFilter{{DisplayName: "JSON (*.json)", Pattern: "*.json"}},
	})
	if err != nil || path == "" {
		return "", err
	}
	info, err := os.Stat(path)
	if err != nil {
		return "", err
	}
	if info.Size() > store.MaxStateBytes {
		return "", fmt.Errorf("file impor terlalu besar: %d byte (maks %d)", info.Size(), store.MaxStateBytes)
	}
	// Baca terbatas: file bisa tumbuh di antara Stat dan baca.
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, store.MaxStateBytes+1))
	if err != nil {
		return "", err
	}
	if len(data) > store.MaxStateBytes {
		return "", fmt.Errorf("file impor terlalu besar: lebih dari %d byte", store.MaxStateBytes)
	}
	return string(data), nil
}

// MaxTextFileBytes adalah batas isi SaveTextFile (20 MB).
const MaxTextFileBytes = 20 << 20

// SaveTextFile membuka dialog simpan untuk teks (mis. ekspor PRD/log).
func (a *App) SaveTextFile(defaultName, content string) (string, error) {
	if len(content) > MaxTextFileBytes {
		return "", fmt.Errorf("isi file terlalu besar: %d byte (maks %d)", len(content), MaxTextFileBytes)
	}
	ctx, err := a.dialogCtx()
	if err != nil {
		return "", err
	}
	if defaultName == "" {
		defaultName = "lexosflow.txt"
	}
	// Nama default tidak boleh mengandung path.
	defaultName = filepath.Base(defaultName)
	path, err := wailsruntime.SaveFileDialog(ctx, wailsruntime.SaveDialogOptions{
		Title:           "Simpan file",
		DefaultFilename: defaultName,
	})
	if err != nil || path == "" {
		return path, err
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		return "", err
	}
	return path, nil
}

// --- Dialog & folder ---

// PickFolder membuka dialog pilih folder; "" bila batal.
func (a *App) PickFolder() (string, error) {
	ctx, err := a.dialogCtx()
	if err != nil {
		return "", err
	}
	return wailsruntime.OpenDirectoryDialog(ctx, wailsruntime.OpenDialogOptions{
		Title: "Pilih folder proyek",
	})
}

// PickFile membuka dialog pilih file; "" bila batal.
func (a *App) PickFile() (string, error) {
	ctx, err := a.dialogCtx()
	if err != nil {
		return "", err
	}
	return wailsruntime.OpenFileDialog(ctx, wailsruntime.OpenDialogOptions{
		Title: "Pilih file",
	})
}

// CreateFolder membuat folder (termasuk induknya).
// PickBackgroundImage membuka dialog file native untuk gambar latar,
// memvalidasi/memprosesnya di Go (dialog HTML input file di WebView2
// terbukti tidak andal: tombol terasa mati / force close), dan
// mengembalikan JSON BgImagePickResult. Batal -> {cancelled:true}.
func (a *App) PickBackgroundImage() (string, error) {
	ctx, err := a.dialogCtx()
	if err != nil {
		return "", err
	}
	path, err := wailsruntime.OpenFileDialog(ctx, wailsruntime.OpenDialogOptions{
		Title: "Pilih gambar latar Lexosflow",
		Filters: []wailsruntime.FileFilter{
			{DisplayName: "Gambar (PNG, JPEG, WebP, GIF)", Pattern: "*.png;*.jpg;*.jpeg;*.webp;*.gif"},
		},
	})
	if err != nil {
		return "", fmt.Errorf("[bgimage:read] dialog file gagal: %w", err)
	}
	if path == "" {
		return jsonString(store.BgImagePickResult{Cancelled: true})
	}
	result, err := store.ReadBackgroundImageFile(path)
	if err != nil {
		return "", err
	}
	return jsonString(result)
}

// PickAttachments membuka dialog multi-file native untuk lampiran chat,
// memproses tiap file di Go (gambar divalidasi/di-downscale, dokumen
// diekstrak teksnya; file buruk menjadi item error, tidak pernah
// force close), dan mengembalikan JSON attach.Result
// {cancelled, skipped, items}. maxFiles dibatasi 1..10 (<=0 berarti
// 10); file melebihi batas tidak diproses dan dihitung di skipped.
// Batal -> {cancelled:true, skipped:0, items:[]}.
func (a *App) PickAttachments(maxFiles int) (string, error) {
	if !a.attachMu.TryLock() {
		return "", errors.New("[attach:busy] dialog lampiran lain masih terbuka; selesaikan dialog itu dulu")
	}
	defer a.attachMu.Unlock()
	ctx, err := a.dialogCtx()
	if err != nil {
		return "", err
	}
	paths, err := wailsruntime.OpenMultipleFilesDialog(ctx, wailsruntime.OpenDialogOptions{
		Title: "Pilih lampiran",
		Filters: []wailsruntime.FileFilter{
			{DisplayName: "Semua file (*.*)", Pattern: "*.*"},
			{DisplayName: "Gambar (PNG, JPEG, WebP, GIF)", Pattern: "*.png;*.jpg;*.jpeg;*.webp;*.gif"},
			{DisplayName: "Dokumen & teks (PDF, DOCX, XLSX, PPTX, TXT, MD, CSV, JSON)", Pattern: "*.pdf;*.docx;*.xlsx;*.pptx;*.txt;*.md;*.csv;*.json"},
		},
	})
	if err != nil {
		return "", fmt.Errorf("[attach:read] dialog file gagal: %w", err)
	}
	if len(paths) == 0 {
		return jsonString(attach.Result{Cancelled: true, Items: []attach.Item{}})
	}
	return jsonString(attach.ProcessPaths(paths, maxFiles))
}

// PickTasksImport membuka dialog file native untuk impor tugas JSON,
// membaca file secara terbatas (maks 10 MB) di Go, dan mengembalikan
// JSON attach.TasksImportResult {cancelled, text}. Batal ->
// {cancelled:true}. File terlalu besar/gagal dibaca -> error berkode
// [attach:too_big] / [attach:read].
func (a *App) PickTasksImport() (string, error) {
	if !a.attachMu.TryLock() {
		return "", errors.New("[attach:busy] dialog lampiran lain masih terbuka; selesaikan dialog itu dulu")
	}
	defer a.attachMu.Unlock()
	ctx, err := a.dialogCtx()
	if err != nil {
		return "", err
	}
	path, err := wailsruntime.OpenFileDialog(ctx, wailsruntime.OpenDialogOptions{
		Title:   "Impor tugas (JSON)",
		Filters: []wailsruntime.FileFilter{{DisplayName: "JSON (*.json)", Pattern: "*.json"}},
	})
	if err != nil {
		return "", fmt.Errorf("[attach:read] dialog file gagal: %w", err)
	}
	if path == "" {
		return jsonString(attach.TasksImportResult{Cancelled: true})
	}
	text, err := attach.ReadTasksImportFile(path)
	if err != nil {
		return "", err
	}
	return jsonString(attach.TasksImportResult{Text: text})
}

func (a *App) CreateFolder(path string) error {
	if err := requireNonEmpty("path folder", path); err != nil {
		return err
	}
	return os.MkdirAll(path, 0o755)
}

// RevealInFolder membuka file manager pada path.
func (a *App) RevealInFolder(path string) error {
	if err := requireNonEmpty("path", path); err != nil {
		return err
	}
	info, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("path tidak ditemukan: %s", path)
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		if info.IsDir() {
			cmd = exec.Command("explorer.exe", path)
		} else {
			cmd = exec.Command("explorer.exe", "/select,"+path)
		}
	case "darwin":
		if info.IsDir() {
			cmd = exec.Command("open", path)
		} else {
			cmd = exec.Command("open", "-R", path)
		}
	default:
		dir := path
		if !info.IsDir() {
			dir = filepath.Dir(path)
		}
		cmd = exec.Command("xdg-open", dir)
	}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("membuka file manager: %w", err)
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

// EnsureSampleProject membuat proyek contoh nyata di folder data (idempotent,
// tidak menimpa suntingan pengguna) + git init & commit awal bila git ada.
func (a *App) EnsureSampleProject() (string, error) {
	if err := a.ready(); err != nil {
		return "", err
	}
	root := filepath.Join(a.dataDir, "sample-project")
	filesToCreate := map[string]string{
		"README.md": "# Proyek Contoh Lexosflow\n\n" +
			"Folder ini dibuat Lexosflow untuk mencoba Files, Git, Board, dan Review.\n" +
			"Berkas `src/main.js` sengaja berisi beberapa temuan review (console.log, var, ==)\n" +
			"agar panel Review bisa dicoba. Aman dihapus; Lexosflow membuatnya lagi bila perlu.\n",
		filepath.Join("src", "main.js"): "// Contoh kecil untuk mencoba panel Review Lexosflow.\n" +
			"var nama = 'Lexosflow';\n" +
			"console.log('Halo dari', nama);\n" +
			"\n" +
			"function sapa(pengguna) {\n" +
			"  if (pengguna == null) {\n" +
			"    return 'Halo, tamu';\n" +
			"  }\n" +
			"  return 'Halo, ' + pengguna;\n" +
			"}\n" +
			"\n" +
			"// TODO: ganti contoh ini dengan fitur pertamamu.\n" +
			"module.exports = { sapa };\n",
		filepath.Join("src", "util.js"): "// Utilitas contoh.\n" +
			"function tambah(a, b) {\n" +
			"  return a + b;\n" +
			"}\n" +
			"\n" +
			"module.exports = { tambah };\n",
		"package.json": "{\n  \"name\": \"contoh-lexosflow\",\n  \"version\": \"0.1.0\",\n  \"private\": true,\n  \"main\": \"src/main.js\"\n}\n",
	}
	for rel, content := range filesToCreate {
		target := filepath.Join(root, rel)
		if _, err := os.Stat(target); err == nil {
			continue // jangan timpa suntingan pengguna
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return "", err
		}
		if err := os.WriteFile(target, []byte(content), 0o644); err != nil {
			return "", err
		}
	}
	// Git init + commit awal hanya sekali. Git bersifat opsional, tetapi
	// kegagalannya tidak ditelan: dilaporkan sebagai field "warning" agar
	// frontend bisa menampilkannya. Semua pemanggilan memakai
	// gitx.SafeArgs (override konfigurasi berbahaya).
	warning := ""
	if _, err := os.Stat(filepath.Join(root, ".git")); errors.Is(err, os.ErrNotExist) {
		gitPath, err := exec.LookPath("git")
		if err != nil {
			warning = "Git tidak ditemukan; proyek contoh dibuat tanpa repo git."
		} else {
			run := func(args ...string) error {
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				defer cancel()
				cmd := exec.CommandContext(ctx, gitPath, gitx.SafeArgs(root, args)...)
				cmd.Env = append(os.Environ(),
					"GIT_TERMINAL_PROMPT=0",
					"GIT_AUTHOR_NAME=Lexosflow",
					"GIT_AUTHOR_EMAIL=lexosflow@localhost",
					"GIT_COMMITTER_NAME=Lexosflow",
					"GIT_COMMITTER_EMAIL=lexosflow@localhost",
				)
				out, err := cmd.CombinedOutput()
				if err != nil {
					return fmt.Errorf("git %s: %v: %s", args[0], err, strings.TrimSpace(string(out)))
				}
				return nil
			}
			for _, step := range [][]string{
				{"init"},
				{"add", "-A"},
				{"commit", "-m", "Commit awal proyek contoh Lexosflow"},
			} {
				if err := run(step...); err != nil {
					warning = "Proyek contoh dibuat, tetapi inisialisasi git gagal: " + err.Error()
					break
				}
			}
		}
	}
	result := map[string]any{"name": "[Contoh] Proyek Lexosflow", "path": root}
	if warning != "" {
		result["warning"] = warning
	}
	return jsonString(result)
}

// --- Files ---

// ListDir mendaftar folder di dalam proyek (node_modules/.git disembunyikan).
func (a *App) ListDir(projectPath, rel string) (string, error) {
	if err := requireNonEmpty("path proyek", projectPath); err != nil {
		return "", err
	}
	entries, err := files.ListDir(projectPath, rel)
	if err != nil {
		return "", err
	}
	return jsonString(entries)
}

// ReadFile membaca file teks di dalam proyek (tolak biner/>1MB).
func (a *App) ReadFile(projectPath, rel string) (string, error) {
	if err := requireNonEmpty("path proyek", projectPath); err != nil {
		return "", err
	}
	if err := requireNonEmpty("path file", rel); err != nil {
		return "", err
	}
	content, err := files.ReadFile(projectPath, rel)
	if err != nil {
		return "", err
	}
	return jsonString(content)
}

// WriteFile menulis file teks di dalam proyek.
func (a *App) WriteFile(projectPath, rel, content string) error {
	if err := requireNonEmpty("path proyek", projectPath); err != nil {
		return err
	}
	if err := requireNonEmpty("path file", rel); err != nil {
		return err
	}
	return files.WriteFile(projectPath, rel, content)
}

// FileOp menjalankan mkdir/newfile/rename/delete/duplicate di dalam proyek.
func (a *App) FileOp(op, projectPath, rel, rel2 string) error {
	if err := requireNonEmpty("path proyek", projectPath); err != nil {
		return err
	}
	if err := requireNonEmpty("path file", rel); err != nil {
		return err
	}
	return files.FileOp(op, projectPath, rel, rel2)
}

// SearchFiles mencari nama/isi file di dalam proyek (maks 200 hasil).
func (a *App) SearchFiles(projectPath, query, mode string) (string, error) {
	if err := requireNonEmpty("path proyek", projectPath); err != nil {
		return "", err
	}
	if mode == "" {
		mode = "content"
	}
	hits, err := files.SearchFiles(projectPath, query, mode)
	if err != nil {
		return "", err
	}
	return jsonString(hits)
}

// AnalyzeCode menjalankan review aturan lokal atas content (maks 1 MB).
func (a *App) AnalyzeCode(content string) (string, error) {
	if len(content) > analyze.MaxInputBytes {
		return "", fmt.Errorf("kode terlalu besar untuk di-review: %d byte (maks %d)", len(content), analyze.MaxInputBytes)
	}
	return jsonString(analyze.Analyze(content))
}

// --- Git ---

// Git menjalankan git whitelist; yang mengubah repo wajib approved=true.
func (a *App) Git(projectPath, argsJSON string, approved bool) (string, error) {
	if err := requireNonEmpty("path proyek", projectPath); err != nil {
		return "", err
	}
	var args []string
	if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
		return "", fmt.Errorf("argsJSON git tidak valid: %w", err)
	}
	res, err := gitx.Run(projectPath, args, approved)
	if err != nil {
		return "", err
	}
	return jsonString(res)
}

// --- Proses & harness ---

// StartProcess menjalankan perintah shell; event "<eventPrefix>:<id>".
func (a *App) StartProcess(id, cwd, shell, command, eventPrefix string) error {
	if err := requireNonEmpty("id proses", id); err != nil {
		return err
	}
	if err := requireNonEmpty("perintah", command); err != nil {
		return err
	}
	if eventPrefix == "" {
		eventPrefix = "proc"
	}
	return a.procs.Start(id, cwd, shell, command, eventPrefix)
}

// KillProcess menghentikan proses id.
func (a *App) KillProcess(id string) error {
	if err := requireNonEmpty("id proses", id); err != nil {
		return err
	}
	return a.procs.Kill(id)
}

// DetectCLI mencari CLI harness (claude/opencode/pi/git/wsl) di PATH.
func (a *App) DetectCLI(name string) (string, error) {
	res, err := proc.DetectCLI(name)
	if err != nil {
		return "", err
	}
	return jsonString(res)
}

// RunHarness menjalankan template CLI harness; event "harness:<id>".
// Persetujuan pengguna dilakukan frontend sebelum memanggil method ini.
func (a *App) RunHarness(id, template, prompt, cwd string) error {
	if err := requireNonEmpty("id proses", id); err != nil {
		return err
	}
	if err := requireNonEmpty("template harness", template); err != nil {
		return err
	}
	return a.procs.RunHarness(id, template, prompt, cwd)
}

// --- Chat AI & secret ---

// providerKey mengambil API key profil provider dari secret store:
// "provider:<profileId>" didahulukan; key legacy "provider" HANYA untuk
// profil asal migrasi yang tercatat (audit 2027-01-01), tidak pernah
// untuk profil lain atau profileID kosong. Nilai key tidak pernah
// dikembalikan ke frontend.
func (a *App) providerKey(profileID string) (string, error) {
	return a.secrets.ProviderKey(profileID)
}

// MigrateLegacySecret menyalin API key legacy "provider" ke nama per
// profil "provider:<profileID>" dan mencatat profil itu sebagai asal
// migrasi. Hanya migrasi PERTAMA yang mengklaim key legacy; migrasi
// profil lain sesudahnya no-op (key tidak disalin ke profil lain).
// Key legacy tidak dihapus; idempoten untuk profil asal.
func (a *App) MigrateLegacySecret(profileID string) error {
	if err := a.ready(); err != nil {
		return err
	}
	return a.secrets.MigrateLegacyProviderSecret(profileID)
}

// ExtractFile mengekstrak teks file lampiran secara lokal (v2.3.0):
// teks/kode, PDF, DOCX, XLSX, PPTX. base64Content maks ~14 MB (≈10 MB
// file). Hasil JSON selalu {"ok":bool,"kind":string,"text":string,
// "message":string}; format tak dikenal/rusak dilaporkan ok=false + pesan
// jelas, bukan error binding.
func (a *App) ExtractFile(name, base64Content string) (string, error) {
	return jsonString(extract.Extract(name, base64Content))
}

// ChatComplete memanggil provider OpenAI-compatible. API key diambil dari
// secret store di Go per profil providerId (key legacy hanya untuk
// profil asal migrasi), tidak pernah dari frontend. Provider lokal
// loopback dipanggil tanpa key; redirect ber-body/lintas host/berubah
// skema ditolak. Hasil return adalah teks jawaban polos (bukan JSON).
//
// reqJSON boleh memuat projectPath/projectName. Field lama
// approvedSensitiveFiles DIABAIKAN backend (tidak dipercaya dari
// request/impor): persetujuan baca sensitif selalu diminta per chat.
// Bila projectPath terisi, agent bisa membaca dan mengubah folder
// proyek aktif lewat tools (file sensitif butuh izin baca terikat
// target+hash, tulis/edit selalu butuh izin dengan diff UTUH).
// Event "chat:<id>" payload JSON:
//   - {type:"chunk", data}
//   - {type:"progress", step, action, detail, filesRead, filesChanged}
//     action: waiting_provider|list_files|read_file|search_text|
//     write_file|edit_file|fallback_context|sensitive_request
//   - {type:"sensitive_request", step, detail:relPath, resolvedPath,
//     sha256} (tunggu maks 60 dtk)
//   - {type:"write_request", step, detail:relPath, action, diff (utuh),
//     isNew, baseSha256, newSha256, baseBytes, newBytes,
//     diffTruncated:false} (tunggu maks 120 dtk)
//   - {type:"done", note?, filesRead, filesChanged,
//     contextMode:"tools"|"fallback"|"none"}
//   - {type:"error", data, code?, status?, retryAfterSeconds?, filesRead, filesChanged, contextMode}
//     code terstruktur: http_<status>|timeout|cancelled|network|provider_error|
//     invalid_response|missing_api_key (data juga berawalan "[provider:<code>]")
//
// Tanpa projectPath perilakunya chat streaming biasa (contextMode "none").
// Batas waktu total 3 menit, per permintaan provider 90 detik; Stop
// (CancelChat) menghentikan permintaan, loop tool, dan penantian izin.
func (a *App) ChatComplete(reqJSON string) (string, error) {
	if err := a.ready(); err != nil {
		return "", err
	}
	var req chat.Request
	if err := json.Unmarshal([]byte(reqJSON), &req); err != nil {
		return "", fmt.Errorf("permintaan chat tidak valid: %w", err)
	}
	if err := requireNonEmpty("id chat", req.ID); err != nil {
		return "", err
	}
	emitPayload := func(payload map[string]any) {
		data, _ := json.Marshal(payload)
		a.emit("chat:"+req.ID, string(data))
	}
	// emitError menyertakan kode/status/Retry-After terstruktur dari
	// backend (chat.ErrorInfo) agar frontend bisa menerjemahkan error
	// provider (401/429/503/timeout/...) tanpa mengurai teks pesan.
	// Pesan data sendiri juga berawalan "[provider:<kode>]".
	emitError := func(err error, filesRead, filesChanged []string, contextMode string) {
		if filesRead == nil {
			filesRead = []string{}
		}
		if filesChanged == nil {
			filesChanged = []string{}
		}
		payload := map[string]any{
			"type": "error", "data": err.Error(),
			"filesRead": filesRead, "filesChanged": filesChanged,
			"contextMode": contextMode,
		}
		code, status, retry := chat.ErrorInfo(err)
		if code == "" && strings.HasPrefix(err.Error(), "[provider:") {
			if end := strings.Index(err.Error(), "]"); end > len("[provider:") {
				code = err.Error()[len("[provider:"):end]
			}
		}
		if code != "" {
			payload["code"] = code
			if status != 0 {
				payload["status"] = status
			}
			if retry > 0 {
				payload["retryAfterSeconds"] = retry
			}
		}
		emitPayload(payload)
	}
	apiKey, err := a.providerKey(req.ProviderID)
	if err != nil {
		emitError(err, nil, nil, chat.ContextModeNone)
		return "", err
	}
	if !chat.ProviderReady(req.BaseURL, apiKey) {
		err := errors.New("[provider:missing_api_key] API key belum diatur; isi di Settings → Providers")
		emitError(err, nil, nil, chat.ContextModeNone)
		return "", err
	}
	// Daftarkan pembatalan agar CancelChat (tombol Stop) menghentikan
	// permintaan provider sungguhan, bukan hanya mengabaikan stream.
	ctx, cancel := context.WithCancel(context.Background())
	a.chatMu.Lock()
	if prev, exists := a.chatCancels[req.ID]; exists {
		prev() // chat lama dengan id sama digantikan
	}
	a.chatCancels[req.ID] = cancel
	a.chatMu.Unlock()
	defer func() {
		a.chatMu.Lock()
		delete(a.chatCancels, req.ID)
		a.chatMu.Unlock()
		cancel()
	}()
	res, err := a.chat.CompleteWithProject(ctx, req, apiKey, chat.Options{
		OnEvent: func(ev chat.Event) {
			switch ev.Type {
			case "chunk":
				emitPayload(map[string]any{"type": "chunk", "data": ev.Data})
			case "progress":
				filesRead := ev.FilesRead
				if filesRead == nil {
					filesRead = []string{}
				}
				filesChanged := ev.FilesChanged
				if filesChanged == nil {
					filesChanged = []string{}
				}
				emitPayload(map[string]any{
					"type": "progress", "step": ev.Step, "action": ev.Action,
					"detail": ev.Detail, "filesRead": filesRead,
					"filesChanged": filesChanged,
				})
			}
		},
		// Izin baca file sensitif: daftarkan penantian DULU, baru emit
		// sensitive_request, agar ApproveSensitiveFile dari UI tidak
		// pernah datang sebelum backend siap menerimanya.
		ApproveSensitive: func(actx context.Context, step int, relPath, resolvedRel, sha256 string) bool {
			ch := a.registerWaiter(&a.sensitiveWaiters, req.ID, relPath)
			defer a.unregisterWaiter(&a.sensitiveWaiters, req.ID, relPath, ch)
			emitPayload(map[string]any{
				"type": "sensitive_request", "step": step, "detail": relPath,
				"resolvedPath": resolvedRel, "sha256": sha256,
			})
			select {
			case approved := <-ch:
				return approved
			case <-actx.Done():
				return false
			}
		},
		// Izin tulis/edit file: sama, dengan diff pratinjau untuk UI.
		ApproveWrite: func(actx context.Context, wa chat.WriteApproval) bool {
			ch := a.registerWaiter(&a.writeWaiters, req.ID, wa.RelPath)
			defer a.unregisterWaiter(&a.writeWaiters, req.ID, wa.RelPath, ch)
			// Diff UTUH (tidak dipotong backend) + hash isi lama/baru.
			emitPayload(map[string]any{
				"type": "write_request", "step": wa.Step, "detail": wa.RelPath,
				"action": wa.Action, "diff": wa.Diff, "isNew": wa.IsNew,
				"baseSha256": wa.BaseSHA256, "newSha256": wa.NewSHA256,
				"baseBytes": wa.BaseBytes, "newBytes": wa.NewBytes,
				"diffTruncated": false,
			})
			select {
			case approved := <-ch:
				return approved
			case <-actx.Done():
				return false
			}
		},
	})
	if err != nil {
		emitError(err, res.FilesRead, res.FilesChanged, res.ContextMode)
		return "", err
	}
	done := map[string]any{
		"type": "done", "filesRead": res.FilesRead,
		"filesChanged": res.FilesChanged, "contextMode": res.ContextMode,
	}
	if res.Note != "" {
		done["note"] = res.Note
	}
	emitPayload(done)
	return res.Text, nil
}

// registerWaiter mendaftarkan penantian keputusan izin untuk chatID+relPath
// dan mengembalikan channel keputusannya. Penantian lama untuk path yang
// sama (seharusnya tidak terjadi; loop tool berurutan) diselesaikan
// sebagai penolakan.
func (a *App) registerWaiter(waiters *map[string]map[string]chan bool, chatID, relPath string) chan bool {
	a.sensitiveMu.Lock()
	defer a.sensitiveMu.Unlock()
	if *waiters == nil {
		*waiters = map[string]map[string]chan bool{}
	}
	byPath := (*waiters)[chatID]
	if byPath == nil {
		byPath = map[string]chan bool{}
		(*waiters)[chatID] = byPath
	}
	if prev, exists := byPath[relPath]; exists {
		select {
		case prev <- false:
		default:
		}
	}
	ch := make(chan bool, 1)
	byPath[relPath] = ch
	return ch
}

// unregisterWaiter menghapus penantian yang sudah selesai, hanya bila
// channel-nya masih yang terdaftar (bukan penggantinya).
func (a *App) unregisterWaiter(waiters *map[string]map[string]chan bool, chatID, relPath string, ch chan bool) {
	a.sensitiveMu.Lock()
	defer a.sensitiveMu.Unlock()
	if byPath := (*waiters)[chatID]; byPath != nil && byPath[relPath] == ch {
		delete(byPath, relPath)
		if len(byPath) == 0 {
			delete(*waiters, chatID)
		}
	}
}

// resolveWaiter menyampaikan keputusan pengguna ke penantian izin.
// Mengembalikan false bila tidak ada penantian yang cocok (aman dipanggil
// kapan pun, termasuk keputusan ganda atau terlambat).
func (a *App) resolveWaiter(waiters *map[string]map[string]chan bool, chatID, relPath string, approved bool) bool {
	a.sensitiveMu.Lock()
	var ch chan bool
	if byPath := (*waiters)[chatID]; byPath != nil {
		ch = byPath[relPath]
		if ch != nil {
			delete(byPath, relPath)
			if len(byPath) == 0 {
				delete(*waiters, chatID)
			}
		}
	}
	a.sensitiveMu.Unlock()
	if ch == nil {
		return false
	}
	select {
	case ch <- approved:
	default:
	}
	return true
}

// ApproveSensitiveFile menyelesaikan penantian sensitive_request untuk
// chatID+relPath (v2.4.0): approved=true mengizinkan agent membaca file
// sensitif itu, false menolaknya. Aman dipanggil kapan pun; tanpa
// penantian yang cocok tidak terjadi apa-apa.
func (a *App) ApproveSensitiveFile(chatID, relPath string, approved bool) error {
	a.resolveWaiter(&a.sensitiveWaiters, chatID, strings.TrimSpace(relPath), approved)
	return nil
}

// ApproveWrite menyelesaikan penantian write_request untuk chatID+relPath
// (v2.4.0): approved=true menerapkan write_file/edit_file yang
// dipratinjau, false membatalkannya (file tidak berubah). Aman dipanggil
// kapan pun; tanpa penantian yang cocok tidak terjadi apa-apa.
func (a *App) ApproveWrite(chatID, relPath string, approved bool) error {
	a.resolveWaiter(&a.writeWaiters, chatID, strings.TrimSpace(relPath), approved)
	return nil
}

// CancelChat membatalkan ChatComplete yang sedang berjalan (semua id),
// termasuk penantian izin baca sensitif dan izin tulis (diselesaikan
// sebagai penolakan). Aman dipanggil kapan pun, termasuk saat tidak ada
// chat berjalan.
func (a *App) CancelChat() error {
	a.chatMu.Lock()
	cancels := make([]context.CancelFunc, 0, len(a.chatCancels))
	for id, cancel := range a.chatCancels {
		cancels = append(cancels, cancel)
		delete(a.chatCancels, id)
	}
	a.chatMu.Unlock()
	a.sensitiveMu.Lock()
	var waiters []chan bool
	for _, registry := range []map[string]map[string]chan bool{a.sensitiveWaiters, a.writeWaiters} {
		for chatID, byPath := range registry {
			for _, ch := range byPath {
				waiters = append(waiters, ch)
			}
			delete(registry, chatID)
		}
	}
	a.sensitiveMu.Unlock()
	for _, ch := range waiters {
		select {
		case ch <- false:
		default:
		}
	}
	for _, cancel := range cancels {
		cancel()
	}
	return nil
}

// ListModels mengambil daftar model provider (GET {baseURL}/models)
// memakai API key profil providerID ("provider:<id>"; key legacy hanya
// untuk profil asal migrasi). Hasil JSON selalu
// {"ok":bool,"models":[string],"message":string,"code"?,"status"?,
// "retryAfterSeconds"?}; kegagalan provider
// dilaporkan ok=false + pesan jelas, bukan error binding, agar frontend
// tetap bisa menawarkan isian model manual.
func (a *App) ListModels(baseURL, providerID string) (string, error) {
	fail := func(msg string) (string, error) {
		return jsonString(chat.ModelsResult{OK: false, Models: []string{}, Message: msg, Code: "invalid_request"})
	}
	if err := a.ready(); err != nil {
		return fail("Penyimpanan aplikasi belum siap: " + err.Error())
	}
	apiKey, err := a.providerKey(providerID)
	if err != nil {
		return fail("Gagal membaca API key tersimpan: " + err.Error())
	}
	res := a.chat.ListModels(context.Background(), baseURL, apiKey)
	return jsonString(res)
}

// TestConnection memeriksa provider lewat GET /models memakai key profil
// providerID (key legacy hanya untuk profil asal migrasi).
func (a *App) TestConnection(baseURL, model, providerID string) (string, error) {
	if err := a.ready(); err != nil {
		return "", err
	}
	apiKey, err := a.providerKey(providerID)
	if err != nil {
		return jsonString(chat.TestResult{OK: false, Message: "Gagal membaca API key tersimpan: " + err.Error(), Code: "secret_read_failed"})
	}
	res := a.chat.TestConnection(context.Background(), baseURL, model, apiKey)
	return jsonString(res)
}

// GenerateImage membuat gambar lewat POST {baseURL}/images/generations
// (v2.2.0). reqJSON {baseURL, model, prompt, providerId}; API key dari
// secret store profil providerId (key legacy hanya profil asal), tidak
// pernah dari frontend. Hasil JSON selalu
// {"ok":true,"image":"data:image/png;base64,..."|url} atau
// {"ok":false,"message":"..."} — kegagalan provider/validasi dilaporkan
// ok=false + pesan jelas, bukan error binding.
func (a *App) GenerateImage(reqJSON string) (string, error) {
	fail := func(msg string) (string, error) {
		return jsonString(chat.ImageResult{OK: false, Message: msg, Code: "invalid_request"})
	}
	if err := a.ready(); err != nil {
		return fail("Penyimpanan aplikasi belum siap: " + err.Error())
	}
	var req chat.ImageRequest
	if err := json.Unmarshal([]byte(reqJSON), &req); err != nil {
		return fail("Permintaan gambar tidak valid: " + err.Error())
	}
	apiKey, err := a.providerKey(req.ProviderID)
	if err != nil {
		return fail("Gagal membaca API key tersimpan: " + err.Error())
	}
	res := a.chat.GenerateImage(context.Background(), req, apiKey)
	return jsonString(res)
}

// SetSecret menyimpan secret terenkripsi; nilai tidak pernah dikembalikan.
// Nama yang valid termasuk "provider" (legacy) dan "provider:<profileId>"
// (v2.3.0); nama lain ber-":" ditolak secret store.
func (a *App) SetSecret(name, value string) error {
	if err := a.ready(); err != nil {
		return err
	}
	return a.secrets.Set(name, value)
}

// HasSecret melaporkan apakah secret tersimpan.
func (a *App) HasSecret(name string) (bool, error) {
	if err := a.ready(); err != nil {
		return false, err
	}
	return a.secrets.Has(name)
}

// ProviderReady melaporkan apakah provider siap dipanggil backend
// untuk profil providerID pada baseURL ini: provider lokal (loopback,
// mis. Ollama/LM Studio) siap TANPA API key; provider jauh wajib punya
// key profilnya (key legacy hanya untuk profil asal migrasi). Frontend
// wajib memakai ini untuk logika hasKey, bukan HasSecret mentah, agar
// provider lokal benar-benar dipanggil.
func (a *App) ProviderReady(baseURL, providerID string) (bool, error) {
	if err := a.ready(); err != nil {
		return false, err
	}
	apiKey, err := a.providerKey(providerID)
	if err != nil {
		return false, err
	}
	return chat.ProviderReady(baseURL, apiKey), nil
}

// DeleteSecret menghapus secret.
func (a *App) DeleteSecret(name string) error {
	if err := a.ready(); err != nil {
		return err
	}
	return a.secrets.Delete(name)
}

// --- MCP ---

// MCPStart memulai server MCP di 127.0.0.1; token dikembalikan sekali.
func (a *App) MCPStart(cfgJSON string) (string, error) {
	var cfg mcp.Config
	if err := json.Unmarshal([]byte(cfgJSON), &cfg); err != nil {
		return "", fmt.Errorf("konfigurasi MCP tidak valid: %w", err)
	}
	res, err := a.mcp.Start(cfg)
	if err != nil {
		return "", err
	}
	return jsonString(res)
}

// MCPStop menghentikan server MCP.
func (a *App) MCPStop() error { return a.mcp.Stop() }

// MCPStatus melaporkan {running, port, developerMode}.
func (a *App) MCPStatus() (string, error) { return jsonString(a.mcp.Status()) }

// MCPAudit mengembalikan audit log panggilan tool MCP.
func (a *App) MCPAudit() (string, error) { return jsonString(a.mcp.Audit()) }

// MCPDecide menyampaikan keputusan pengguna atas pending approval MCP.
func (a *App) MCPDecide(id string, approved bool) error {
	if err := requireNonEmpty("id approval", id); err != nil {
		return err
	}
	return a.mcp.Decide(id, approved)
}

// --- Update ---

// DefaultUpdateURL adalah API release resmi Lexosflow di GitHub.
const DefaultUpdateURL = "https://api.github.com/repos/tyranproject/Lexosflow/releases/latest"

// releasePageURL adalah halaman release resmi yang dibuka OpenReleasePage.
// Sengaja tidak diekspos ke frontend (tidak ditampilkan di aplikasi).
const releasePageURL = "https://github.com/tyranproject/Lexosflow/releases/latest"

// OpenReleasePage membuka halaman release resmi Lexosflow di browser
// pengguna. URL tertanam di backend dan tidak dikembalikan ke frontend.
func (a *App) OpenReleasePage() error {
	ctx, err := a.dialogCtx()
	if err != nil {
		return err
	}
	wailsruntime.BrowserOpenURL(ctx, releasePageURL)
	return nil
}

// CheckUpdate memeriksa URL JSON versi (field version/tag_name) dan
// membandingkannya sederhana dengan versi aplikasi. URL kosong memakai
// release resmi GitHub; isi "off" untuk menonaktifkan. Tidak mengunduh
// apa pun; unduhan tetap keputusan pengguna. Hasil JSON selalu memuat
// ok, message, dan updateAvailable (latest hanya bila berhasil dibaca);
// URL update tidak pernah ditampilkan ke frontend.
func (a *App) CheckUpdate(updateURL string) (string, error) {
	fail := func(msg string) (string, error) {
		return jsonString(map[string]any{
			"ok": false, "updateAvailable": false, "message": msg,
		})
	}
	updateURL = strings.TrimSpace(updateURL)
	if strings.EqualFold(updateURL, "off") || strings.EqualFold(updateURL, "nonaktif") {
		return fail("Pemeriksaan update nonaktif.")
	}
	if updateURL == "" {
		updateURL = DefaultUpdateURL
	}
	u, err := url.Parse(updateURL)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return fail("URL update tidak valid.")
	}
	if u.User != nil {
		return fail("URL update tidak boleh memuat userinfo (user:password@host).")
	}
	host := strings.ToLower(u.Hostname())
	if u.Scheme == "http" && host != "localhost" && host != "127.0.0.1" && host != "::1" {
		return fail("URL update wajib https.")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, updateURL, nil)
	if err != nil {
		return fail("URL update tidak bisa dipakai: " + err.Error())
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "Lexosflow/"+Version)
	client := &http.Client{
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return errors.New("terlalu banyak redirect")
			}
			if req.URL.User != nil {
				return errors.New("redirect update ber-userinfo ditolak")
			}
			if req.URL.Scheme != via[0].URL.Scheme {
				return errors.New("redirect update berubah skema ditolak")
			}
			return nil
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		return fail("Tidak bisa memeriksa update: " + err.Error())
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return fail("Gagal membaca respons server update: " + err.Error())
	}
	if resp.StatusCode != http.StatusOK {
		return fail(fmt.Sprintf("Server update menolak (HTTP %d).", resp.StatusCode))
	}
	var parsed struct {
		Version string `json:"version"`
		TagName string `json:"tag_name"`
	}
	if err := json.Unmarshal(data, &parsed); err != nil {
		return fail("Respons update bukan JSON versi yang dikenali.")
	}
	latest := strings.TrimSpace(parsed.Version)
	if latest == "" {
		latest = strings.TrimSpace(parsed.TagName)
	}
	latest = strings.TrimPrefix(latest, "v")
	if latest == "" {
		return fail("Respons update tidak memuat field version/tag_name.")
	}
	if !validVersion(latest) {
		return fail(fmt.Sprintf("Versi dari server update tidak dikenali: %q.", latest))
	}
	if compareVersion(latest, Version) > 0 {
		return jsonString(map[string]any{
			"ok": true, "latest": latest, "updateAvailable": true,
			"message": fmt.Sprintf("Versi baru %s tersedia (sekarang %s). Unduh dari halaman release resmi Lexosflow.", latest, Version),
		})
	}
	return jsonString(map[string]any{
		"ok": true, "latest": latest, "updateAvailable": false,
		"message": fmt.Sprintf("Sudah versi terbaru (%s).", Version),
	})
}

// validVersion memeriksa versi titik-numerik (mis. "2.1.0"; sufiks
// prerelease seperti "0-beta" pada komponen diperbolehkan, komponen tanpa
// angka sama sekali ditolak).
func validVersion(v string) bool {
	if v == "" {
		return false
	}
	for _, part := range strings.Split(v, ".") {
		if part == "" || part[0] < '0' || part[0] > '9' {
			return false
		}
	}
	return true
}

// compareVersion membandingkan versi titik-numerik sederhana ("2.1.0" > "2.0.9").
func compareVersion(a, b string) int {
	pa := strings.Split(a, ".")
	pb := strings.Split(b, ".")
	for i := 0; i < len(pa) || i < len(pb); i++ {
		var na, nb int
		if i < len(pa) {
			na = versionPart(pa[i])
		}
		if i < len(pb) {
			nb = versionPart(pb[i])
		}
		if na != nb {
			if na > nb {
				return 1
			}
			return -1
		}
	}
	return 0
}

// versionPart mengambil awalan numerik satu komponen versi ("0-beta" -> 0).
func versionPart(part string) int {
	i := 0
	for i < len(part) && part[i] >= '0' && part[i] <= '9' {
		i++
	}
	n, err := strconv.Atoi(part[:i])
	if err != nil {
		return 0
	}
	return n
}

// --- Terminal PTY penuh (v2.6.0) & embedding ---

// StartPTY memulai shell interaktif persisten per tab terminal di atas
// PTY sungguhan (ConPTY di Windows, PTY Unix di Linux/macOS). Output
// mentah mengalir ke event "pty:<id>" {"type":"data"|"exit",...}.
// Mengembalikan JSON {"mode":"pty"|"fallback","shell":<id shell>}:
// "fallback" berarti PTY gagal dan shell berjalan persisten lewat pipa
// (bukan TTY) — UI wajib melabelinya, bukan menyamarkannya sebagai PTY.
func (a *App) StartPTY(id, cwd, shell string, cols, rows int) (string, error) {
	if err := requireNonEmpty("id terminal", id); err != nil {
		return "", err
	}
	mode, err := proc.StartPTY(a.emit, id, cwd, shell, cols, rows)
	if err != nil {
		return "", err
	}
	return jsonString(map[string]any{"mode": mode, "shell": shell})
}

// WritePTY meneruskan input pengguna (ketikan/paste/Ctrl+C) ke shell
// persisten id.
func (a *App) WritePTY(id, data string) error {
	if err := requireNonEmpty("id terminal", id); err != nil {
		return err
	}
	return proc.WritePTY(id, data)
}

// ResizePTY mengubah ukuran terminal PTY id (kolom x baris).
func (a *App) ResizePTY(id string, cols, rows int) error {
	if err := requireNonEmpty("id terminal", id); err != nil {
		return err
	}
	return proc.ResizePTY(id, cols, rows)
}

// KillPTY menghentikan shell persisten id beserta pohon anaknya; event
// exit tetap dikirim ke "pty:<id>".
func (a *App) KillPTY(id string) error {
	if err := requireNonEmpty("id terminal", id); err != nil {
		return err
	}
	return proc.KillPTY(id)
}

// EmbedTexts membuat embedding teks lewat provider OpenAI-compatible
// (internal/chat). reqJSON: {baseURL, model, providerId?, texts:[...]};
// API key diambil backend dari secret store per profil provider
// (a.providerKey; key legacy hanya profil asal) dan tidak pernah dari frontend.
// Mengembalikan JSON hasil embedding dari chat.EmbedTexts apa adanya.
func (a *App) EmbedTexts(reqJSON string) (string, error) {
	if err := a.ready(); err != nil {
		return "", err
	}
	if err := requireNonEmpty("permintaan embedding", reqJSON); err != nil {
		return "", err
	}
	return chat.EmbedTexts(context.Background(), reqJSON, a.providerKey)
}
