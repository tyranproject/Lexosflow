// Package proc menjalankan proses shell/harness dan mengalirkan outputnya
// per baris lewat callback event (app.go meneruskannya ke Wails EventsEmit).
//
// RunHarness: template perintah CLI, mis. `claude -p {prompt}`.
//   - {promptFile}: diganti path file sementara (0600) berisi prompt — cara
//     paling aman untuk prompt panjang/multibaris, mis. `opencode run --file {promptFile}`.
//   - {prompt}: diganti prompt yang di-quote untuk shell (POSIX single-quote;
//     Windows double-quote dengan escape). Prompt sangat panjang bisa kena
//     batas panjang command line OS; utamakan {promptFile} bila CLI mendukung.
//   - Tanpa placeholder: prompt dikirim lewat stdin proses.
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
)

// Event adalah payload JSON yang dikirim ke frontend.
type Event struct {
	Type string `json:"type"` // stdout | stderr | exit
	Data string `json:"data,omitempty"`
	Exit *int   `json:"exit,omitempty"`
}

// EmitFunc menerima nama event Wails dan payload JSON string.
type EmitFunc func(eventName, payloadJSON string)

// Manager adalah registry proses berjalan berdasarkan id dari frontend.
type Manager struct {
	mu    sync.Mutex
	procs map[string]*exec.Cmd
	emit  EmitFunc
}

// NewManager membuat Manager; emit boleh nil (output dibuang).
func NewManager(emit EmitFunc) *Manager {
	if emit == nil {
		emit = func(string, string) {}
	}
	return &Manager{procs: map[string]*exec.Cmd{}, emit: emit}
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

// shellCommand membangun argv untuk menjalankan command di shell terpilih.
// shell kosong = default OS (powershell di Windows, bash/sh di lain).
func shellCommand(shell, command string) (string, []string, error) {
	if strings.TrimSpace(command) == "" {
		return "", nil, errors.New("perintah kosong")
	}
	if shell == "" {
		if runtime.GOOS == "windows" {
			shell = "powershell"
		} else if lookPathAny("bash") != "" {
			shell = "bash"
		} else {
			shell = "sh"
		}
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
	return m.start(id, cwd, shell, command, eventPrefix, "")
}

// start adalah inti Start/RunHarness; stdinData dikirim ke stdin bila non-kosong.
func (m *Manager) start(id, cwd, shell, command, eventPrefix, stdinData string) error {
	if strings.TrimSpace(id) == "" {
		return errors.New("id proses kosong")
	}
	if eventPrefix == "" {
		eventPrefix = "proc"
	}
	exe, args, err := shellCommand(shell, command)
	if err != nil {
		return err
	}
	if cwd != "" {
		if info, err := os.Stat(cwd); err != nil || !info.IsDir() {
			return fmt.Errorf("folder kerja tidak ditemukan: %s", cwd)
		}
	}
	cmd := exec.Command(exe, args...)
	cmd.Dir = cwd
	cmd.Env = os.Environ()
	setProcGroup(cmd)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return err
	}
	var stdin io.WriteCloser
	if stdinData != "" {
		stdin, err = cmd.StdinPipe()
		if err != nil {
			return err
		}
	}
	m.mu.Lock()
	if _, exists := m.procs[id]; exists {
		m.mu.Unlock()
		return fmt.Errorf("proses %q sudah berjalan", id)
	}
	m.procs[id] = cmd
	m.mu.Unlock()

	if err := cmd.Start(); err != nil {
		m.remove(id)
		return fmt.Errorf("menjalankan proses: %w", err)
	}
	if stdin != nil {
		go func() {
			io.WriteString(stdin, stdinData)
			stdin.Close()
		}()
	}
	eventName := eventPrefix + ":" + id
	var wg sync.WaitGroup
	stream := func(r io.Reader, typ string) {
		defer wg.Done()
		sc := bufio.NewScanner(r)
		sc.Buffer(make([]byte, 64<<10), 1<<20)
		for sc.Scan() {
			m.emitEvent(eventName, Event{Type: typ, Data: sc.Text()})
		}
	}
	wg.Add(2)
	go stream(stdout, "stdout")
	go stream(stderr, "stderr")
	go func() {
		wg.Wait()
		err := cmd.Wait()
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
		m.emitEvent(eventName, Event{Type: "exit", Exit: &exit})
	}()
	return nil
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
// (Windows: taskkill /T /F; Unix: sinyal ke process group).
func (m *Manager) Kill(id string) error {
	m.mu.Lock()
	cmd, ok := m.procs[id]
	m.mu.Unlock()
	if !ok || cmd == nil || cmd.Process == nil {
		return fmt.Errorf("proses %q tidak berjalan", id)
	}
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

// quoteArg meng-quote satu argumen untuk shell platform ini.
func quoteArg(s string) string {
	if runtime.GOOS == "windows" {
		return `"` + strings.ReplaceAll(strings.ReplaceAll(s, `\`, `\\`), `"`, `\"`) + `"`
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// RunHarness menjalankan template CLI harness; lihat dokumentasi paket.
func (m *Manager) RunHarness(id, template, prompt, cwd string) error {
	if strings.TrimSpace(template) == "" {
		return errors.New("template harness kosong")
	}
	command := template
	stdinData := ""
	if strings.Contains(command, "{promptFile}") || strings.Contains(command, "{prompt}") {
		// Prompt selalu ditulis ke file sementara 0600; {promptFile} memakai
		// path-nya. File dibersihkan setelah proses selesai lewat pembungkus
		// shell sederhana tidak aman lintas shell, jadi file dibiarkan di
		// folder temp OS (dibersihkan OS) — isinya prompt pengguna sendiri.
		f, err := os.CreateTemp("", "lexosflow-prompt-*.txt")
		if err != nil {
			return err
		}
		if _, err := f.WriteString(prompt); err != nil {
			f.Close()
			return err
		}
		f.Close()
		_ = os.Chmod(f.Name(), 0o600)
		command = strings.ReplaceAll(command, "{promptFile}", quoteArg(f.Name()))
		command = strings.ReplaceAll(command, "{prompt}", quoteArg(prompt))
	} else {
		stdinData = prompt
	}
	return m.start(id, cwd, "", command, "harness", stdinData)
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
