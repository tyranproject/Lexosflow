package proc

import (
	"encoding/json"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

type collector struct {
	mu     sync.Mutex
	events []struct {
		name string
		ev   Event
	}
}

func (c *collector) emit(name, payload string) {
	var ev Event
	_ = json.Unmarshal([]byte(payload), &ev)
	c.mu.Lock()
	c.events = append(c.events, struct {
		name string
		ev   Event
	}{name, ev})
	c.mu.Unlock()
}

func (c *collector) waitExit(t *testing.T, name string) Event {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		c.mu.Lock()
		for _, e := range c.events {
			if e.name == name && e.ev.Type == "exit" {
				ev := e.ev
				c.mu.Unlock()
				return ev
			}
		}
		c.mu.Unlock()
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("event exit %s tidak datang; events=%+v", name, c.events)
	return Event{}
}

func (c *collector) stdout(name string) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	var parts []string
	for _, e := range c.events {
		if e.name == name && e.ev.Type == "stdout" {
			parts = append(parts, e.ev.Data)
		}
	}
	return strings.Join(parts, "\n")
}

func TestStartProcessStreamsAndExits(t *testing.T) {
	c := &collector{}
	m := NewManager(c.emit)
	cmd := "echo halo-lexosflow"
	if err := m.Start("p1", t.TempDir(), "", cmd, "proc"); err != nil {
		t.Fatal(err)
	}
	ev := c.waitExit(t, "proc:p1")
	if ev.Exit == nil || *ev.Exit != 0 {
		t.Fatalf("exit = %+v", ev)
	}
	if !strings.Contains(c.stdout("proc:p1"), "halo-lexosflow") {
		t.Fatalf("stdout = %q", c.stdout("proc:p1"))
	}
	if err := m.Kill("p1"); err == nil {
		t.Fatal("kill proses yang sudah selesai harus error")
	}
}

func TestKillProcess(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("perintah sleep Unix")
	}
	c := &collector{}
	m := NewManager(c.emit)
	if err := m.Start("tidur", "", "sh", "sleep 30", "proc"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(200 * time.Millisecond)
	if err := m.Kill("tidur"); err != nil {
		t.Fatal(err)
	}
	ev := c.waitExit(t, "proc:tidur")
	if ev.Exit != nil && *ev.Exit == 0 {
		t.Fatal("proses yang di-kill tidak boleh exit 0")
	}
}

func TestRunHarnessPromptFileAndDetectCLI(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("template cat Unix")
	}
	c := &collector{}
	m := NewManager(c.emit)
	if err := m.RunHarness("h1", "cat {promptFile}", "prompt rahasia uji", t.TempDir()); err != nil {
		t.Fatal(err)
	}
	c.waitExit(t, "harness:h1")
	if !strings.Contains(c.stdout("harness:h1"), "prompt rahasia uji") {
		t.Fatalf("stdout harness = %q", c.stdout("harness:h1"))
	}
	// Tanpa placeholder: prompt lewat stdin.
	if err := m.RunHarness("h2", "cat", "lewat stdin", t.TempDir()); err != nil {
		t.Fatal(err)
	}
	c.waitExit(t, "harness:h2")
	if !strings.Contains(c.stdout("harness:h2"), "lewat stdin") {
		t.Fatalf("stdout stdin = %q", c.stdout("harness:h2"))
	}
	res, err := DetectCLI("git")
	if err != nil {
		t.Fatal(err)
	}
	_ = res // git boleh ada/tidak; yang penting tidak error
	if _, err := DetectCLI("bukan-cli"); err == nil {
		t.Fatal("CLI tidak dikenal harus ditolak")
	}
	if len(Shells()) == 0 {
		t.Fatal("Shells tidak boleh kosong")
	}
}
