// Package mcp adalah server MCP (Model Context Protocol) tertanam:
// HTTP JSON-RPC 2.0 di 127.0.0.1 saja, auth Bearer token wajib.
// Tools read bebas untuk proyek yang diizinkan; tools write hanya bila
// developerMode aktif DAN disetujui pengguna di aplikasi (event
// "mcp:approval" ke frontend, keputusan lewat MCPDecide, tunggu maks 120 dtk).
// Semua panggilan tool dicatat di audit log (maks 200 entri).
//
// Keamanan (v2.1.0): blocklist bawaan (.env*, *.pem, *.key, id_rsa*) selalu
// aktif di samping blocklist pengguna, termasuk menyaring hasil
// search_code/list_files; detail approval write/edit/delete menyertakan
// pratinjau isi/diff terbatas ±2.000 karakter agar persetujuan tidak buta;
// percobaan auth gagal tidak membanjiri audit log utama (diringkas maks
// satu entri per menit); save_memory memakai UpdateState (load-modify-save
// di bawah lock store) agar tidak menimpa save frontend.
package mcp

import (
	"bytes"
	"context"
	"crypto/rand"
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
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"lexosflow/internal/files"
	"lexosflow/internal/gitx"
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
const Version = "2.4.0"

const (
	maxAudit         = 200
	approvalWait     = 120 * time.Second
	maxBodyBytes     = 4 << 20
	maxCommandOutput = 64 << 10
	// approvalPreviewChars membatasi pratinjau isi pada detail approval.
	approvalPreviewChars = 2000
	// authAuditInterval membatasi entri audit percobaan auth gagal.
	authAuditInterval = time.Minute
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

	approvalTimeout time.Duration // dapat diperkecil di test

	// Pembatas banjir audit auth gagal (dilindungi mu).
	authFailPending int
	authAuditLast   time.Time
}

// NewServer membuat Server kosong (belum berjalan).
func NewServer() *Server {
	return &Server{pending: map[string]chan bool{}, approvalTimeout: approvalWait}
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
		abs, err := filepath.Abs(p)
		if err != nil {
			return nil, err
		}
		allowed = append(allowed, filepath.Clean(abs))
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
	s.httpSrv = &http.Server{Handler: s, ReadHeaderTimeout: 10 * time.Second}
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
		s.addAuthAudit(r.RemoteAddr)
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

func (s *Server) isAllowed(projectPath string) bool {
	abs, err := filepath.Abs(projectPath)
	if err != nil {
		return false
	}
	abs = filepath.Clean(abs)
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, allowed := range s.cfg.AllowedProjects {
		if abs == allowed {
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
	abs, _ := filepath.Abs(path)
	return filepath.Clean(abs), nil
}

// defaultBlocklist adalah pola file sensitif yang selalu diblokir MCP,
// apa pun blocklist pengguna: file environment dan kunci privat tidak
// boleh dibaca/ditulis/dihapus lewat token MCP.
var defaultBlocklist = []string{".env*", "*.pem", "*.key", "id_rsa*"}

// blockedPath melaporkan pola blocklist yang cocok dengan path proyek
// (relatif), atau "" bila aman. Pola bawaan dicocokkan per komponen path
// (nama file/folder mana pun, case-insensitive); blocklist pengguna
// dicocokkan sebagai substring seperti sebelumnya.
func (s *Server) blockedPath(rel string) string {
	if rel == "" {
		return ""
	}
	slash := strings.ReplaceAll(rel, "\\", "/")
	for _, comp := range strings.Split(slash, "/") {
		lower := strings.ToLower(comp)
		for _, pattern := range defaultBlocklist {
			if ok, _ := path.Match(pattern, lower); ok {
				return pattern
			}
		}
	}
	return s.blocked(rel)
}

// blockedCommand memeriksa perintah shell terhadap blocklist: substring
// pengguna, plus penyebutan file sensitif bawaan (.env, .pem, .key,
// id_rsa) agar `cat .env` tidak melewati blocklist path.
func (s *Server) blockedCommand(command string) string {
	if hit := s.blocked(command); hit != "" {
		return hit
	}
	lower := strings.ToLower(command)
	for _, needle := range []string{".env", ".pem", ".key", "id_rsa"} {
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
func (s *Server) requestApproval(tool, detail string) error {
	id, err := randomHex(8)
	if err != nil {
		return err
	}
	ch := make(chan bool, 1)
	s.mu.Lock()
	s.pending[id] = ch
	s.mu.Unlock()
	if s.OnApproval != nil {
		payload, _ := json.Marshal(map[string]any{"id": id, "tool": tool, "detail": detail})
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

// truncatePreview memotong teks pratinjau approval pada max karakter
// (rune) dan menandai pemotongan beserta total aslinya, agar muatan tidak
// bisa bersembunyi di balik potongan diam-diam.
func truncatePreview(s string, max int) string {
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	return string(runes[:max]) + fmt.Sprintf("\n[... pratinjau terpotong: menampilkan %d dari %d karakter]", max, len(runes))
}

// approvalDetail membangun detail persetujuan yang memperlihatkan isi:
// write_file pratinjau isi baru, edit_file pratinjau teks lama -> baru,
// delete_file isi/ukuran target saat ini, run_command perintah utuh,
// save_memory isi memory. Total pratinjau dibatasi ±approvalPreviewChars.
// File yang kena blocklist tidak pernah dipratinjau isinya.
func (s *Server) approvalDetail(name string, args map[string]any) string {
	rel := argStr(args, "path", "rel")
	switch name {
	case "write_file":
		content := argStr(args, "content")
		return fmt.Sprintf("write_file %s (%d byte)\n--- isi baru ---\n%s",
			rel, len(content), truncatePreview(content, approvalPreviewChars))
	case "edit_file":
		half := approvalPreviewChars / 2
		return fmt.Sprintf("edit_file %s\n--- teks lama ---\n%s\n--- teks baru ---\n%s",
			rel,
			truncatePreview(argStr(args, "oldText"), half),
			truncatePreview(argStr(args, "newText"), half))
	case "delete_file":
		head := "delete_file " + rel
		if s.blockedPath(rel) != "" {
			return head + "\n(target kena blocklist; isi tidak ditampilkan)"
		}
		project, err := s.resolveProject(args)
		if err != nil {
			return head + "\n(proyek tidak teratasi: " + err.Error() + ")"
		}
		target, err := files.Guard(project, rel)
		if err != nil {
			return head + "\n(path tidak valid: " + err.Error() + ")"
		}
		info, err := os.Stat(target)
		if err != nil {
			return head + "\n(target tidak ditemukan saat ini)"
		}
		if info.IsDir() {
			count := 0
			var total int64
			_ = filepath.WalkDir(target, func(_ string, d os.DirEntry, err error) error {
				if err == nil && !d.IsDir() {
					count++
					if fi, ferr := d.Info(); ferr == nil {
						total += fi.Size()
					}
				}
				if count > 10000 {
					return errors.New("cukup dihitung")
				}
				return nil
			})
			return fmt.Sprintf("%s\n(folder berisi %d file, total %d byte; seluruh folder akan dihapus)", head, count, total)
		}
		if content, err := files.ReadFile(project, rel); err == nil {
			return fmt.Sprintf("%s (%d byte)\n--- isi saat ini ---\n%s",
				head, info.Size(), truncatePreview(content.Content, approvalPreviewChars))
		}
		return fmt.Sprintf("%s (%d byte; isi biner/terlalu besar untuk dipratinjau)", head, info.Size())
	case "run_command":
		return "run_command: " + truncatePreview(argStr(args, "command"), approvalPreviewChars)
	case "save_memory":
		return "save_memory:\n" + truncatePreview(argStr(args, "content"), approvalPreviewChars)
	default:
		return toolDetail(name, args)
	}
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
	if writeTools[name] {
		s.mu.Lock()
		dev := s.cfg.DeveloperMode
		s.mu.Unlock()
		if !dev {
			return "", errors.New("write tool MCP nonaktif: aktifkan developer mode di Settings → MCP Server")
		}
		// Blocklist diperiksa pada path/perintah saja, bukan isi file:
		// menulis teks yang menyebut ".env" tidak boleh ikut terblokir,
		// tetapi menulis file .env itu sendiri selalu ditolak.
		if hit := s.blockedPath(argStr(args, "path", "rel")); hit != "" {
			return "", fmt.Errorf("ditolak blocklist MCP: %q", hit)
		}
		if hit := s.blockedCommand(argStr(args, "command")); hit != "" {
			return "", fmt.Errorf("ditolak blocklist MCP: %q", hit)
		}
		if err := s.requestApproval(name, s.approvalDetail(name, args)); err != nil {
			return "", err
		}
	} else if name != "search_memories" && name != "list_projects" && name != "list_tasks" {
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
				seen[filepath.Clean(p.Path)] = true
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
				if filepath.Clean(p.Path) == path {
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
		entries, err := files.ListDir(project, argStr(args, "path", "rel"))
		if err != nil {
			return "", err
		}
		// Sembunyikan file sensitif (blocklist) dari daftar MCP.
		visible := entries[:0]
		for _, e := range entries {
			if s.blockedPath(e.Rel) == "" {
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
		// Isi file sensitif (blocklist) tidak boleh bocor lewat pencarian.
		visible := hits[:0]
		for _, h := range hits {
			if s.blockedPath(h.Rel) == "" {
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
		project, err := s.resolveProject(args)
		if err != nil {
			return "", err
		}
		rel := argStr(args, "path", "rel")
		if err := files.WriteFile(project, rel, argStr(args, "content")); err != nil {
			return "", err
		}
		return "OK: " + rel, nil

	case "edit_file":
		project, err := s.resolveProject(args)
		if err != nil {
			return "", err
		}
		rel := argStr(args, "path", "rel")
		oldText, newText := argStr(args, "oldText"), argStr(args, "newText")
		if oldText == "" {
			return "", errors.New("oldText kosong")
		}
		current, err := files.ReadFile(project, rel)
		if err != nil {
			return "", err
		}
		if n := strings.Count(current.Content, oldText); n != 1 {
			return "", fmt.Errorf("oldText ditemukan %d kali (wajib tepat 1)", n)
		}
		if err := files.WriteFile(project, rel, strings.Replace(current.Content, oldText, newText, 1)); err != nil {
			return "", err
		}
		return "OK: " + rel, nil

	case "delete_file":
		project, err := s.resolveProject(args)
		if err != nil {
			return "", err
		}
		rel := argStr(args, "path", "rel")
		if err := files.FileOp("delete", project, rel, ""); err != nil {
			return "", err
		}
		return "OK: dihapus " + rel, nil

	case "run_command":
		project, err := s.resolveProject(args)
		if err != nil {
			return "", err
		}
		return runShellCommand(project, argStr(args, "command"))

	case "save_memory":
		return s.saveMemory(args)

	default:
		return "", fmt.Errorf("tool MCP tidak dikenal: %q", name)
	}
}

func runShellCommand(cwd, command string) (string, error) {
	if strings.TrimSpace(command) == "" {
		return "", errors.New("command kosong")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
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
	var buf bytes.Buffer
	cmd.Stdout = &limitedWriter{w: &buf, max: maxCommandOutput}
	cmd.Stderr = cmd.Stdout
	err := cmd.Run()
	out := buf.String()
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return out, errors.New("command timeout setelah 60 detik")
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
				if path, _ := p["path"].(string); filepath.Clean(path) == project {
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
