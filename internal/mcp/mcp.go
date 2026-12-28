// Package mcp adalah server MCP (Model Context Protocol) tertanam:
// HTTP JSON-RPC 2.0 di 127.0.0.1 saja, auth Bearer token wajib.
// Tools read bebas untuk proyek yang diizinkan; tools write hanya bila
// developerMode aktif DAN disetujui pengguna di aplikasi (event
// "mcp:approval" ke frontend, keputusan lewat MCPDecide, tunggu maks 120 dtk).
// Semua panggilan tool dicatat di audit log (maks 200 entri).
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

const (
	maxAudit         = 200
	approvalWait     = 120 * time.Second
	maxBodyBytes     = 4 << 20
	maxCommandOutput = 64 << 10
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
	// SaveState menyimpan state JSON (untuk save_memory).
	SaveState func(string) error

	approvalTimeout time.Duration // dapat diperkecil di test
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
		s.addAudit("auth", "token MCP salah/kosong dari "+r.RemoteAddr, false)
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
			"serverInfo":      map[string]any{"name": "lexosflow", "version": "2.0.3"},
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

func (s *Server) loadStateView() (*stateView, string) {
	if s.LoadState == nil {
		return &stateView{}, ""
	}
	raw, err := s.LoadState()
	if err != nil || raw == "" {
		return &stateView{}, raw
	}
	var view stateView
	_ = json.Unmarshal([]byte(raw), &view)
	return &view, raw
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
		view, _ := s.loadStateView()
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
// dan penanda error (format MCP isError).
func (s *Server) callTool(name string, args map[string]any) (string, bool) {
	detail := toolDetail(name, args)
	text, err := s.execute(name, args, detail)
	s.addAudit(name, detail, err == nil)
	if err != nil {
		return err.Error(), true
	}
	return text, false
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

func (s *Server) execute(name string, args map[string]any, detail string) (string, error) {
	if writeTools[name] {
		s.mu.Lock()
		dev := s.cfg.DeveloperMode
		s.mu.Unlock()
		if !dev {
			return "", errors.New("write tool MCP nonaktif: aktifkan developer mode di Settings → MCP Server")
		}
		if hit := s.blocked(detail + " " + argStr(args, "command") + " " + argStr(args, "path")); hit != "" {
			return "", fmt.Errorf("ditolak blocklist MCP: %q", hit)
		}
		if err := s.requestApproval(name, detail); err != nil {
			return "", err
		}
	} else if hit := s.blocked(argStr(args, "path")); hit != "" && name != "search_memories" && name != "list_projects" && name != "list_tasks" {
		return "", fmt.Errorf("ditolak blocklist MCP: %q", hit)
	}

	switch name {
	case "list_projects":
		view, _ := s.loadStateView()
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
		view, _ := s.loadStateView()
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
		return jsonText(entries), nil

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
		return jsonText(hits), nil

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
		view, _ := s.loadStateView()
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

type limitedWriter struct {
	w   io.Writer
	max int
	n   int
}

func (l *limitedWriter) Write(p []byte) (int, error) {
	if l.n >= l.max {
		return len(p), nil
	}
	if l.n+len(p) > l.max {
		p = p[:l.max-l.n]
	}
	n, err := l.w.Write(p)
	l.n += n
	return len(p), err
}

// saveMemory menambahkan memory ke state tersimpan proyek tujuan.
func (s *Server) saveMemory(args map[string]any) (string, error) {
	content := strings.TrimSpace(argStr(args, "content"))
	if content == "" {
		return "", errors.New("content memory kosong")
	}
	if s.LoadState == nil || s.SaveState == nil {
		return "", errors.New("penyimpanan state tidak tersedia")
	}
	project, err := s.resolveProject(args)
	if err != nil {
		return "", err
	}
	raw, err := s.LoadState()
	if err != nil {
		return "", err
	}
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
	id, _ := randomHex(8)
	kind := argStr(args, "kind")
	if kind == "" {
		kind = "note"
	}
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
	if err := s.SaveState(string(updated)); err != nil {
		return "", err
	}
	return "OK: memory tersimpan (" + id + ")", nil
}
