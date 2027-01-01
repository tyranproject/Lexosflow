// Package mcp adalah server MCP (Model Context Protocol) tertanam:
// HTTP JSON-RPC 2.0 di 127.0.0.1 saja, auth Bearer token wajib.
// Tools read bebas untuk proyek yang diizinkan; tools write hanya bila
// developerMode aktif DAN disetujui pengguna di aplikasi (event
// "mcp:approval" ke frontend, keputusan lewat MCPDecide, tunggu maks 120 dtk).
// Semua panggilan tool dicatat di audit log (maks 200 entri).
//
// Keamanan: blocklist bawaan adalah daftar sensitif yang sama persis
// dengan Agent (projectctx.IsSensitive) dinilai dari TARGET sebenarnya
// setelah symlink dievaluasi, plus hardlink alias diblokir, di samping
// blocklist pengguna; hasil search_code/list_files disaring dengan
// penilaian target yang sama. Persetujuan write/edit/delete/
// run_command/save_memory menyertakan pratinjau UTUH (tidak dipotong)
// dan terikat hash SHA-256 isi/keadaan saat persetujuan diminta:
// keadaan yang berubah sesudah persetujuan (TOCTOU) membatalkan
// eksekusi. Ada batas laju permintaan/auth/write, batas konkurensi,
// timeout HTTP dan per perintah, dan run_command dihentikan pohon
// prosesnya saat timeout. Percobaan auth gagal tidak membanjiri audit
// log utama (diringkas maks satu entri per menit); save_memory memakai
// UpdateState (load-modify-save di bawah lock store).
package mcp

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"lexosflow/internal/files"
	"lexosflow/internal/gitx"
	"lexosflow/internal/projectctx"
)

// Config adalah konfigurasi MCPStart dari frontend.
type Config struct {
	Port            int      `json:"port"`
	AllowedProjects []string `json:"allowedProjects"`
	DeveloperMode   bool     `json:"developerMode"`
	Blocklist       []string `json:"blocklist"`
}

// StartResult adalah hasil MCPStart; token ditampilkan sekali ke pengguna.
type StartResult struct {
	Port  int    `json:"port"`
	Token string `json:"token"`
	URL   string `json:"url"`
}

// Status adalah hasil MCPStatus.
type Status struct {
	Running       bool `json:"running"`
	Port          int  `json:"port"`
	DeveloperMode bool `json:"developerMode"`
}

// AuditEntry adalah satu baris audit log.
type AuditEntry struct {
	Time   string `json:"time"`
	Tool   string `json:"tool"`
	Detail string `json:"detail"`
	OK     bool   `json:"ok"`
}

// Version adalah versi aplikasi yang dilaporkan di serverInfo MCP.
const Version = "2.7.1"

const (
	maxAudit         = 200
	approvalWait     = 120 * time.Second
	maxBodyBytes     = 4 << 20
	maxCommandOutput = 64 << 10
	// authAuditInterval membatasi entri audit percobaan auth gagal.
	authAuditInterval = time.Minute

	// Batas laju & konkurensi (per menit, jendela geser).
	defaultMaxRequestsPerMinute  = 120
	defaultMaxWritesPerMinute    = 30
	defaultMaxAuthFailsPerMinute = 30
	maxConcurrentTools           = 8
	defaultCommandTimeout        = 60 * time.Second
	// Batas manifest delete_file agar pratinjau utuh + hash tetap wajar.
	maxDeleteFiles      = 10000
	maxDeleteTotalBytes = 64 << 20
)

// Server adalah server MCP; satu instance per aplikasi.
type Server struct {
	mu       sync.Mutex
	httpSrv  *http.Server
	listener net.Listener
	cfg      Config
	token    string
	audit    []AuditEntry
	pending  map[string]chan bool

	// OnApproval dipanggil dengan payload JSON {id,tool,detail} saat write
	// tool menunggu keputusan pengguna.
	OnApproval func(payloadJSON string)
	// LoadState mengembalikan state JSON tersimpan (untuk list_projects,
	// list_tasks, search_memories, save_memory).
	LoadState func() (string, error)
	// SaveState menyimpan state JSON (cadangan save_memory bila
	// UpdateState tidak dipasang).
	SaveState func(string) error
	// UpdateState menjalankan load-modify-save state di bawah lock store
	// (jalur utama save_memory, mencegah lost-update terhadap frontend).
	UpdateState func(fn func(current string) (string, error)) error

	approvalTimeout       time.Duration // dapat diperkecil di test
	commandTimeout        time.Duration // dapat diperkecil di test
	maxRequestsPerMinute  int
	maxWritesPerMinute    int
	maxAuthFailsPerMinute int

	// Pembatas laju jendela geser (dilindungi mu) dan semafor konkurensi.
	requestTimes  []time.Time
	writeTimes    []time.Time
	authFailTimes []time.Time
	sem           chan struct{}

	// Pembatas banjir audit auth gagal (dilindungi mu).
	authFailPending int
	authAuditLast   time.Time
}

// NewServer membuat Server kosong (belum berjalan).
func NewServer() *Server {
	return &Server{
		pending: map[string]chan bool{}, approvalTimeout: approvalWait,
		commandTimeout:        defaultCommandTimeout,
		maxRequestsPerMinute:  defaultMaxRequestsPerMinute,
		maxWritesPerMinute:    defaultMaxWritesPerMinute,
		maxAuthFailsPerMinute: defaultMaxAuthFailsPerMinute,
		sem:                   make(chan struct{}, maxConcurrentTools),
	}
}

// canonicalPath menormalkan path proyek dan mengevaluasi symlink-nya
// bila ada, agar proyek yang diizinkan tidak bisa diakses lewat alias
// yang berbeda maupun sebaliknya.
func canonicalPath(path string) string {
	abs, err := filepath.Abs(path)
	if err != nil {
		return filepath.Clean(path)
	}
	abs = filepath.Clean(abs)
	if evaluated, err := filepath.EvalSymlinks(abs); err == nil {
		return filepath.Clean(evaluated)
	}
	return abs
}

// allowRate mencatat satu kejadian pada jendela geser 1 menit dan
// melaporkan apakah masih di bawah limit. Pemanggil memegang s.mu.
func allowRate(times *[]time.Time, limit int, now time.Time) bool {
	if limit <= 0 {
		return true
	}
	cutoff := now.Add(-time.Minute)
	kept := (*times)[:0]
	for _, t := range *times {
		if t.After(cutoff) {
			kept = append(kept, t)
		}
	}
	*times = kept
	if len(kept) >= limit {
		return false
	}
	*times = append(*times, now)
	return true
}

func randomHex(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// Start memulai server di 127.0.0.1:cfg.Port (0 = port acak).
func (s *Server) Start(cfg Config) (*StartResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.httpSrv != nil {
		return nil, errors.New("server MCP sudah berjalan; hentikan dulu")
	}
	if cfg.Port < 0 || cfg.Port > 65535 {
		return nil, fmt.Errorf("port MCP tidak valid: %d", cfg.Port)
	}
	allowed := []string{}
	for _, p := range cfg.AllowedProjects {
		if strings.TrimSpace(p) == "" {
			continue
		}
		allowed = append(allowed, canonicalPath(p))
	}
	cfg.AllowedProjects = allowed
	token, err := randomHex(32)
	if err != nil {
		return nil, err
	}
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", cfg.Port))
	if err != nil {
		return nil, fmt.Errorf("membuka port MCP: %w", err)
	}
	s.cfg = cfg
	s.token = token
	s.listener = ln
	// Timeout HTTP lengkap: header 10 dtk, baca body 30 dtk, tulis
	// respons 240 dtk (persetujuan maks 120 dtk + perintah 60 dtk +
	// margin), idle 60 dtk, header maks 16 KB.
	s.httpSrv = &http.Server{
		Handler: s, ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout: 30 * time.Second, WriteTimeout: 240 * time.Second,
		IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16 << 10,
	}
	go func() { _ = s.httpSrv.Serve(ln) }()
	port := ln.Addr().(*net.TCPAddr).Port
	return &StartResult{Port: port, Token: token, URL: fmt.Sprintf("http://127.0.0.1:%d/mcp", port)}, nil
}

// Stop menghentikan server dan menolak approval yang masih menunggu.
func (s *Server) Stop() error {
	s.mu.Lock()
	srv := s.httpSrv
	s.httpSrv = nil
	s.listener = nil
	s.token = ""
	pending := s.pending
	s.pending = map[string]chan bool{}
	s.mu.Unlock()
	for _, ch := range pending {
		select {
		case ch <- false:
		default:
		}
	}
	if srv == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return srv.Shutdown(ctx)
}

// Status melaporkan keadaan server.
func (s *Server) Status() Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := Status{Running: s.httpSrv != nil, DeveloperMode: s.cfg.DeveloperMode}
	if s.listener != nil {
		st.Port = s.listener.Addr().(*net.TCPAddr).Port
	}
	return st
}

// Audit mengembalikan salinan audit log (terbaru di akhir).
func (s *Server) Audit() []AuditEntry {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]AuditEntry, len(s.audit))
	copy(out, s.audit)
	return out
}

// Decide menyampaikan keputusan pengguna untuk pending approval id.
func (s *Server) Decide(id string, approved bool) error {
	s.mu.Lock()
	ch, ok := s.pending[id]
	if ok {
		delete(s.pending, id)
	}
	s.mu.Unlock()
	if !ok {
		return fmt.Errorf("approval MCP %q tidak ditemukan (mungkin sudah kedaluwarsa)", id)
	}
	ch <- approved
	return nil
}

func (s *Server) addAudit(tool, detail string, ok bool) {
	if len(detail) > 300 {
		detail = detail[:300]
	}
	s.mu.Lock()
	s.audit = append(s.audit, AuditEntry{
		Time: time.Now().Format(time.RFC3339), Tool: tool, Detail: detail, OK: ok,
	})
	if len(s.audit) > maxAudit {
		s.audit = s.audit[len(s.audit)-maxAudit:]
	}
	s.mu.Unlock()
}

// addAuthAudit mencatat percobaan auth gagal tanpa membanjiri audit log
// utama: entri pertama dicatat, berikutnya diringkas jadi satu entri per
// authAuditInterval berisi jumlah percobaan sejak entri terakhir.
func (s *Server) addAuthAudit(remoteAddr string) {
	s.mu.Lock()
	s.authFailPending++
	now := time.Now()
	if !s.authAuditLast.IsZero() && now.Sub(s.authAuditLast) < authAuditInterval {
		s.mu.Unlock()
		return
	}
	count := s.authFailPending
	s.authFailPending = 0
	s.authAuditLast = now
	s.mu.Unlock()
	if count > 1 {
		s.addAudit("auth", fmt.Sprintf("%d percobaan token MCP salah/kosong (terakhir dari %s)", count, remoteAddr), false)
	} else {
		s.addAudit("auth", "token MCP salah/kosong dari "+remoteAddr, false)
	}
}

// --- HTTP / JSON-RPC ---

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

func writeRPC(w http.ResponseWriter, id json.RawMessage, result any, rpcErr *rpcError) {
	w.Header().Set("Content-Type", "application/json")
	resp := map[string]any{"jsonrpc": "2.0"}
	if len(id) > 0 {
		resp["id"] = json.RawMessage(id)
	} else {
		resp["id"] = nil
	}
	if rpcErr != nil {
		resp["error"] = rpcErr
	} else {
		resp["result"] = result
	}
	_ = json.NewEncoder(w).Encode(resp)
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	s.mu.Lock()
	token := s.token
	s.mu.Unlock()
	auth := r.Header.Get("Authorization")
	got := strings.TrimPrefix(auth, "Bearer ")
	if token == "" || subtle.ConstantTimeCompare([]byte(got), []byte(token)) != 1 {
		s.mu.Lock()
		allowed := allowRate(&s.authFailTimes, s.maxAuthFailsPerMinute, time.Now())
		s.mu.Unlock()
		s.addAuthAudit(r.RemoteAddr)
		if !allowed {
			http.Error(w, "too many requests", http.StatusTooManyRequests)
			return
		}
		w.Header().Set("WWW-Authenticate", "Bearer")
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxBodyBytes))
	if err != nil {
		writeRPC(w, nil, nil, &rpcError{-32700, "gagal membaca body"})
		return
	}
	var req rpcRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeRPC(w, nil, nil, &rpcError{-32700, "JSON tidak valid"})
		return
	}
	switch req.Method {
	case "initialize":
		writeRPC(w, req.ID, map[string]any{
			"protocolVersion": "2024-11-05",
			"capabilities":    map[string]any{"tools": map[string]any{}},
			"serverInfo":      map[string]any{"name": "lexosflow", "version": Version},
		}, nil)
	case "notifications/initialized", "notifications/cancelled":
		w.WriteHeader(http.StatusAccepted)
	case "ping":
		writeRPC(w, req.ID, map[string]any{}, nil)
	case "tools/list":
		writeRPC(w, req.ID, map[string]any{"tools": toolDefs()}, nil)
	case "tools/call":
		var params struct {
			Name      string         `json:"name"`
			Arguments map[string]any `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil || params.Name == "" {
			writeRPC(w, req.ID, nil, &rpcError{-32602, "params tools/call tidak valid"})
			return
		}
		if params.Arguments == nil {
			params.Arguments = map[string]any{}
		}
		// Batas laju: semua tools/call, dan lebih ketat untuk write.
		s.mu.Lock()
		rateOK := allowRate(&s.requestTimes, s.maxRequestsPerMinute, time.Now())
		if rateOK && writeTools[params.Name] {
			rateOK = allowRate(&s.writeTimes, s.maxWritesPerMinute, time.Now())
		}
		s.mu.Unlock()
		if !rateOK {
			s.addAudit(params.Name, "ditolak batas laju MCP", false)
			w.Header().Set("Retry-After", "60")
			writeRPC(w, req.ID, nil, &rpcError{-32000, "batas laju MCP tercapai; tunggu sebentar lalu coba lagi"})
			return
		}
		// Batas konkurensi: penantian persetujuan tidak boleh menumpuk
		// tanpa batas.
		select {
		case s.sem <- struct{}{}:
			defer func() { <-s.sem }()
		default:
			writeRPC(w, req.ID, nil, &rpcError{-32000, "server MCP sibuk: terlalu banyak panggilan bersamaan"})
			return
		}
		text, isErr := s.callTool(params.Name, params.Arguments)
		result := map[string]any{
			"content": []map[string]any{{"type": "text", "text": text}},
		}
		if isErr {
			result["isError"] = true
		}
		writeRPC(w, req.ID, result, nil)
	default:
		writeRPC(w, req.ID, nil, &rpcError{-32601, "method tidak dikenal: " + req.Method})
	}
}

func toolDefs() []map[string]any {
	str := map[string]any{"type": "string"}
	obj := func(props map[string]any, required ...string) map[string]any {
		schema := map[string]any{"type": "object", "properties": props}
		if len(required) > 0 {
			schema["required"] = required
		}
		return schema
	}
	return []map[string]any{
		{"name": "list_projects", "description": "Daftar proyek yang diizinkan untuk MCP.", "inputSchema": obj(map[string]any{})},
		{"name": "list_tasks", "description": "Daftar task board proyek (projectId atau projectPath opsional).", "inputSchema": obj(map[string]any{"projectId": str, "projectPath": str})},
		{"name": "read_file", "description": "Baca file teks di dalam proyek yang diizinkan.", "inputSchema": obj(map[string]any{"projectPath": str, "path": str}, "path")},
		{"name": "list_files", "description": "Daftar isi folder di dalam proyek yang diizinkan.", "inputSchema": obj(map[string]any{"projectPath": str, "path": str})},
		{"name": "search_code", "description": "Cari teks/nama file di proyek yang diizinkan.", "inputSchema": obj(map[string]any{"projectPath": str, "query": str, "mode": str}, "query")},
		{"name": "git_status", "description": "Status git proyek yang diizinkan.", "inputSchema": obj(map[string]any{"projectPath": str})},
		{"name": "search_memories", "description": "Cari memory tersimpan proyek.", "inputSchema": obj(map[string]any{"query": str}, "query")},
		{"name": "write_file", "description": "Tulis file (developer mode + persetujuan pengguna).", "inputSchema": obj(map[string]any{"projectPath": str, "path": str, "content": str}, "path", "content")},
		{"name": "edit_file", "description": "Ganti teks persis sekali di file (developer mode + persetujuan).", "inputSchema": obj(map[string]any{"projectPath": str, "path": str, "oldText": str, "newText": str}, "path", "oldText", "newText")},
		{"name": "delete_file", "description": "Hapus file/folder (developer mode + persetujuan).", "inputSchema": obj(map[string]any{"projectPath": str, "path": str}, "path")},
		{"name": "run_command", "description": "Jalankan perintah shell di proyek (developer mode + persetujuan).", "inputSchema": obj(map[string]any{"projectPath": str, "command": str}, "command")},
		{"name": "save_memory", "description": "Simpan memory proyek (developer mode + persetujuan).", "inputSchema": obj(map[string]any{"projectId": str, "projectPath": str, "content": str, "kind": str}, "content")},
	}
}

var writeTools = map[string]bool{
	"write_file": true, "edit_file": true, "delete_file": true,
	"run_command": true, "save_memory": true,
}

func argStr(args map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := args[k].(string); ok {
			return v
		}
	}
	return ""
}

func jsonText(v any) string {
	data, err := json.Marshal(v)
	if err != nil {
		return fmt.Sprintf("%v", v)
	}
	return string(data)
}

// stateView adalah potongan state frontend yang dibutuhkan tools.
type stateView struct {
	Projects []struct {
		ID   string `json:"id"`
		Name string `json:"name"`
		Path string `json:"path"`
	} `json:"projects"`
	PerProject map[string]struct {
		Tasks    []json.RawMessage `json:"tasks"`
		Memories []struct {
			ID       string `json:"id"`
			Kind     string `json:"kind"`
			Content  string `json:"content"`
			Pinned   bool   `json:"pinned"`
			Disabled bool   `json:"disabled"`
		} `json:"memories"`
	} `json:"perProject"`
}

// loadStateView membaca state untuk tools. Error baca state diteruskan
// (tidak ditelan jadi view kosong) agar tool melaporkan kegagalan dengan
// jujur; state yang memang belum ada menghasilkan view kosong tanpa error.
func (s *Server) loadStateView() (*stateView, string, error) {
	if s.LoadState == nil {
		return &stateView{}, "", nil
	}
	raw, err := s.LoadState()
	if err != nil {
		return nil, "", fmt.Errorf("membaca state tersimpan: %w", err)
	}
	if raw == "" {
		return &stateView{}, "", nil
	}
	var view stateView
	if err := json.Unmarshal([]byte(raw), &view); err != nil {
		return nil, "", fmt.Errorf("state tersimpan tidak valid: %w", err)
	}
	return &view, raw, nil
}

// samePath membandingkan dua path proyek secara kanonis: symlink dan
// nama pendek 8.3 Windows (RUNNER~1) terevaluasi, huruf besar/kecil
// diabaikan di Windows. Path mentah dari state tidak boleh dibandingkan
// langsung dengan path kanonis hasil resolveProject.
func samePath(a, b string) bool {
	ca, cb := canonicalPath(a), canonicalPath(b)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(ca, cb)
	}
	return ca == cb
}

func (s *Server) isAllowed(projectPath string) bool {
	s.mu.Lock()
	allowed := append([]string{}, s.cfg.AllowedProjects...)
	s.mu.Unlock()
	for _, a := range allowed {
		if samePath(projectPath, a) {
			return true
		}
	}
	return false
}

// resolveProject menentukan proyek tujuan dari argumen dan memastikan izin.
func (s *Server) resolveProject(args map[string]any) (string, error) {
	path := argStr(args, "projectPath")
	id := argStr(args, "projectId")
	if path == "" && id != "" {
		view, _, err := s.loadStateView()
		if err != nil {
			return "", err
		}
		for _, p := range view.Projects {
			if p.ID == id {
				path = p.Path
				break
			}
		}
		if path == "" {
			return "", fmt.Errorf("proyek %q tidak ditemukan", id)
		}
	}
	if path == "" {
		s.mu.Lock()
		allowed := s.cfg.AllowedProjects
		s.mu.Unlock()
		if len(allowed) == 1 {
			return allowed[0], nil
		}
		return "", errors.New("projectPath wajib diisi (lebih dari satu proyek diizinkan)")
	}
	if !s.isAllowed(path) {
		return "", fmt.Errorf("proyek tidak diizinkan untuk MCP: %s", path)
	}
	return canonicalPath(path), nil
}

// blockedPath melaporkan alasan blocklist untuk path proyek relatif,
// atau "" bila aman. Penilaian memakai daftar sensitif yang SAMA dengan
// Agent (projectctx.IsSensitive) ditambah blocklist pengguna.
func (s *Server) blockedPath(rel string) string {
	if rel == "" || rel == "." {
		return ""
	}
	if projectctx.IsSensitive(rel) {
		return "sensitif:" + rel
	}
	return s.blocked(rel)
}

// blockedTarget seperti blockedPath tetapi menilai TARGET sebenarnya
// setelah symlink dievaluasi, dan memblokir hardlink alias: link.txt
// -> .env dan hardlink biasa.txt == .env sama-sama ditolak walau
// namanya polos.
func (s *Server) blockedTarget(project, rel string) string {
	if hit := s.blockedPath(rel); hit != "" {
		return hit
	}
	if rel == "" || rel == "." {
		return ""
	}
	resolved, exists, err := files.ResolvedRel(project, rel)
	if err != nil || resolved == ".." || strings.HasPrefix(resolved, "../") {
		return "path-tidak-valid:" + rel
	}
	if projectctx.IsSensitive(resolved) {
		return "sensitif:" + resolved
	}
	if hit := s.blocked(resolved); hit != "" {
		return hit
	}
	if exists {
		if target, gerr := files.Guard(project, rel); gerr == nil &&
			projectctx.IsHardlinkedPath(target) {
			return "hardlink:" + rel
		}
	}
	return ""
}

// sensitiveCommandNeedles adalah penyebutan file sensitif yang dilarang
// di run_command, selaras daftar sensitif Agent.
var sensitiveCommandNeedles = []string{
	".env", ".envrc", ".npmrc", ".netrc", ".pypirc", ".pem", ".key",
	".p12", ".pfx", ".keystore", ".jks", ".tfvars", ".tfstate",
	"id_rsa", "id_ed25519", "id_ecdsa", "id_dsa", "credential",
	"secret", "password", "passwd", ".aws", ".ssh", ".gnupg", ".kube",
	"kubeconfig", ".htpasswd", ".pgpass", ".git-credentials",
	"api_key", "apikey", "access_token", "service-account",
}

// blockedCommand memeriksa perintah shell terhadap blocklist: substring
// pengguna, plus penyebutan file sensitif agar `cat .env` tidak
// melewati blocklist path.
func (s *Server) blockedCommand(command string) string {
	if hit := s.blocked(command); hit != "" {
		return hit
	}
	lower := strings.ToLower(command)
	for _, needle := range sensitiveCommandNeedles {
		if strings.Contains(lower, needle) {
			return needle
		}
	}
	return ""
}

// blocked memeriksa substring blocklist pengguna pada text.
func (s *Server) blocked(text string) string {
	s.mu.Lock()
	blocklist := s.cfg.Blocklist
	s.mu.Unlock()
	lower := strings.ToLower(text)
	for _, b := range blocklist {
		b = strings.TrimSpace(strings.ToLower(b))
		if b != "" && strings.Contains(lower, b) {
			return b
		}
	}
	return ""
}

// requestApproval membuat pending approval, memancarkan event ke frontend,
// dan menunggu keputusan maks approvalTimeout.
func (s *Server) requestApproval(tool, detail, digest string) error {
	id, err := randomHex(8)
	if err != nil {
		return err
	}
	ch := make(chan bool, 1)
	s.mu.Lock()
	s.pending[id] = ch
	s.mu.Unlock()
	if s.OnApproval != nil {
		payload, _ := json.Marshal(map[string]any{
			"id": id, "tool": tool, "detail": detail, "digest": digest,
			"detailBytes": len(detail), "previewTruncated": false,
		})
		s.OnApproval(string(payload))
	}
	timeout := s.approvalTimeout
	if timeout <= 0 {
		timeout = approvalWait
	}
	select {
	case approved := <-ch:
		if !approved {
			return errors.New("ditolak oleh pengguna di aplikasi")
		}
		return nil
	case <-time.After(timeout):
		s.mu.Lock()
		delete(s.pending, id)
		s.mu.Unlock()
		return fmt.Errorf("menunggu persetujuan di aplikasi kedaluwarsa (%s)", timeout)
	}
}

// callTool menjalankan satu tool dan mencatat audit. Mengembalikan teks hasil
// dan penanda error (format MCP isError). Detail audit sengaja pendek dan
// tanpa isi file; pratinjau isi hanya ada di payload approval.
func (s *Server) callTool(name string, args map[string]any) (string, bool) {
	detail := toolDetail(name, args)
	text, err := s.execute(name, args)
	s.addAudit(name, detail, err == nil)
	if err != nil {
		return err.Error(), true
	}
	return text, false
}

// approvalPlan adalah snapshot keadaan + pratinjau UTUH untuk satu
// write tool. digest mengikat persetujuan ke isi persis saat diminta;
// verify() menghitung ulang snapshot sesudah persetujuan dan membatalkan
// eksekusi bila keadaan berubah (anti-TOCTOU).
type approvalPlan struct {
	name    string
	args    map[string]any
	project string
	rel     string
	detail  string
	digest  string
	// editNewContent adalah hasil edit dari snapshot yang disetujui.
	editNewContent string
	snapshot       func() (detail, digest string, err error)
}

func (plan *approvalPlan) verify() error {
	_, digest, err := plan.snapshot()
	if err != nil {
		return fmt.Errorf("keadaan berubah sejak persetujuan diminta (%v); eksekusi dibatalkan, minta persetujuan ulang", err)
	}
	if digest != plan.digest {
		return errors.New("isi/keadaan berubah sejak persetujuan diminta; eksekusi dibatalkan, minta persetujuan ulang")
	}
	return nil
}

func digestOf(parts ...string) string {
	h := sha256.New()
	for _, part := range parts {
		fmt.Fprintf(h, "%d:", len(part))
		h.Write([]byte(part))
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))
}

func hashBytes(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func readCappedFile(path string, max int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, max+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > max {
		return nil, fmt.Errorf("file terlalu besar: lebih dari %d byte", max)
	}
	return data, nil
}

func isTextBytes(data []byte) bool {
	for _, b := range data {
		if b == 0 {
			return false
		}
	}
	return true
}

// prepareApproval memvalidasi write tool, memeriksa blocklist target,
// dan menyusun snapshot+pratinjau utuh+digest sebelum persetujuan.
func (s *Server) prepareApproval(name string, args map[string]any) (*approvalPlan, error) {
	plan := &approvalPlan{name: name, args: args, rel: argStr(args, "path", "rel")}
	switch name {
	case "write_file", "edit_file", "delete_file":
		project, err := s.resolveProject(args)
		if err != nil {
			return nil, err
		}
		plan.project = project
		if plan.rel == "" {
			return nil, errors.New("path wajib diisi")
		}
		if hit := s.blockedTarget(project, plan.rel); hit != "" {
			return nil, fmt.Errorf("ditolak blocklist MCP: %q", hit)
		}
	case "run_command":
		if hit := s.blockedCommand(argStr(args, "command")); hit != "" {
			return nil, fmt.Errorf("ditolak blocklist MCP: %q", hit)
		}
		project, err := s.resolveProject(args)
		if err != nil {
			return nil, err
		}
		plan.project = project
	case "save_memory":
		project, err := s.resolveProject(args)
		if err != nil {
			return nil, err
		}
		plan.project = project
	}
	switch name {
	case "write_file":
		plan.snapshot = func() (string, string, error) { return s.snapshotWrite(plan) }
	case "edit_file":
		plan.snapshot = func() (string, string, error) { return s.snapshotEdit(plan) }
	case "delete_file":
		plan.snapshot = func() (string, string, error) {
			target, err := files.Guard(plan.project, plan.rel)
			if err != nil {
				return "", "", err
			}
			return s.snapshotDelete(plan.project, plan.rel, target)
		}
	case "run_command":
		plan.snapshot = func() (string, string, error) {
			command := argStr(args, "command")
			if strings.TrimSpace(command) == "" {
				return "", "", errors.New("command kosong")
			}
			detail := fmt.Sprintf("run_command di %s:\n%s", plan.project, command)
			return detail, digestOf(name, plan.project, command), nil
		}
	case "save_memory":
		plan.snapshot = func() (string, string, error) {
			content := argStr(args, "content")
			if strings.TrimSpace(content) == "" {
				return "", "", errors.New("content memory kosong")
			}
			detail := fmt.Sprintf("save_memory ke %s:\n%s", plan.project, content)
			return detail, digestOf(name, plan.project, argStr(args, "kind"), content), nil
		}
	default:
		return nil, fmt.Errorf("tool MCP tidak dikenal: %q", name)
	}
	detail, digest, err := plan.snapshot()
	if err != nil {
		return nil, err
	}
	plan.detail = detail + "\n--- SHA-256 persetujuan: " + digest + " ---"
	plan.digest = digest
	return plan, nil
}

func (s *Server) snapshotWrite(plan *approvalPlan) (string, string, error) {
	content := argStr(plan.args, "content")
	target, err := files.Guard(plan.project, plan.rel)
	if err != nil {
		return "", "", err
	}
	currentDesc := "(file belum ada; akan dibuat baru)"
	currentHash := "absent"
	if info, err := os.Lstat(target); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return "", "", fmt.Errorf("path adalah symlink dan tidak boleh ditulis menembusnya: %s", plan.rel)
		}
		if info.IsDir() {
			return "", "", errors.New("path adalah folder, bukan file")
		}
		data, err := readCappedFile(target, files.MaxWriteBytes)
		if err != nil {
			return "", "", err
		}
		currentHash = hashBytes(data)
		if isTextBytes(data) {
			currentDesc = fmt.Sprintf("--- isi saat ini (%d byte, sha256 %s) ---\n%s", len(data), currentHash, data)
		} else {
			currentDesc = fmt.Sprintf("(isi saat ini biner, %d byte, sha256 %s)", len(data), currentHash)
		}
	} else if !os.IsNotExist(err) {
		return "", "", err
	}
	detail := fmt.Sprintf("write_file %s (%d byte baru)\n%s\n--- isi baru utuh ---\n%s",
		plan.rel, len(content), currentDesc, content)
	return detail, digestOf(plan.name, plan.project, plan.rel, currentHash, hashBytes([]byte(content))), nil
}

func (s *Server) snapshotEdit(plan *approvalPlan) (string, string, error) {
	oldText, newText := argStr(plan.args, "oldText"), argStr(plan.args, "newText")
	if oldText == "" {
		return "", "", errors.New("oldText kosong")
	}
	target, err := files.Guard(plan.project, plan.rel)
	if err != nil {
		return "", "", err
	}
	if info, err := os.Lstat(target); err == nil && info.Mode()&os.ModeSymlink != 0 {
		return "", "", fmt.Errorf("path adalah symlink dan tidak boleh ditulis menembusnya: %s", plan.rel)
	}
	data, err := readCappedFile(target, files.MaxWriteBytes)
	if err != nil {
		return "", "", err
	}
	current := string(data)
	if n := strings.Count(current, oldText); n != 1 {
		return "", "", fmt.Errorf("oldText ditemukan %d kali (wajib tepat 1)", n)
	}
	plan.editNewContent = strings.Replace(current, oldText, newText, 1)
	detail := fmt.Sprintf("edit_file %s (isi saat ini %d byte, sha256 %s)\n--- teks lama utuh ---\n%s\n--- teks baru utuh ---\n%s",
		plan.rel, len(data), hashBytes(data), oldText, newText)
	return detail, digestOf(plan.name, plan.project, plan.rel, hashBytes(data),
		hashBytes([]byte(oldText)), hashBytes([]byte(newText))), nil
}

// snapshotDelete menyusun manifest utuh target delete (daftar entri,
// ukuran, hash isi tiap file) dan menolak target yang memuat file
// sensitif/hardlink/symlink keluar, atau terlalu besar untuk
// dipratinjau+dihash utuh.
func (s *Server) snapshotDelete(project, rel, target string) (string, string, error) {
	info, err := os.Lstat(target)
	if err != nil {
		return "", "", fmt.Errorf("target delete tidak ditemukan: %s", rel)
	}
	var lines []string
	var total int64
	count := 0
	addFile := func(entryRel, path string, size int64) error {
		count++
		total += size
		if count > maxDeleteFiles || total > maxDeleteTotalBytes {
			return fmt.Errorf("target delete terlalu besar untuk persetujuan utuh (maks %d file / %d byte); hapus manual di aplikasi", maxDeleteFiles, maxDeleteTotalBytes)
		}
		data, err := readCappedFile(path, maxDeleteTotalBytes)
		if err != nil {
			return err
		}
		lines = append(lines, fmt.Sprintf("%s (%d byte, sha256 %s)", entryRel, len(data), hashBytes(data)))
		return nil
	}
	if !info.IsDir() {
		if info.Mode()&os.ModeSymlink != 0 {
			link, err := os.Readlink(target)
			if err != nil {
				return "", "", err
			}
			detail := fmt.Sprintf("delete_file %s (symlink -> %s)", rel, link)
			return detail, digestOf("delete_file", project, rel, "symlink", link), nil
		}
		data, err := readCappedFile(target, maxDeleteTotalBytes)
		if err != nil {
			return "", "", err
		}
		detail := fmt.Sprintf("delete_file %s (%d byte, sha256 %s)", rel, len(data), hashBytes(data))
		if isTextBytes(data) {
			detail += "\n--- isi saat ini utuh ---\n" + string(data)
		} else {
			detail += "\n(isi biner; persetujuan terikat hash di atas)"
		}
		return detail, digestOf("delete_file", project, rel, hashBytes(data)), nil
	}
	err = filepath.WalkDir(target, func(path string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		entryRel, err := filepath.Rel(target, path)
		if err != nil {
			return err
		}
		entryRel = filepath.ToSlash(entryRel)
		if entryRel == "." {
			return nil
		}
		projectRel := rel + "/" + entryRel
		if hit := s.blockedTarget(project, projectRel); hit != "" {
			return fmt.Errorf("ditolak blocklist MCP: %q di dalam folder yang akan dihapus", hit)
		}
		if d.IsDir() {
			lines = append(lines, entryRel+"/ (folder)")
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			link, err := os.Readlink(path)
			if err != nil {
				return err
			}
			count++
			lines = append(lines, fmt.Sprintf("%s (symlink -> %s)", entryRel, link))
			return nil
		}
		fi, err := d.Info()
		if err != nil {
			return err
		}
		return addFile(entryRel, path, fi.Size())
	})
	if err != nil {
		return "", "", err
	}
	sort.Strings(lines)
	detail := fmt.Sprintf("delete_file %s (folder berisi %d file, total %d byte; seluruh folder akan dihapus)\n--- manifest utuh ---\n%s",
		rel, count, total, strings.Join(lines, "\n"))
	return detail, digestOf("delete_file", project, rel, strings.Join(lines, "\n")), nil
}

// deleteVerified menghapus target sesudah persetujuan dengan cara
// rename atomik ke nama sementara, verifikasi manifest di lokasi baru,
// baru hapus; bila berubah, target dikembalikan ke nama asal.
func (s *Server) deleteVerified(plan *approvalPlan) error {
	target, err := files.Guard(plan.project, plan.rel)
	if err != nil {
		return err
	}
	suffix, err := randomHex(6)
	if err != nil {
		return err
	}
	tmp := filepath.Join(filepath.Dir(target), ".lexosflow-delete-"+suffix)
	if err := os.Rename(target, tmp); err != nil {
		return err
	}
	_, digest, err := s.snapshotDelete(plan.project, plan.rel, tmp)
	if err != nil || digest != plan.digest {
		_ = os.Rename(tmp, target) // kembalikan; jangan hapus yang berubah
		if err != nil {
			return fmt.Errorf("keadaan berubah sejak persetujuan (%v); delete dibatalkan", err)
		}
		return errors.New("isi berubah sejak persetujuan; delete dibatalkan, minta persetujuan ulang")
	}
	return os.RemoveAll(tmp)
}

func toolDetail(name string, args map[string]any) string {
	switch name {
	case "write_file":
		return fmt.Sprintf("write_file %s (%d byte)", argStr(args, "path"), len(argStr(args, "content")))
	case "run_command":
		return "run_command: " + argStr(args, "command")
	case "save_memory":
		c := argStr(args, "content")
		if len(c) > 120 {
			c = c[:120]
		}
		return "save_memory: " + c
	default:
		parts := []string{name}
		for _, k := range []string{"projectPath", "path", "query"} {
			if v := argStr(args, k); v != "" {
				parts = append(parts, v)
			}
		}
		return strings.Join(parts, " ")
	}
}

func (s *Server) execute(name string, args map[string]any) (string, error) {
	var plan *approvalPlan
	if writeTools[name] {
		s.mu.Lock()
		dev := s.cfg.DeveloperMode
		s.mu.Unlock()
		if !dev {
			return "", errors.New("write tool MCP nonaktif: aktifkan developer mode di Settings → MCP Server")
		}
		// Snapshot + pratinjau utuh + digest sebelum persetujuan;
		// blocklist target (symlink/hardlink/sensitif) di dalam prepare.
		// Isi file yang menyebut ".env" tidak ikut terblokir.
		var err error
		plan, err = s.prepareApproval(name, args)
		if err != nil {
			return "", err
		}
		if err := s.requestApproval(name, plan.detail, plan.digest); err != nil {
			return "", err
		}
		// Anti-TOCTOU: keadaan harus persis seperti yang disetujui.
		if err := plan.verify(); err != nil {
			return "", err
		}
	} else if name != "search_memories" && name != "list_projects" && name != "list_tasks" && name != "git_status" {
		if hit := s.blockedPath(argStr(args, "path", "rel")); hit != "" {
			return "", fmt.Errorf("ditolak blocklist MCP: %q", hit)
		}
	}

	switch name {
	case "list_projects":
		view, _, err := s.loadStateView()
		if err != nil {
			return "", err
		}
		out := []map[string]any{}
		seen := map[string]bool{}
		for _, p := range view.Projects {
			if s.isAllowed(p.Path) {
				out = append(out, map[string]any{"id": p.ID, "name": p.Name, "path": p.Path})
				seen[canonicalPath(p.Path)] = true
			}
		}
		s.mu.Lock()
		allowed := append([]string{}, s.cfg.AllowedProjects...)
		s.mu.Unlock()
		for _, path := range allowed {
			if !seen[path] {
				out = append(out, map[string]any{"id": "", "name": filepath.Base(path), "path": path})
			}
		}
		return jsonText(out), nil

	case "list_tasks":
		view, _, err := s.loadStateView()
		if err != nil {
			return "", err
		}
		id := argStr(args, "projectId")
		if id == "" {
			path, err := s.resolveProject(args)
			if err != nil {
				// Tanpa proyek spesifik: semua proyek yang diizinkan.
				out := []json.RawMessage{}
				for _, p := range view.Projects {
					if s.isAllowed(p.Path) {
						out = append(out, view.PerProject[p.ID].Tasks...)
					}
				}
				return jsonText(out), nil
			}
			for _, p := range view.Projects {
				if samePath(p.Path, path) {
					id = p.ID
					break
				}
			}
		} else {
			// Pastikan proyek id memang diizinkan.
			found := false
			for _, p := range view.Projects {
				if p.ID == id && s.isAllowed(p.Path) {
					found = true
				}
			}
			if !found {
				return "", fmt.Errorf("proyek %q tidak diizinkan untuk MCP", id)
			}
		}
		tasks := view.PerProject[id].Tasks
		if tasks == nil {
			tasks = []json.RawMessage{}
		}
		return jsonText(tasks), nil

	case "read_file":
		project, err := s.resolveProject(args)
		if err != nil {
			return "", err
		}
		if hit := s.blockedTarget(project, argStr(args, "path", "rel")); hit != "" {
			return "", fmt.Errorf("ditolak blocklist MCP: %q", hit)
		}
		content, err := files.ReadFile(project, argStr(args, "path", "rel"))
		if err != nil {
			return "", err
		}
		return content.Content, nil

	case "list_files":
		project, err := s.resolveProject(args)
		if err != nil {
			return "", err
		}
		if hit := s.blockedTarget(project, argStr(args, "path", "rel")); hit != "" {
			return "", fmt.Errorf("ditolak blocklist MCP: %q", hit)
		}
		entries, err := files.ListDir(project, argStr(args, "path", "rel"))
		if err != nil {
			return "", err
		}
		// Sembunyikan file sensitif/aliasnya dari daftar MCP.
		visible := entries[:0]
		for _, e := range entries {
			if s.blockedTarget(project, e.Rel) == "" {
				visible = append(visible, e)
			}
		}
		return jsonText(visible), nil

	case "search_code":
		project, err := s.resolveProject(args)
		if err != nil {
			return "", err
		}
		mode := argStr(args, "mode")
		if mode == "" {
			mode = "content"
		}
		hits, err := files.SearchFiles(project, argStr(args, "query"), mode)
		if err != nil {
			return "", err
		}
		// Isi file sensitif/aliasnya tidak boleh bocor lewat pencarian.
		visible := hits[:0]
		for _, h := range hits {
			if s.blockedTarget(project, h.Rel) == "" {
				visible = append(visible, h)
			}
		}
		return jsonText(visible), nil

	case "git_status":
		project, err := s.resolveProject(args)
		if err != nil {
			return "", err
		}
		res, err := gitx.Run(project, []string{"status", "--short", "--branch"}, false)
		if err != nil {
			return "", err
		}
		out := res.Stdout
		if res.Stderr != "" {
			out += res.Stderr
		}
		return out, nil

	case "search_memories":
		query := strings.ToLower(argStr(args, "query"))
		view, _, err := s.loadStateView()
		if err != nil {
			return "", err
		}
		out := []map[string]any{}
		for _, p := range view.Projects {
			if !s.isAllowed(p.Path) {
				continue
			}
			for _, m := range view.PerProject[p.ID].Memories {
				if m.Disabled {
					continue
				}
				if query == "" || strings.Contains(strings.ToLower(m.Content), query) {
					out = append(out, map[string]any{
						"projectId": p.ID, "id": m.ID, "kind": m.Kind,
						"content": m.Content, "pinned": m.Pinned,
					})
				}
			}
		}
		return jsonText(out), nil

	case "write_file":
		if err := files.WriteFileAtomic(plan.project, plan.rel, argStr(args, "content")); err != nil {
			return "", err
		}
		return "OK: " + plan.rel, nil

	case "edit_file":
		// Isi hasil edit berasal dari snapshot yang disetujui dan
		// sudah diverifikasi hash-nya; tulis atomik anti-symlink.
		if err := files.WriteFileAtomic(plan.project, plan.rel, plan.editNewContent); err != nil {
			return "", err
		}
		return "OK: " + plan.rel, nil

	case "delete_file":
		if err := s.deleteVerified(plan); err != nil {
			return "", err
		}
		return "OK: dihapus " + plan.rel, nil

	case "run_command":
		return s.runShellCommand(plan.project, argStr(args, "command"))

	case "save_memory":
		return s.saveMemory(args)

	default:
		return "", fmt.Errorf("tool MCP tidak dikenal: %q", name)
	}
}

func (s *Server) runShellCommand(cwd, command string) (string, error) {
	if strings.TrimSpace(command) == "" {
		return "", errors.New("command kosong")
	}
	timeout := s.commandTimeout
	if timeout <= 0 {
		timeout = defaultCommandTimeout
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	var cmd *exec.Cmd
	if runtime.GOOS == "windows" {
		cmd = exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-Command", command)
	} else {
		shell := "sh"
		if _, err := exec.LookPath("bash"); err == nil {
			shell = "bash"
		}
		cmd = exec.CommandContext(ctx, shell, "-lc", command)
	}
	cmd.Dir = cwd
	cmd.Env = os.Environ()
	setProcGroup(cmd)
	// Timeout membunuh seluruh pohon proses, bukan hanya shell induk.
	cmd.Cancel = func() error { return killTree(cmd) }
	cmd.WaitDelay = 5 * time.Second
	var buf bytes.Buffer
	cmd.Stdout = &limitedWriter{w: &buf, max: maxCommandOutput}
	cmd.Stderr = cmd.Stdout
	err := cmd.Run()
	out := buf.String()
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return out, fmt.Errorf("command timeout setelah %s; pohon proses dihentikan", timeout)
	}
	if err != nil {
		return out + "\n[exit: " + err.Error() + "]", nil
	}
	return out, nil
}

// limitedWriter meneruskan maks max byte ke w dan membuang sisanya.
// Kontrak io.Writer dipatuhi: byte yang dibuang dihitung tertulis
// (mengembalikan len(p) asli), dan n < len(p) hanya bila writer tujuan
// benar-benar gagal, selalu disertai error non-nil.
type limitedWriter struct {
	mu  sync.Mutex
	w   io.Writer
	max int
	n   int
}

func (l *limitedWriter) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	origLen := len(p)
	room := l.max - l.n
	if room <= 0 {
		return origLen, nil // dibuang, tetapi dianggap tertulis
	}
	chunk := p
	if len(chunk) > room {
		chunk = chunk[:room]
	}
	n, err := l.w.Write(chunk)
	l.n += n
	if err != nil {
		return n, err
	}
	if n < len(chunk) {
		return n, io.ErrShortWrite
	}
	return origLen, nil
}

// saveMemory menambahkan memory ke state tersimpan proyek tujuan.
// Penulisan memakai UpdateState (load-modify-save di bawah lock store)
// bila terpasang, agar tidak menimpa perubahan frontend yang bersamaan;
// jalur LoadState+SaveState hanya cadangan untuk pemakaian/test lama.
func (s *Server) saveMemory(args map[string]any) (string, error) {
	content := strings.TrimSpace(argStr(args, "content"))
	if content == "" {
		return "", errors.New("content memory kosong")
	}
	if s.UpdateState == nil && (s.LoadState == nil || s.SaveState == nil) {
		return "", errors.New("penyimpanan state tidak tersedia")
	}
	project, err := s.resolveProject(args)
	if err != nil {
		return "", err
	}
	id, err := randomHex(8)
	if err != nil {
		return "", err
	}
	kind := argStr(args, "kind")
	if kind == "" {
		kind = "note"
	}
	mutate := func(raw string) (string, error) {
		if raw == "" {
			return "", errors.New("state belum ada; buka aplikasi dan buat proyek dulu")
		}
		var state map[string]any
		if err := json.Unmarshal([]byte(raw), &state); err != nil {
			return "", fmt.Errorf("state tidak valid: %w", err)
		}
		// Cari id proyek dari path (atau argumen projectId).
		projectID := argStr(args, "projectId")
		if projects, ok := state["projects"].([]any); ok {
			for _, item := range projects {
				p, _ := item.(map[string]any)
				if p == nil {
					continue
				}
				if path, _ := p["path"].(string); samePath(path, project) {
					projectID, _ = p["id"].(string)
				}
			}
		}
		if projectID == "" {
			return "", errors.New("proyek tidak ditemukan di state")
		}
		perProject, _ := state["perProject"].(map[string]any)
		if perProject == nil {
			perProject = map[string]any{}
			state["perProject"] = perProject
		}
		pp, _ := perProject[projectID].(map[string]any)
		if pp == nil {
			pp = map[string]any{}
			perProject[projectID] = pp
		}
		memories, _ := pp["memories"].([]any)
		memories = append(memories, map[string]any{
			"id": id, "kind": kind, "content": content,
			"pinned": false, "disabled": false, "promoted": false,
			"source": "mcp", "createdAt": time.Now().UnixMilli(),
			"lastUsedAt": 0, "uses": 0,
		})
		pp["memories"] = memories
		updated, err := json.Marshal(state)
		if err != nil {
			return "", err
		}
		return string(updated), nil
	}
	if s.UpdateState != nil {
		if err := s.UpdateState(mutate); err != nil {
			return "", err
		}
	} else {
		raw, err := s.LoadState()
		if err != nil {
			return "", err
		}
		updated, err := mutate(raw)
		if err != nil {
			return "", err
		}
		if err := s.SaveState(updated); err != nil {
			return "", err
		}
	}
	return "OK: memory tersimpan (" + id + ")", nil
}
