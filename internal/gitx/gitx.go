// Package gitx menjalankan git dengan whitelist subcommand. Subcommand yang
// mengubah repo/jaringan wajib approved=true (persetujuan pengguna di UI).
// Prompt interaktif dimatikan (GIT_TERMINAL_PROMPT=0) dan ada timeout.
package gitx

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"
)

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
		// Cegah injeksi konfigurasi/transport yang menjalankan perintah lain.
		if a == "-c" || strings.HasPrefix(a, "--upload-pack") ||
			strings.HasPrefix(a, "--receive-pack") || strings.HasPrefix(a, "--exec") ||
			strings.HasPrefix(a, "ext::") {
			return fmt.Errorf("opsi git tidak diizinkan: %q", a)
		}
	}
	if NeedsApproval(args) && !approved {
		return fmt.Errorf("perintah git %q mengubah repo dan butuh persetujuan pengguna", sub)
	}
	return nil
}

// Run menjalankan git -C projectPath args... dengan timeout.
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
	if args[0] == "fetch" || args[0] == "pull" || args[0] == "push" {
		timeout = 180 * time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", append([]string{"-C", projectPath}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	res := &Result{Stdout: stdout.String(), Stderr: stderr.String(), Exit: 0}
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
