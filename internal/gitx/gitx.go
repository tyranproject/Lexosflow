// Package gitx menjalankan git dengan whitelist subcommand. Subcommand yang
// mengubah repo/jaringan wajib approved=true (persetujuan pengguna di UI).
// Prompt interaktif dimatikan (GIT_TERMINAL_PROMPT=0) dan ada timeout.
//
// Keamanan repo tak tepercaya (v2.1.0): setiap pemanggilan git menyertakan
// override -c untuk kunci konfigurasi repo yang bisa menjalankan perintah
// (core.fsmonitor, core.pager, diff.external, core.hooksPath, core.editor,
// core.askPass, core.sshCommand, core.alternateRefsCommand,
// protocol.ext.allow), sehingga membuka folder proyek asing dan menjalankan
// status/diff/log read-only tidak mengeksekusi kode dari .git/config.
// credential.helper juga dikosongkan kecuali untuk fetch/pull/push yang
// memang mungkin membutuhkannya (dan sudah wajib persetujuan pengguna).
// Output dibatasi MaxOutputBytes per stream dengan penanda terpotong, opsi
// penulisan file (--output, --open-files-in-pager, --ext-diff, --textconv)
// diblokir, dan kredensial di URL remote disamarkan dari output.
package gitx

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"time"
)

// MaxOutputBytes adalah batas stdout/stderr git per pemanggilan (2 MB).
const MaxOutputBytes = 2 << 20

const truncatedMarker = "\n[... output git terpotong pada 2 MB ...]"

// Result adalah hasil satu perintah git.
type Result struct {
	Stdout string `json:"stdout"`
	Stderr string `json:"stderr"`
	Exit   int    `json:"exit"`
}

var whitelist = map[string]bool{
	"status": true, "diff": true, "log": true, "show": true, "branch": true,
	"add": true, "restore": true, "commit": true, "init": true, "stash": true,
	"checkout": true, "revert": true, "blame": true, "fetch": true,
	"pull": true, "push": true, "remote": true, "rev-parse": true,
}

// mutating wajib approved=true.
var mutating = map[string]bool{
	"add": true, "restore": true, "commit": true, "init": true, "stash": true,
	"checkout": true, "revert": true, "fetch": true, "pull": true, "push": true,
}

// networkOps adalah operasi yang boleh memakai credential.helper pengguna.
var networkOps = map[string]bool{"fetch": true, "pull": true, "push": true}

// safeConfig adalah override -c yang selalu dipasang. Nilai kosong
// menonaktifkan fitur terkait; core.pager=cat dan core.editor=true membuat
// git tidak pernah membuka pager/editor dari konfigurasi repo.
var safeConfig = []string{
	"core.fsmonitor=",
	"core.pager=cat",
	"diff.external=",
	"core.hooksPath=",
	"core.editor=true",
	"core.askPass=",
	"core.sshCommand=",
	"core.alternateRefsCommand=",
	"protocol.ext.allow=never",
}

// SafeArgs membangun argv git lengkap yang aman:
// git -C <projectPath> -c <override>... <args...>
// Dipakai Run dan pemanggil lain (mis. proyek contoh di app.go) agar tidak
// ada pemanggilan git yang melewatkan override konfigurasi berbahaya.
func SafeArgs(projectPath string, args []string) []string {
	out := []string{"-C", projectPath}
	for _, kv := range safeConfig {
		out = append(out, "-c", kv)
	}
	if len(args) == 0 || !networkOps[args[0]] {
		out = append(out, "-c", "credential.helper=")
	}
	return append(out, args...)
}

// NeedsApproval melaporkan apakah args git mengubah repo/jaringan.
func NeedsApproval(args []string) bool {
	if len(args) == 0 {
		return false
	}
	sub := args[0]
	// stash list/show hanya membaca.
	if sub == "stash" && len(args) > 1 && (args[1] == "list" || args[1] == "show") {
		return false
	}
	if mutating[sub] {
		return true
	}
	// branch -d/-D/-m dan remote add/remove/set-url juga mengubah repo.
	if sub == "branch" {
		for _, a := range args[1:] {
			if a == "-d" || a == "-D" || a == "-m" || a == "-M" || strings.HasPrefix(a, "--delete") {
				return true
			}
		}
	}
	if sub == "remote" && len(args) > 1 {
		switch args[1] {
		case "add", "remove", "rm", "set-url", "rename", "prune":
			return true
		}
	}
	return false
}

// Validate memeriksa whitelist, approval, dan opsi berbahaya.
func Validate(args []string, approved bool) error {
	if len(args) == 0 {
		return errors.New("perintah git kosong")
	}
	sub := args[0]
	if !whitelist[sub] {
		return fmt.Errorf("subcommand git tidak diizinkan: %q", sub)
	}
	for _, a := range args[1:] {
		// Cegah injeksi konfigurasi/transport yang menjalankan perintah lain,
		// dan opsi yang menulis file / membuka program eksternal.
		if a == "-c" || a == "--config" || strings.HasPrefix(a, "--config=") ||
			strings.HasPrefix(a, "--upload-pack") ||
			strings.HasPrefix(a, "--receive-pack") ||
			strings.HasPrefix(a, "--exec") ||
			strings.Contains(a, "ext::") ||
			a == "--output" || strings.HasPrefix(a, "--output=") ||
			a == "--open-files-in-pager" || strings.HasPrefix(a, "--open-files-in-pager=") ||
			a == "--ext-diff" || a == "--textconv" {
			return fmt.Errorf("opsi git tidak diizinkan: %q", a)
		}
		// blame -O<cmd> adalah bentuk pendek --open-files-in-pager.
		if sub == "blame" && strings.HasPrefix(a, "-O") {
			return fmt.Errorf("opsi git tidak diizinkan: %q", a)
		}
	}
	if NeedsApproval(args) && !approved {
		return fmt.Errorf("perintah git %q mengubah repo dan butuh persetujuan pengguna", sub)
	}
	return nil
}

// limitedBuffer menampung output sampai batas, membuang sisanya, dan
// mengingat apakah ada yang terpotong. Patuh kontrak io.Writer: byte yang
// dibuang tetap dihitung tertulis agar git tidak kena SIGPIPE.
type limitedBuffer struct {
	mu        sync.Mutex
	buf       []byte
	max       int
	truncated bool
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if room := l.max - len(l.buf); room > 0 {
		if len(p) > room {
			l.buf = append(l.buf, p[:room]...)
			l.truncated = true
		} else {
			l.buf = append(l.buf, p...)
		}
	} else if len(p) > 0 {
		l.truncated = true
	}
	return len(p), nil
}

func (l *limitedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	s := string(l.buf)
	if l.truncated {
		s += truncatedMarker
	}
	return s
}

// urlCredentialRe mencocokkan kredensial di URL (skema://user:pass@host).
var urlCredentialRe = regexp.MustCompile(`(://)[^/@\s]+@`)

// redactCredentials menyamarkan kredensial URL di output git, mis. token
// yang tertanam di URL remote pada `git remote -v`.
func redactCredentials(s string) string {
	return urlCredentialRe.ReplaceAllString(s, "${1}***@")
}

// Run menjalankan git -C projectPath args... dengan override konfigurasi
// aman, timeout, dan output terbatas.
func Run(projectPath string, args []string, approved bool) (*Result, error) {
	if strings.TrimSpace(projectPath) == "" {
		return nil, errors.New("path proyek kosong")
	}
	if info, err := os.Stat(projectPath); err != nil || !info.IsDir() {
		return nil, fmt.Errorf("folder proyek tidak ditemukan: %s", projectPath)
	}
	if err := Validate(args, approved); err != nil {
		return nil, err
	}
	timeout := 60 * time.Second
	if networkOps[args[0]] {
		timeout = 180 * time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", SafeArgs(projectPath, args)...)
	cmd.Env = append(os.Environ(),
		"GIT_TERMINAL_PROMPT=0",
		"GIT_PAGER=cat",
		"PAGER=cat",
	)
	stdout := &limitedBuffer{max: MaxOutputBytes}
	stderr := &limitedBuffer{max: MaxOutputBytes}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	err := cmd.Run()
	res := &Result{
		Stdout: redactCredentials(stdout.String()),
		Stderr: redactCredentials(stderr.String()),
		Exit:   0,
	}
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			res.Exit = exitErr.ExitCode()
			return res, nil // exit non-nol adalah hasil, bukan error binding
		}
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, fmt.Errorf("git %s timeout setelah %s", args[0], timeout)
		}
		return nil, fmt.Errorf("menjalankan git: %w", err)
	}
	return res, nil
}
