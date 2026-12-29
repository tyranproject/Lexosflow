// Package analyze adalah review kode lokal berbasis aturan (tanpa AI):
// temuan per baris dengan severity dan, bila mekanis, teks baris pengganti.
package analyze

import (
	"fmt"
	"regexp"
	"strings"
)

// Finding adalah satu temuan review. Fix nil = tidak ada perbaikan mekanis;
// Fix menunjuk "" = hapus baris itu.
type Finding struct {
	Line     int     `json:"line"`
	Severity string  `json:"severity"` // error | warning | info
	Rule     string  `json:"rule"`
	Message  string  `json:"message"`
	Fix      *string `json:"fix,omitempty"`
}

var (
	reConsoleLog = regexp.MustCompile(`\bconsole\.(log|debug|info)\s*\(`)
	reDebugger   = regexp.MustCompile(`^\s*debugger\s*;?\s*$`)
	reEval       = regexp.MustCompile(`\beval\s*\(`)
	reVar        = regexp.MustCompile(`\bvar\s+`)
	reAny        = regexp.MustCompile(`(:\s*any\b|\bas\s+any\b|<\s*any\s*>|\bany\[\])`)
	reLooseEq    = regexp.MustCompile(`([^=!<>])==([^=])`)
	reInnerHTML  = regexp.MustCompile(`\.innerHTML\s*\+?=`)
	reTodo       = regexp.MustCompile(`\b(TODO|FIXME|XXX|HACK)\b`)
	reSecret     = regexp.MustCompile(`(?i)\b(api[_-]?key|secret|password|passwd|token|private[_-]?key)\b\s*[:=]\s*['"][^'"]{8,}['"]`)
	reFuncStart  = regexp.MustCompile(`(\bfunction\s+\w+\s*\(|=>\s*\{|\b\w+\s*\([^)]*\)\s*\{)`)
)

const (
	maxLineLen    = 140
	maxFuncLines  = 50
	secretMessage = "Kemungkinan secret tertulis langsung di kode; pindahkan ke penyimpanan secret/environment."
)

// MaxInputBytes adalah batas input Analyze (1 MB, sama dengan batas baca
// file editor). Binding AnalyzeCode menolak input lebih besar; Analyze
// sendiri memotong input pada batas ini sebagai pertahanan berlapis.
const MaxInputBytes = 1 << 20

// MaxFindings membatasi jumlah temuan agar file patologis tidak menghasilkan
// payload raksasa ke frontend.
const MaxFindings = 1000

func strptr(s string) *string { return &s }

// Analyze memeriksa content baris demi baris dan mengembalikan temuan urut baris.
// Input dipotong pada MaxInputBytes dan temuan dibatasi MaxFindings.
func Analyze(content string) []Finding {
	if len(content) > MaxInputBytes {
		content = content[:MaxInputBytes]
	}
	findings := []Finding{}
	lines := strings.Split(content, "\n")

	// Pelacakan fungsi panjang sederhana: mulai saat baris membuka fungsi,
	// selesai saat kedalaman kurung kurawal kembali ke level awal.
	type funcTrack struct {
		startLine int
		depth     int
	}
	var stack []funcTrack
	depth := 0

	for i, line := range lines {
		n := i + 1
		trimmed := strings.TrimSpace(line)

		if reSecret.MatchString(line) {
			findings = append(findings, Finding{n, "error", "hardcoded-secret", secretMessage, nil})
		}
		if reEval.MatchString(line) {
			findings = append(findings, Finding{n, "error", "no-eval", "eval() menjalankan string sebagai kode; hindari.", nil})
		}
		if reInnerHTML.MatchString(line) {
			findings = append(findings, Finding{n, "warning", "inner-html", "innerHTML rawan XSS bila isinya dari pengguna; pakai textContent atau sanitasi.", nil})
		}
		if reConsoleLog.MatchString(line) {
			findings = append(findings, Finding{n, "warning", "no-console", "console.log tertinggal; hapus sebelum rilis.", strptr("")})
		}
		if reDebugger.MatchString(line) {
			findings = append(findings, Finding{n, "warning", "no-debugger", "debugger tertinggal; hapus sebelum rilis.", strptr("")})
		}
		if loc := reVar.FindStringIndex(line); loc != nil && !strings.HasPrefix(trimmed, "//") {
			fix := line[:loc[0]] + "let " + line[loc[1]:]
			findings = append(findings, Finding{n, "warning", "no-var", "var punya scope fungsi; pakai let/const.", &fix})
		}
		if m := reLooseEq.FindStringSubmatchIndex(line); m != nil {
			// m: [full, g1, g2] pasangan indeks; sisipkan "=" ketiga.
			fix := line[:m[3]] + "===" + line[m[4]:]
			findings = append(findings, Finding{n, "warning", "eqeqeq", "== membandingkan dengan koersi tipe; pakai ===.", &fix})
		}
		if reAny.MatchString(line) {
			findings = append(findings, Finding{n, "info", "no-any", "Tipe any mematikan pemeriksaan TypeScript; beri tipe spesifik.", nil})
		}
		if m := reTodo.FindString(line); m != "" {
			findings = append(findings, Finding{n, "info", "todo", fmt.Sprintf("Penanda %s belum diselesaikan.", m), nil})
		}
		if len([]rune(line)) > maxLineLen {
			findings = append(findings, Finding{n, "info", "max-len", fmt.Sprintf("Baris %d karakter (maks %d); pecah agar mudah dibaca.", len([]rune(line)), maxLineLen), nil})
		}

		// Fungsi panjang (heuristik kurung kurawal).
		opens := strings.Count(line, "{")
		closes := strings.Count(line, "}")
		if opens > 0 && reFuncStart.MatchString(line) {
			stack = append(stack, funcTrack{startLine: n, depth: depth})
		}
		depth += opens - closes
		for len(stack) > 0 && depth <= stack[len(stack)-1].depth {
			top := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			if length := n - top.startLine + 1; length > maxFuncLines {
				findings = append(findings, Finding{top.startLine, "info", "long-function",
					fmt.Sprintf("Fungsi %d baris (maks %d); pertimbangkan memecahnya.", length, maxFuncLines), nil})
			}
		}
	}
	if len(findings) > MaxFindings {
		findings = findings[:MaxFindings]
	}
	// Urutkan stabil berdasarkan baris (temuan fungsi panjang menyusul).
	for i := 1; i < len(findings); i++ {
		for j := i; j > 0 && findings[j].Line < findings[j-1].Line; j-- {
			findings[j], findings[j-1] = findings[j-1], findings[j]
		}
	}
	return findings
}
