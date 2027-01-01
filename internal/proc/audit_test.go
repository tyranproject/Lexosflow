package proc

import (
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

// Regresi audit 2027-01-01: harness quoting template berkuotasi,
// validasi event prefix, PTY race.

func TestSubstitutePlaceholderBerkuotasiAman(t *testing.T) {
	prompt := "$(Remove-Item C:\\x); `n; \"hai\" 'kutip'"
	for _, shell := range []string{"powershell", "bash", "cmd"} {
		quoted := quoteForShell(shell, prompt)
		for _, template := range []string{
			`claude -p "{prompt}"`,
			`claude -p '{prompt}'`,
			`claude -p {prompt}`,
			`claude --prompt={prompt}`,
		} {
			got, err := substitutePlaceholder(template, "{prompt}", quoted, shell)
			if err != nil {
				t.Fatalf("%s %q: %v", shell, template, err)
			}
			if strings.Contains(got, `"`+quoted+`"`) || strings.Contains(got, `'`+quoted+`'`) {
				t.Errorf("%s %q: quoting aman masih terbungkus kutip template: %s", shell, template, got)
			}
			if !strings.Contains(got, quoted) {
				t.Errorf("%s %q: hasil tidak memuat prompt ter-quote: %s", shell, template, got)
			}
		}
		// Placeholder di dalam kutip yang lebih besar ditolak.
		for _, template := range []string{
			`claude -p "prefix {prompt} suffix"`,
			`claude -p 'prefix {prompt}'`,
		} {
			if shell == "cmd" && strings.Contains(template, "'prefix") {
				continue // single-quote bukan kutip di cmd
			}
			if _, err := substitutePlaceholder(template, "{prompt}", quoted, shell); err == nil {
				t.Errorf("%s %q: placeholder dalam kutip harus ditolak", shell, template)
			}
		}
	}
}

func TestRunHarnessTemplateBerkuotasiTidakEksekusiPrompt(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("template printf Unix")
	}
	c := &collector{}
	m := NewManager(c.emit)
	// Prompt berisi $(...) harus tercetak literal, bukan dieksekusi.
	if err := m.RunHarness("hq", `printf '%s' "{prompt}"`, "$(echo DIEKSEKUSI)", t.TempDir()); err != nil {
		t.Fatal(err)
	}
	c.waitExit(t, "harness:hq")
	out := c.stdout("harness:hq")
	if !strings.Contains(out, "$(echo DIEKSEKUSI)") {
		t.Fatalf("prompt tidak literal: %q", out)
	}
}

func TestEventPrefixDanIDValidasi(t *testing.T) {
	m := NewManager(nil)
	for _, prefix := range []string{"chat", "mcp", "pty", "harness:evil", "../x", "proc:1"} {
		if err := m.Start("p1", "", "", "echo x", prefix); err == nil {
			t.Errorf("event prefix %q harus ditolak", prefix)
		}
	}
	for _, id := range []string{"", "a:b", "a/b", "a b", strings.Repeat("a", 129)} {
		if err := m.Start(id, "", "", "echo x", "proc"); err == nil {
			t.Errorf("id proses %q harus ditolak", id)
		}
		if err := m.RunHarness(id, "cat", "x", ""); err == nil {
			t.Errorf("id harness %q harus ditolak", id)
		}
	}
}

func TestPTYRaceWriteResizeKill(t *testing.T) {
	cap := startTestPTY(t, "tes-race")
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			for j := 0; j < 5; j++ {
				_ = WritePTY("tes-race", "echo race\r")
				_ = ResizePTY("tes-race", 80+n, 24)
				_ = PTYMode("tes-race")
			}
		}(i)
	}
	time.Sleep(300 * time.Millisecond)
	_ = KillPTY("tes-race")
	wg.Wait()
	_ = cap.waitExit(t)
}
