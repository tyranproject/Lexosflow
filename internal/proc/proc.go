// Package proc menjalankan proses shell/harness dan mengalirkan outputnya
// per baris lewat callback event (app.go meneruskannya ke Wails EventsEmit).
//
// RunHarness: template perintah CLI, mis. `claude -p {prompt}`.
//   - Tanpa placeholder: prompt dikirim lewat stdin proses — jalur default
//     yang paling aman, tidak ada quoting sama sekali.
//   - {promptFile}: diganti path file sementara (0600) berisi prompt —
//     aman untuk prompt panjang/multibaris, mis. `opencode run --file
//     {promptFile}`. File sementara DIHAPUS setelah proses selesai.
//   - {prompt}: diganti prompt yang di-quote aman untuk shell tujuan:
//     PowerShell memakai single-quote dengan penggandaan ' (di dalam
//     single-quote PowerShell, $(...), backtick, dan " tidak dievaluasi);
//     cmd memakai double-quote dengan % dan " dikeluarkan dari kutip dan
//     di-escape caret (di dalam double-quote cmd, %VAR% tetap mengembang);
//     bash/sh/WSL memakai single-quote POSIX. Prompt sangat panjang bisa
//     kena batas panjang command line OS; utamakan stdin/{promptFile}.
//
// Setiap proses punya timeout ProcessTimeout (30 menit): proses yang
// melewatinya dihentikan pohonnya dan diberi baris penanda di stderr.
// Output baris sangat panjang dialirkan per potongan (maks
// maxEmitChunk byte per event) memakai bufio.Reader, jadi tidak memblokir
// proses anak seperti bufio.Scanner berbatas 1 MB.
package proc

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"time"
)

// ProcessTimeout adalah batas umur satu proses shell/harness. 30 menit
// dipilih: cukup untuk build/test/agent CLI yang lama, tetapi proses yang
// macet permanen tidak hidup selamanya. Pengguna tetap bisa menghentikan
// lebih awal lewat KillProcess.
const ProcessTimeout = 30 * time.Minute

const (
	maxEmitChunk   = 256 << 10 // maks byte per event output
	maxPromptBytes = 2 << 20   // maks prompt harness (2 MB)
	maxCommandLen  = 512 << 10 // maks panjang perintah shell
)

// Event adalah payload JSON yang dikirim ke frontend.
type Event struct {
	Type string `json:"type"` // stdout | stderr | exit
	Data string `json:"data,omitempty"`
	Exit *int   `json:"exit,omitempty"`
}

// EmitFunc menerima nama event Wails dan payload JSON string.
type EmitFunc func(eventName, payloadJSON string)

// procEntry adalah satu proses terdaftar. started/killRequested dilindungi
// Manager.mu untuk menutup race Kill yang datang sebelum cmd.Start selesai.
type procEntry struct {
	cmd           *exec.Cmd
	started       bool
	killRequested bool
}

// Manager adalah registry proses berjalan berdasarkan id dari frontend.
type Manager struct {
	mu      sync.Mutex
	procs   map[string]*procEntry
	emit    EmitFunc
	timeout time.Duration // dapat diperkecil di test
}

// NewManager membuat Manager; emit boleh nil (output dibuang).
func NewManager(emit EmitFunc) *Manager {
	if emit == nil {
		emit = func(string, string) {}
	}
	return &Manager{procs: map[string]*procEntry{}, emit: emit, timeout: ProcessTimeout}
}

// Shell adalah satu pilihan shell untuk UI.
type Shell struct {
	ID        string `json:"id"`
	Label     string `json:"label"`
	Available bool   `json:"available"`
}

// Shells melaporkan shell yang relevan untuk OS ini dan ketersediaannya.
func Shells() []Shell {
	if runtime.GOOS == "windows" {
		return []Shell{
			{ID: "powershell", Label: "PowerShell", Available: lookPathAny("powershell.exe", "pwsh.exe") != ""},
			{ID: "cmd", Label: "Command Prompt", Available: lookPathAny("cmd.exe") != ""},
			{ID: "wsl", Label: "WSL (bash)", Available: lookPathAny("wsl.exe") != ""},
		}
	}
	return []Shell{
		{ID: "bash", Label: "Bash", Available: lookPathAny("bash") != ""},
		{ID: "sh", Label: "sh", Available: lookPathAny("sh") != ""},
	}
}

func lookPathAny(names ...string) string {
	for _, n := range names {
		if p, err := exec.LookPath(n); err == nil {
			return p
		}
	}
	return ""
}

// defaultShell adalah shell yang dipakai bila pemanggil tidak memilih:
// PowerShell di Windows, bash (atau sh) di OS lain.
func defaultShell() string {
	if runtime.GOOS == "windows" {
		return "powershell"
	}
	if lookPathAny("bash") != "" {
		return "bash"
	}
	return "sh"
}

// shellCommand membangun argv untuk menjalankan command di shell terpilih.
// shell kosong = default OS (powershell di Windows, bash/sh di lain).
func shellCommand(shell, command string) (string, []string, error) {
	if strings.TrimSpace(command) == "" {
		return "", nil, errors.New("perintah kosong")
	}
	if len(command) > maxCommandLen {
		return "", nil, fmt.Errorf("perintah terlalu panjang: %d byte (maks %d)", len(command), maxCommandLen)
	}
	if shell == "" {
		shell = defaultShell()
	}
	switch shell {
	case "powershell":
		exe := lookPathAny("powershell.exe", "pwsh.exe", "powershell", "pwsh")
		if exe == "" {
			return "", nil, errors.New("PowerShell tidak ditemukan")
		}
		return exe, []string{"-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", command}, nil
	case "cmd":
		exe := lookPathAny("cmd.exe", "cmd")
		if exe == "" {
			return "", nil, errors.New("cmd tidak ditemukan")
		}
		return exe, []string{"/C", command}, nil
	case "wsl":
		exe := lookPathAny("wsl.exe", "wsl")
		if exe == "" {
			return "", nil, errors.New("WSL tidak ditemukan")
		}
		return exe, []string{"--", "bash", "-lc", command}, nil
	case "bash":
		exe := lookPathAny("bash")
		if exe == "" {
			return "", nil, errors.New("bash tidak ditemukan")
		}
		return exe, []string{"-lc", command}, nil
	case "sh":
		exe := lookPathAny("sh")
		if exe == "" {
			return "", nil, errors.New("sh tidak ditemukan")
		}
		return exe, []string{"-c", command}, nil
	default:
		return "", nil, fmt.Errorf("shell tidak dikenal: %q", shell)
	}
}

// Start menjalankan command di shell; output mengalir ke event
// "<eventPrefix>:<id>" dan diakhiri event exit.
func (m *Manager) Start(id, cwd, shell, command, eventPrefix string) error {
	return m.start(id, cwd, shell, command, eventPrefix, "", nil)
}

// start adalah inti Start/RunHarness; stdinData dikirim ke stdin bila
// non-kosong, cleanup (bila ada) dipanggil setelah proses selesai/gagal
// mulai (mis. menghapus file prompt sementara).
func (m *Manager) start(id, cwd, shell, command, eventPrefix, stdinData string, cleanup func()) error {
	if strings.TrimSpace(id) == "" {
		if cleanup != nil {
			cleanup()
		}
		return errors.New("id proses kosong")
	}
	if eventPrefix == "" {
		eventPrefix = "proc"
	}
	exe, args, err := shellCommand(shell, command)
	if err != nil {
		if cleanup != nil {
			cleanup()
		}
		return err
	}
	if cwd != "" {
		if info, err := os.Stat(cwd); err != nil || !info.IsDir() {
			if cleanup != nil {
				cleanup()
			}
			return fmt.Errorf("folder kerja tidak ditemukan: %s", cwd)
		}
	}
	cmd := exec.Command(exe, args...)
	cmd.Dir = cwd
	cmd.Env = os.Environ()
	setProcGroup(cmd)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		if cleanup != nil {
			cleanup()
		}
		return err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		if cleanup != nil {
			cleanup()
		}
		return err
	}
	var stdin io.WriteCloser
	if stdinData != "" {
		stdin, err = cmd.StdinPipe()
		if err != nil {
			if cleanup != nil {
				cleanup()
			}
			return err
		}
	}
	entry := &procEntry{cmd: cmd}
	m.mu.Lock()
	if _, exists := m.procs[id]; exists {
		m.mu.Unlock()
		if cleanup != nil {
			cleanup()
		}
		return fmt.Errorf("proses %q sudah berjalan", id)
	}
	m.procs[id] = entry
	m.mu.Unlock()

	if err := cmd.Start(); err != nil {
		m.remove(id)
		if cleanup != nil {
			cleanup()
		}
		return fmt.Errorf("menjalankan proses: %w", err)
	}
	// Tutup race Kill vs Start: Kill yang datang sebelum titik ini hanya
	// menandai killRequested (cmd.Process belum ada); sekarang proses
	// benar-benar jalan, jadi permintaan itu dieksekusi di sini.
	m.mu.Lock()
	entry.started = true
	killNow := entry.killRequested
	m.mu.Unlock()
	if killNow {
		_ = killTree(cmd)
	}
	if stdin != nil {
		go func() {
			_, _ = io.WriteString(stdin, stdinData)
			_ = stdin.Close()
		}()
	}
	eventName := eventPrefix + ":" + id
	timeout := m.timeout
	if timeout <= 0 {
		timeout = ProcessTimeout
	}
	timer := time.AfterFunc(timeout, func() {
		m.emitEvent(eventName, Event{Type: "stderr",
			Data: fmt.Sprintf("[Lexosflow] Proses dihentikan karena timeout %s.", timeout)})
		_ = m.Kill(id)
	})
	var wg sync.WaitGroup
	stream := func(r io.Reader, typ string) {
		defer wg.Done()
		streamOutput(r, func(chunk string) {
			m.emitEvent(eventName, Event{Type: typ, Data: chunk})
		})
	}
	wg.Add(2)
	go stream(stdout, "stdout")
	go stream(stderr, "stderr")
	go func() {
		wg.Wait()
		err := cmd.Wait()
		timer.Stop()
		exit := 0
		if err != nil {
			var ee *exec.ExitError
			if errors.As(err, &ee) {
				exit = ee.ExitCode()
			} else {
				exit = -1
			}
		}
		m.remove(id)
		if cleanup != nil {
			cleanup()
		}
		m.emitEvent(eventName, Event{Type: "exit", Exit: &exit})
	}()
	return nil
}

// streamOutput mengalirkan output per baris; baris yang lebih panjang dari
// maxEmitChunk dipecah menjadi beberapa event agar proses anak tidak
// pernah terblokir menunggu pembaca.
func streamOutput(r io.Reader, emit func(string)) {
	br := bufio.NewReaderSize(r, 64<<10)
	var pending []byte
	flush := func() {
		if len(pending) > 0 {
			emit(string(pending))
			pending = pending[:0]
		}
	}
	for {
		chunk, err := br.ReadSlice('\n')
		// ReadSlice mengembalikan ErrBufferFull untuk baris sangat panjang;
		// chunk tetap valid dan harus dikonsumsi.
		if len(chunk) > 0 {
			pending = append(pending, chunk...)
			for len(pending) >= maxEmitChunk {
				emit(string(pending[:maxEmitChunk]))
				pending = append([]byte{}, pending[maxEmitChunk:]...)
			}
			if len(pending) > 0 && pending[len(pending)-1] == '\n' {
				line := strings.TrimRight(string(pending), "\r\n")
				pending = pending[:0]
				emit(line)
			}
		}
		if err != nil {
			if errors.Is(err, bufio.ErrBufferFull) {
				continue
			}
			flush() // sisa tanpa newline akhir (termasuk saat EOF)
			return
		}
	}
}

func (m *Manager) emitEvent(name string, ev Event) {
	data, err := json.Marshal(ev)
	if err == nil {
		m.emit(name, string(data))
	}
}

func (m *Manager) remove(id string) {
	m.mu.Lock()
	delete(m.procs, id)
	m.mu.Unlock()
}

// Kill menghentikan proses id beserta pohon anaknya sebatas stdlib
// (Windows: taskkill /T /F; Unix: sinyal ke process group). Aman dipanggil
// sesaat setelah Start: bila proses belum sempat jalan, permintaan kill
// dicatat dan dieksekusi begitu Start selesai.
func (m *Manager) Kill(id string) error {
	m.mu.Lock()
	entry, ok := m.procs[id]
	if !ok || entry == nil {
		m.mu.Unlock()
		return fmt.Errorf("proses %q tidak berjalan", id)
	}
	if !entry.started {
		entry.killRequested = true
		m.mu.Unlock()
		return nil
	}
	cmd := entry.cmd
	m.mu.Unlock()
	return killTree(cmd)
}

// KillAll menghentikan semua proses (dipakai saat aplikasi ditutup).
func (m *Manager) KillAll() {
	m.mu.Lock()
	ids := make([]string, 0, len(m.procs))
	for id := range m.procs {
		ids = append(ids, id)
	}
	m.mu.Unlock()
	for _, id := range ids {
		_ = m.Kill(id)
	}
}

// Running melaporkan id proses yang sedang berjalan.
func (m *Manager) Running() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	ids := make([]string, 0, len(m.procs))
	for id := range m.procs {
		ids = append(ids, id)
	}
	return ids
}

// quotePowerShell meng-quote argumen untuk PowerShell dengan single-quote.
// Di dalam single-quote PowerShell tidak ada interpolasi: $(...), backtick,
// $, dan " semuanya literal; satu-satunya escape adalah ” untuk ' itu
// sendiri. Ini menutup injeksi perintah lewat prompt.
func quotePowerShell(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}

// quotePOSIX meng-quote argumen untuk bash/sh dengan single-quote POSIX.
func quotePOSIX(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// quoteCmd meng-quote argumen untuk cmd.exe.
//   - Isi dibungkus double-quote sehingga & | < > ^ dan spasi literal.
//   - % dikeluarkan dari kutip dan di-escape caret ("^%") karena cmd tetap
//     mengembang %VAR% di dalam double-quote.
//   - " dikeluarkan dari kutip dan di-escape caret ("^"") agar tidak
//     menutup kutip lebih awal.
//   - Backslash di akhir digandakan agar parser argumen program tujuan
//     (konvensi C runtime) tidak membaca \" sebagai kutip ter-escape.
//   - Newline tidak bisa dibawa cmd dalam satu argumen; diganti spasi
//     (untuk prompt multibaris gunakan stdin/{promptFile}).
func quoteCmd(s string) string {
	s = strings.NewReplacer("\r\n", " ", "\n", " ", "\r", " ").Replace(s)
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '%':
			b.WriteString(`"^%"`)
		case '"':
			b.WriteString(`"^""`)
		default:
			b.WriteRune(r)
		}
	}
	// Gandakan backslash penutup sebelum kutip akhir.
	trailing := 0
	for i := len(s) - 1; i >= 0 && s[i] == '\\'; i-- {
		trailing++
	}
	b.WriteString(strings.Repeat(`\`, trailing))
	b.WriteByte('"')
	return b.String()
}

// quoteForShell meng-quote satu argumen untuk shell tujuan.
func quoteForShell(shell, s string) string {
	switch shell {
	case "powershell":
		return quotePowerShell(s)
	case "cmd":
		return quoteCmd(s)
	default: // bash, sh, wsl
		return quotePOSIX(s)
	}
}

// quoteArg meng-quote satu argumen untuk shell default platform ini.
func quoteArg(s string) string {
	return quoteForShell(defaultShell(), s)
}

// RunHarness menjalankan template CLI harness; lihat dokumentasi paket.
// Shell yang dipakai adalah shell default OS, dan quoting {prompt} /
// {promptFile} mengikuti shell itu (PowerShell di Windows).
func (m *Manager) RunHarness(id, template, prompt, cwd string) error {
	if strings.TrimSpace(template) == "" {
		return errors.New("template harness kosong")
	}
	if len(prompt) > maxPromptBytes {
		return fmt.Errorf("prompt harness terlalu besar: %d byte (maks %d); gunakan {promptFile} atau persingkat prompt", len(prompt), maxPromptBytes)
	}
	shell := defaultShell()
	command := template
	stdinData := ""
	var cleanup func()
	if strings.Contains(command, "{promptFile}") {
		// Prompt ditulis ke file sementara 0600; file dihapus setelah
		// proses selesai (cleanup di start), bukan ditinggal di %TEMP%.
		f, err := os.CreateTemp("", "lexosflow-prompt-*.txt")
		if err != nil {
			return err
		}
		name := f.Name()
		cleanup = func() { _ = os.Remove(name) }
		if _, err := f.WriteString(prompt); err != nil {
			f.Close()
			cleanup()
			return err
		}
		if err := f.Close(); err != nil {
			cleanup()
			return err
		}
		if err := os.Chmod(name, 0o600); err != nil {
			cleanup()
			return err
		}
		command = strings.ReplaceAll(command, "{promptFile}", quoteForShell(shell, name))
	}
	if strings.Contains(command, "{prompt}") {
		command = strings.ReplaceAll(command, "{prompt}", quoteForShell(shell, prompt))
	} else if cleanup == nil {
		// Tanpa placeholder sama sekali: prompt lewat stdin (paling aman).
		stdinData = prompt
	}
	return m.start(id, cwd, shell, command, "harness", stdinData, cleanup)
}

// CLIResult adalah hasil DetectCLI.
type CLIResult struct {
	Found bool   `json:"found"`
	Path  string `json:"path"`
}

var knownCLIs = map[string]bool{
	"claude": true, "opencode": true, "pi": true, "git": true, "wsl": true,
}

// DetectCLI mencari CLI harness di PATH (termasuk .exe/.cmd/.bat di Windows).
func DetectCLI(name string) (*CLIResult, error) {
	if !knownCLIs[name] {
		return nil, fmt.Errorf("CLI tidak dikenal: %q", name)
	}
	candidates := []string{name}
	if runtime.GOOS == "windows" {
		candidates = []string{name + ".exe", name + ".cmd", name + ".bat", name}
	}
	if p := lookPathAny(candidates...); p != "" {
		return &CLIResult{Found: true, Path: p}, nil
	}
	return &CLIResult{Found: false, Path: ""}, nil
}
