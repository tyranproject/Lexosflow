package proc

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

// Penangkap event pty:<id> untuk tes.
type ptyCapture struct {
	mu     sync.Mutex
	data   strings.Builder
	exit   *int
	notify chan struct{}
}

func newPTYCapture() *ptyCapture { return &ptyCapture{notify: make(chan struct{}, 64)} }

func (c *ptyCapture) emit(_ string, payload string) {
	var ev PTYEvent
	if json.Unmarshal([]byte(payload), &ev) != nil {
		return
	}
	c.mu.Lock()
	if ev.Type == "data" {
		c.data.WriteString(ev.Data)
	}
	if ev.Type == "exit" {
		c.exit = ev.Exit
	}
	c.mu.Unlock()
	select {
	case c.notify <- struct{}{}:
	default:
	}
}

func (c *ptyCapture) text() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.data.String()
}

func (c *ptyCapture) waitFor(t *testing.T, substr string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if strings.Contains(c.text(), substr) {
			return
		}
		select {
		case <-c.notify:
		case <-time.After(100 * time.Millisecond):
		}
	}
	t.Fatalf("output tidak memuat %q; dapat: %q", substr, c.text())
}

func (c *ptyCapture) waitExit(t *testing.T) int {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		c.mu.Lock()
		e := c.exit
		c.mu.Unlock()
		if e != nil {
			return *e
		}
		select {
		case <-c.notify:
		case <-time.After(100 * time.Millisecond):
		}
	}
	t.Fatalf("event exit tidak datang; output: %q", c.text())
	return -999
}

func startTestPTY(t *testing.T, id string) *ptyCapture {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("tes PTY interaktif ditulis untuk Unix; ConPTY diuji manual di Windows")
	}
	cap := newPTYCapture()
	mode, err := StartPTY(cap.emit, id, t.TempDir(), "bash", 80, 24)
	if err != nil {
		t.Fatalf("StartPTY: %v", err)
	}
	if mode != ModePTY {
		t.Fatalf("mode = %q, mau %q (PTY sungguhan di Linux)", mode, ModePTY)
	}
	t.Cleanup(func() { _ = KillPTY(id) })
	return cap
}

// Shell persisten: echo, cd, dan env bertahan antarperintah dalam satu sesi.
func TestPTYEchoCdEnvPersist(t *testing.T) {
	dir := t.TempDir()
	sub := filepath.Join(dir, "sub")
	if err := os.Mkdir(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	shell := "bash"
	if runtime.GOOS == "windows" {
		shell = "powershell"
	}
	cap := newPTYCapture()
	mode, err := StartPTY(cap.emit, "tes-persist", dir, shell, 80, 24)
	if err != nil || mode != ModePTY {
		t.Fatalf("StartPTY mode=%q err=%v", mode, err)
	}
	defer KillPTY("tes-persist")

	if runtime.GOOS == "windows" {
		// ConPTY + PowerShell: perintah dan penanda sama, sintaks PS.
		// Path temp bisa berbentuk pendek 8.3, jadi yang dicari nama
		// folder akhir, bukan path penuh.
		for _, step := range []struct{ cmd, want string }{
			{"Write-Output \"halo-pty-$(6*7)\"\r", "halo-pty-42"},
			{"Set-Location sub; $env:LX_VAR='bertahan'; (Get-Location).Path\r", "sub"},
			{"Write-Output \"cwd=$(Split-Path -Leaf (Get-Location).Path) var=$env:LX_VAR\"\r", "cwd=sub var=bertahan"},
		} {
			if err := WritePTY("tes-persist", step.cmd); err != nil {
				t.Fatal(err)
			}
			cap.waitFor(t, step.want)
		}
		return
	}
	if err := WritePTY("tes-persist", "echo halo-pty-$((6*7))\r"); err != nil {
		t.Fatal(err)
	}
	cap.waitFor(t, "halo-pty-42")

	if err := WritePTY("tes-persist", "cd sub && export LX_VAR=bertahan && pwd\r"); err != nil {
		t.Fatal(err)
	}
	cap.waitFor(t, sub)

	// Perintah berikutnya: cwd dan env dari perintah sebelumnya bertahan.
	if err := WritePTY("tes-persist", "echo \"cwd=$(basename $PWD) var=$LX_VAR\"\r"); err != nil {
		t.Fatal(err)
	}
	cap.waitFor(t, "cwd=sub var=bertahan")
}

// Resize diteruskan ke PTY: stty size mencerminkan ukuran baru.
func TestPTYResize(t *testing.T) {
	cap := startTestPTY(t, "tes-resize")
	if err := ResizePTY("tes-resize", 120, 40); err != nil {
		t.Fatal(err)
	}
	if err := WritePTY("tes-resize", "stty size\r"); err != nil {
		t.Fatal(err)
	}
	cap.waitFor(t, "40 120")
}

// Ctrl+C (\x03) menginterupsi perintah berjalan; shell tetap hidup.
func TestPTYCtrlC(t *testing.T) {
	cap := startTestPTY(t, "tes-ctrlc")
	if err := WritePTY("tes-ctrlc", "sleep 30; echo TIDAK-BOLEH-MUNCUL\r"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(500 * time.Millisecond)
	if err := WritePTY("tes-ctrlc", "\x03"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond)
	if err := WritePTY("tes-ctrlc", "echo setelah-ctrlc\r"); err != nil {
		t.Fatal(err)
	}
	cap.waitFor(t, "setelah-ctrlc")
	if strings.Contains(cap.text(), "TIDAK-BOLEH-MUNCUL\r\n") && !strings.Contains(cap.text(), "^C") {
		t.Fatalf("sleep tidak terinterupsi: %q", cap.text())
	}
}

// KillPTY mengakhiri sesi dan event exit tetap terkirim; id bebas dipakai lagi.
func TestPTYKill(t *testing.T) {
	cap := startTestPTY(t, "tes-kill")
	if err := WritePTY("tes-kill", "echo sebelum-kill\r"); err != nil {
		t.Fatal(err)
	}
	cap.waitFor(t, "sebelum-kill")
	if err := KillPTY("tes-kill"); err != nil {
		t.Fatal(err)
	}
	_ = cap.waitExit(t)
	if got := RunningPTY(); len(got) != 0 {
		// Sesi tes lain mungkin masih jalan bila paralel; cukup pastikan id ini hilang.
		for _, id := range got {
			if id == "tes-kill" {
				t.Fatalf("sesi tes-kill masih terdaftar: %v", got)
			}
		}
	}
	if err := WritePTY("tes-kill", "echo x\r"); err == nil {
		t.Fatal("WritePTY ke sesi mati harus error")
	}
}

// Shell exit sendiri (exit 3) -> event exit berkode 3.
func TestPTYExitCode(t *testing.T) {
	cap := startTestPTY(t, "tes-exit")
	if err := WritePTY("tes-exit", "exit 3\r"); err != nil {
		t.Fatal(err)
	}
	if code := cap.waitExit(t); code != 3 {
		t.Fatalf("exit code = %d, mau 3; output %q", code, cap.text())
	}
}

func TestPTYValidation(t *testing.T) {
	if _, err := StartPTY(nil, "", "", "bash", 80, 24); err == nil {
		t.Fatal("id kosong harus error")
	}
	if _, err := StartPTY(nil, "tes-invalid", "/tidak/ada/folder-ini", "bash", 80, 24); err == nil {
		t.Fatal("cwd tidak ada harus error")
	}
	if _, err := StartPTY(nil, "tes-invalid2", "", "shell-ngawur", 80, 24); err == nil {
		t.Fatal("shell tidak dikenal harus error")
	}
	if err := ResizePTY("tidak-ada", 80, 24); err == nil {
		t.Fatal("ResizePTY sesi tak dikenal harus error")
	}
	if err := KillPTY("tidak-ada"); err == nil {
		t.Fatal("KillPTY sesi tak dikenal harus error")
	}
}

func TestIncompleteUTF8Tail(t *testing.T) {
	cases := []struct {
		in   string
		want int
	}{
		{"halo", 0},
		{"halo\xc3", 1},     // awal é (2 byte) belum lengkap
		{"halo\xc3\xa9", 0}, // é lengkap
		{"\xe2\x82", 2},     // awal € (3 byte)
		{"\xe2\x82\xac", 0}, // € lengkap
		{"\xf0\x9f\x8c", 3}, // awal emoji (4 byte)
		{"abc\xff", 0},      // byte tidak valid: jangan ditahan
		{"", 0},
	}
	for _, tc := range cases {
		if got := incompleteUTF8Tail([]byte(tc.in)); got != tc.want {
			t.Errorf("incompleteUTF8Tail(%q) = %d, mau %d", tc.in, got, tc.want)
		}
	}
}
