// Terminal PTY penuh (v2.6.0): shell interaktif persisten per tab di atas
// pseudo-terminal sungguhan — ConPTY di Windows, PTY Unix di Linux/macOS —
// lewat github.com/aymanbagabas/go-pty. cd/env/riwayat shell bertahan
// karena proses shell yang sama hidup selama tab terbuka; Ctrl+C, tombol
// panah, tab-completion, dan program full-screen (vim, top, REPL) bekerja
// seperti terminal biasa. Output mentah (termasuk escape ANSI) dialirkan
// apa adanya ke event "pty:<id>" sebagai JSON {"type":"data","data":...}
// dan diakhiri {"type":"exit","exit":<kode>}.
//
// Bila PTY tidak bisa dibuat/dijalankan (mis. ConPTY tidak tersedia di
// Windows lama), StartPTY jatuh ke FALLBACK berlabel: shell persisten yang
// sama tetapi lewat pipa stdin/stdout biasa (bukan TTY) — cd/env tetap
// bertahan, tetapi program full-screen dan Ctrl+C tidak berperilaku penuh.
// Mode yang terpakai ("pty" atau "fallback") dikembalikan ke pemanggil agar
// UI melabelinya dengan jujur, tidak menyamar sebagai PTY.
//
// Berbeda dengan Start (perintah sekali jalan, timeout 30 menit), sesi PTY
// TIDAK punya timeout: terminal interaktif memang harus hidup selama tab
// terbuka. Sesi berakhir saat shell exit, KillPTY, atau KillAllPTY.
package proc

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime"
	"sync"
	"time"

	gopty "github.com/aymanbagabas/go-pty"
)

const (
	// ModePTY: sesi berjalan di pseudo-terminal sungguhan.
	ModePTY = "pty"
	// ModeFallback: PTY gagal; shell persisten lewat pipa (bukan TTY).
	ModeFallback = "fallback"

	maxPTYWriteBytes = 256 << 10 // maks satu WritePTY (paste besar)
	ptyReadChunk     = 32 << 10
)

// PTYEvent adalah payload JSON event "pty:<id>".
type PTYEvent struct {
	Type string `json:"type"` // data | exit
	Data string `json:"data,omitempty"`
	Exit *int   `json:"exit,omitempty"`
}

// ptySession adalah satu shell persisten. Tepat satu dari pty/fallback
// terisi. mu melindungi closed agar Write/Resize/Kill aman bersamaan
// dengan goroutine penunggu exit.
type ptySession struct {
	id   string
	mode string
	emit EmitFunc

	pty  gopty.Pty  // mode pty
	cmd  *gopty.Cmd // mode pty
	fb   *exec.Cmd  // mode fallback
	fbIn io.WriteCloser

	mu        sync.Mutex
	ioMu      sync.Mutex // menserialkan Write/Resize/Close PTY & pipa
	closed    bool
	closeOnce sync.Once     // pt.Close go-pty tidak aman dipanggil dua kali
	done      chan struct{} // ditutup setelah event exit terkirim
}

// Registry sesi PTY tingkat paket: app.go hanya menambah method binding
// (tanpa field baru), jadi sesi disimpan di sini. Emit disimpan per sesi
// dari pemanggilan StartPTY.
var (
	ptyMu       sync.Mutex
	ptySessions = map[string]*ptySession{}
)

// interactiveShell mengembalikan argv shell interaktif persisten untuk id
// shell dari Shells(). Berbeda dengan shellCommand (sekali jalan dengan
// -Command/-lc), di sini shell dibiarkan interaktif membaca TTY.
func interactiveShell(shell string) (string, []string, error) {
	if shell == "" {
		shell = defaultShell()
	}
	switch shell {
	case "powershell":
		exe := lookPathAny("powershell.exe", "pwsh.exe", "powershell", "pwsh")
		if exe == "" {
			return "", nil, errors.New("PowerShell tidak ditemukan")
		}
		// Profil pengguna dimuat (seperti terminal biasa); -NoLogo saja.
		return exe, []string{"-NoLogo"}, nil
	case "cmd":
		exe := lookPathAny("cmd.exe", "cmd")
		if exe == "" {
			return "", nil, errors.New("cmd tidak ditemukan")
		}
		return exe, nil, nil
	case "wsl":
		exe := lookPathAny("wsl.exe", "wsl")
		if exe == "" {
			return "", nil, errors.New("WSL tidak ditemukan")
		}
		// Tanpa argumen: shell default distro, interaktif; cwd Windows
		// diterjemahkan wsl.exe ke path /mnt/... yang setara.
		return exe, nil, nil
	case "bash":
		exe := lookPathAny("bash")
		if exe == "" {
			return "", nil, errors.New("bash tidak ditemukan")
		}
		return exe, nil, nil
	case "sh":
		exe := lookPathAny("sh")
		if exe == "" {
			return "", nil, errors.New("sh tidak ditemukan")
		}
		return exe, nil, nil
	default:
		return "", nil, fmt.Errorf("shell tidak dikenal: %q", shell)
	}
}

// fallbackShell adalah argv mode fallback (pipa, bukan TTY): shell harus
// membaca perintah dari stdin baris demi baris. PowerShell perlu
// "-Command -" agar membaca stdin; cmd/bash/sh/wsl membaca stdin apa
// adanya bila stdin bukan konsol.
func fallbackShell(shell string) (string, []string, error) {
	exe, _, err := interactiveShell(shell)
	if err != nil {
		return "", nil, err
	}
	if shell == "" {
		shell = defaultShell()
	}
	if shell == "powershell" {
		return exe, []string{"-NoLogo", "-NoProfile", "-Command", "-"}, nil
	}
	if shell == "wsl" {
		return exe, []string{"--", "bash"}, nil
	}
	return exe, nil, nil
}

func clampSize(cols, rows int) (int, int) {
	if cols < 10 {
		cols = 10
	}
	if cols > 500 {
		cols = 500
	}
	if rows < 3 {
		rows = 3
	}
	if rows > 200 {
		rows = 200
	}
	return cols, rows
}

func ptyEnv() []string {
	env := os.Environ()
	// xterm.js mendukung 256 warna + truecolor; umumkan ke program anak
	// (git, vim, ls --color) agar tidak jatuh ke mode monokrom.
	env = append(env, "TERM=xterm-256color", "COLORTERM=truecolor")
	return env
}

// StartPTY memulai shell interaktif persisten untuk id dan mengalirkan
// outputnya ke event "pty:<id>". Mengembalikan mode yang terpakai:
// ModePTY, atau ModeFallback bila PTY gagal dibuat/dijalankan (shell
// persisten lewat pipa). Error hanya bila shell/cwd tidak valid, id sudah
// dipakai, atau fallback pun gagal mulai.
func StartPTY(emit EmitFunc, id, cwd, shell string, cols, rows int) (string, error) {
	if err := validateProcessID(id); err != nil {
		return "", err
	}
	if emit == nil {
		emit = func(string, string) {}
	}
	if cwd != "" {
		if info, err := os.Stat(cwd); err != nil || !info.IsDir() {
			return "", fmt.Errorf("folder kerja tidak ditemukan: %s", cwd)
		}
	}
	cols, rows = clampSize(cols, rows)

	ptyMu.Lock()
	if _, exists := ptySessions[id]; exists {
		ptyMu.Unlock()
		return "", fmt.Errorf("terminal %q sudah berjalan", id)
	}
	// Reservasi id selama start agar dua StartPTY bersamaan tidak balapan.
	sess := &ptySession{id: id, emit: emit, done: make(chan struct{})}
	ptySessions[id] = sess
	ptyMu.Unlock()

	mode, err := sess.start(cwd, shell, cols, rows) // mode juga disimpan di sesi di bawah lock
	if err != nil {
		ptyMu.Lock()
		delete(ptySessions, id)
		ptyMu.Unlock()
		close(sess.done)
		return "", err
	}
	return mode, nil
}

func (s *ptySession) start(cwd, shell string, cols, rows int) (string, error) {
	exe, args, err := interactiveShell(shell)
	if err != nil {
		return "", err
	}
	if pt, err := gopty.New(); err == nil {
		_ = pt.Resize(cols, rows)
		cmd := pt.Command(exe, args...)
		cmd.Dir = cwd
		cmd.Env = ptyEnv()
		if err := cmd.Start(); err == nil {
			s.mu.Lock()
			s.pty, s.cmd, s.mode = pt, cmd, ModePTY
			closed := s.closed
			s.mu.Unlock()
			if closed {
				// KillPTY datang selama start: jangan tinggalkan sesi hidup.
				if cmd.Process != nil {
					_ = killTreePID(cmd.Process.Pid)
				}
				s.closePTY()
				go s.pump(pt, func() error { return cmd.Wait() }, s.closePTY)
				return "", errors.New("terminal dibatalkan saat dimulai")
			}
			go s.pump(pt, func() error { return cmd.Wait() }, s.closePTY)
			return ModePTY, nil
		}
		_ = pt.Close()
		// Jatuh ke fallback di bawah: ConPTY/PTY gagal menjalankan shell.
	}
	return s.startFallback(cwd, shell)
}

// startFallback menjalankan shell persisten lewat pipa stdin/stdout+stderr
// gabungan. Bukan TTY: tidak ada prompt interaktif penuh/full-screen,
// tetapi cd/env bertahan karena prosesnya sama.
func (s *ptySession) startFallback(cwd, shell string) (string, error) {
	exe, args, err := fallbackShell(shell)
	if err != nil {
		return "", err
	}
	cmd := exec.Command(exe, args...)
	cmd.Dir = cwd
	cmd.Env = ptyEnv()
	setProcGroup(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return "", err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return "", err
	}
	cmd.Stderr = cmd.Stdout // gabung seperti terminal; satu aliran data
	if err := cmd.Start(); err != nil {
		return "", fmt.Errorf("menjalankan shell fallback: %w", err)
	}
	s.mu.Lock()
	s.fb, s.fbIn, s.mode = cmd, stdin, ModeFallback
	closed := s.closed
	s.mu.Unlock()
	if closed {
		if cmd.Process != nil {
			_ = killTreePID(cmd.Process.Pid)
		}
		go s.pump(stdout, func() error { return cmd.Wait() }, func() { _ = stdin.Close() })
		return "", errors.New("terminal dibatalkan saat dimulai")
	}
	go s.pump(stdout, func() error { return cmd.Wait() }, func() { _ = stdin.Close() })
	return ModeFallback, nil
}

// closePTY menutup PTY tepat sekali (KillPTY dan pump bisa bersamaan).
func (s *ptySession) closePTY() {
	s.closeOnce.Do(func() {
		s.mu.Lock()
		pt := s.pty
		s.mu.Unlock()
		if pt != nil {
			s.ioMu.Lock()
			_ = pt.Close()
			s.ioMu.Unlock()
		}
	})
}

// snapshot mengambil field sesi di bawah lock (anti data-race).
func (s *ptySession) snapshot() (mode string, closed bool, pt interface {
	io.Writer
	Resize(int, int) error
}, fbIn io.WriteCloser) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.mode, s.closed, s.pty, s.fbIn
}

// pump mengalirkan output mentah ke event data sampai EOF, lalu menunggu
// proses dan mengirim event exit tepat sekali. Urutan: pembaca berjalan
// sendiri; penunggu memanggil wait(), menutup PTY/pipa (membuka blokir
// pembaca di Windows, di mana output ConPTY tetap terbuka setelah shell
// exit), menunggu pembaca selesai (maks 2 detik), baru emit exit agar
// tidak ada data yang tiba setelah exit.
func (s *ptySession) pump(r io.Reader, wait func() error, closeIO func()) {
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		s.streamRaw(r)
	}()
	err := wait()
	exit := 0
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			exit = ee.ExitCode()
		} else if s.cmd != nil && s.cmd.ProcessState != nil {
			exit = s.cmd.ProcessState.ExitCode()
		} else {
			exit = -1
		}
	}
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	closeIO()
	select {
	case <-readDone:
	case <-time.After(2 * time.Second):
	}
	ptyMu.Lock()
	if ptySessions[s.id] == s {
		delete(ptySessions, s.id)
	}
	ptyMu.Unlock()
	s.emitEvent(PTYEvent{Type: "exit", Exit: &exit})
	close(s.done)
}

// streamRaw membaca potongan mentah dan meng-emit apa adanya (ANSI, \r\n
// dipertahankan untuk xterm.js). Ekor byte yang merupakan awal rune UTF-8
// belum lengkap ditahan ke potongan berikut agar JSON tidak merusak
// karakter multibyte yang terpotong di batas baca.
func (s *ptySession) streamRaw(r io.Reader) {
	buf := make([]byte, ptyReadChunk)
	var pending []byte
	for {
		n, err := r.Read(buf)
		if n > 0 {
			pending = append(pending, buf[:n]...)
			cut := len(pending) - incompleteUTF8Tail(pending)
			if cut > 0 {
				s.emitEvent(PTYEvent{Type: "data", Data: string(pending[:cut])})
				pending = append([]byte{}, pending[cut:]...)
			}
		}
		if err != nil {
			if len(pending) > 0 {
				s.emitEvent(PTYEvent{Type: "data", Data: string(pending)})
			}
			return
		}
	}
}

// incompleteUTF8Tail mengembalikan panjang ekor b yang mungkin awal rune
// UTF-8 yang belum lengkap (0 bila b berakhir di batas rune / byte tidak
// valid, yang memang tidak akan pernah lengkap).
func incompleteUTF8Tail(b []byte) int {
	// Hitung byte kelanjutan (10xxxxxx) di ekor, maks 3, lalu periksa
	// lead byte sebelum mereka: bila lead menjanjikan rune lebih panjang
	// daripada yang sudah tiba, seluruh potongan itu ditahan.
	cont := 0
	for cont < 3 && cont < len(b) && b[len(b)-1-cont]&0xC0 == 0x80 {
		cont++
	}
	if cont == len(b) {
		return 0 // hanya byte kelanjutan yatim; tidak akan lengkap
	}
	lead := b[len(b)-1-cont]
	if lead < 0xC2 || lead > 0xF4 {
		return 0 // ASCII atau byte tidak valid di batas rune
	}
	if utf8LeadLen(lead) > cont+1 {
		return cont + 1
	}
	return 0
}

// utf8LeadLen adalah panjang rune yang dijanjikan lead byte UTF-8.
func utf8LeadLen(c byte) int {
	switch {
	case c >= 0xF0:
		return 4
	case c >= 0xE0:
		return 3
	case c >= 0xC2:
		return 2
	}
	return 1
}

func (s *ptySession) emitEvent(ev PTYEvent) {
	data, err := json.Marshal(ev)
	if err == nil {
		s.emit("pty:"+s.id, string(data))
	}
}

func getPTYSession(id string) (*ptySession, error) {
	ptyMu.Lock()
	defer ptyMu.Unlock()
	s, ok := ptySessions[id]
	if !ok {
		return nil, fmt.Errorf("terminal %q tidak berjalan", id)
	}
	return s, nil
}

// WritePTY meneruskan input pengguna (ketikan, paste, Ctrl+C sebagai
// \x03, escape sequence tombol khusus dari xterm.js) ke shell persisten.
func WritePTY(id, data string) error {
	if len(data) > maxPTYWriteBytes {
		return fmt.Errorf("input terminal terlalu besar: %d byte (maks %d)", len(data), maxPTYWriteBytes)
	}
	s, err := getPTYSession(id)
	if err != nil {
		return err
	}
	mode, closed, pt, fbIn := s.snapshot()
	if closed {
		return fmt.Errorf("terminal %q sudah selesai", id)
	}
	if mode == "" {
		return fmt.Errorf("terminal %q sedang dimulai", id)
	}
	s.ioMu.Lock()
	defer s.ioMu.Unlock()
	// Periksa ulang di bawah ioMu: Kill/Close tidak boleh balapan tulis.
	if _, closedNow, _, _ := s.snapshot(); closedNow {
		return fmt.Errorf("terminal %q sudah selesai", id)
	}
	if mode == ModeFallback {
		_, err = io.WriteString(fbIn, data)
		return err
	}
	_, err = io.WriteString(pt, data)
	return err
}

// ResizePTY mengubah ukuran PTY (SIGWINCH di Unix, ResizePseudoConsole di
// Windows). Mode fallback tidak punya ukuran: no-op yang jujur (nil),
// karena UI sudah melabeli fallback.
func ResizePTY(id string, cols, rows int) error {
	s, err := getPTYSession(id)
	if err != nil {
		return err
	}
	mode, closed, pt, _ := s.snapshot()
	if mode == ModeFallback {
		return nil
	}
	if closed || pt == nil {
		return fmt.Errorf("terminal %q sudah selesai", id)
	}
	cols, rows = clampSize(cols, rows)
	s.ioMu.Lock()
	defer s.ioMu.Unlock()
	if _, closedNow, _, _ := s.snapshot(); closedNow {
		return fmt.Errorf("terminal %q sudah selesai", id)
	}
	return pt.Resize(cols, rows)
}

// KillPTY menghentikan shell beserta pohon anaknya (Unix: sinyal ke
// process group sesi; Windows: taskkill /T /F) dan menutup PTY. Event
// exit tetap dikirim goroutine pump. Idempoten terhadap sesi yang sudah
// selesai: mengembalikan error "tidak berjalan" agar UI tahu.
func KillPTY(id string) error {
	s, err := getPTYSession(id)
	if err != nil {
		return err
	}
	s.mu.Lock()
	already := s.closed
	s.closed = true
	mode := s.mode
	var pid int
	var fbIn io.WriteCloser
	if mode == ModeFallback {
		fbIn = s.fbIn
		if s.fb != nil && s.fb.Process != nil {
			pid = s.fb.Process.Pid
		}
	} else if s.cmd != nil && s.cmd.Process != nil {
		pid = s.cmd.Process.Pid
	}
	s.mu.Unlock()
	if already {
		return nil
	}
	var killErr error
	if pid > 0 {
		killErr = killTreePID(pid)
	}
	if fbIn != nil {
		s.ioMu.Lock()
		_ = fbIn.Close()
		s.ioMu.Unlock()
	}
	s.closePTY()
	return killErr
}

// KillAllPTY menghentikan semua sesi PTY (untuk shutdown aplikasi;
// pemanggil di app.go mengikatnya bila diizinkan mengubah shutdown).
func KillAllPTY() {
	ptyMu.Lock()
	ids := make([]string, 0, len(ptySessions))
	for id := range ptySessions {
		ids = append(ids, id)
	}
	ptyMu.Unlock()
	for _, id := range ids {
		_ = KillPTY(id)
	}
}

// RunningPTY melaporkan id sesi PTY yang sedang berjalan.
func RunningPTY() []string {
	ptyMu.Lock()
	defer ptyMu.Unlock()
	ids := make([]string, 0, len(ptySessions))
	for id := range ptySessions {
		ids = append(ids, id)
	}
	return ids
}

// PTYMode melaporkan mode sesi ("pty"/"fallback"), "" bila tidak berjalan.
func PTYMode(id string) string {
	s, err := getPTYSession(id)
	if err != nil {
		return ""
	}
	mode, _, _, _ := s.snapshot()
	return mode
}

// PTYSupported melaporkan apakah platform ini punya jalur PTY sungguhan
// (ConPTY di Windows, PTY Unix di Linux/macOS). runtime.GOOS lain jatuh
// ke fallback berlabel.
func PTYSupported() bool {
	switch runtime.GOOS {
	case "windows", "linux", "darwin", "freebsd", "netbsd", "openbsd", "dragonfly", "solaris":
		return true
	}
	return false
}
