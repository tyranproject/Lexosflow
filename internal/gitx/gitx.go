// Package gitx menjalankan git dengan whitelist subcommand. Subcommand yang
// mengubah repo/jaringan wajib approved=true (persetujuan pengguna di UI).
// Prompt interaktif dimatikan (GIT_TERMINAL_PROMPT=0) dan ada timeout.
//
// Keamanan repo tak tepercaya: setiap pemanggilan git menyertakan
// override -c untuk kunci konfigurasi yang bisa menjalankan perintah
// atau membelokkan operasi (core.fsmonitor, core.pager, diff.external,
// core.hooksPath=/dev/null, core.editor, core.askPass, core.sshCommand,
// core.gitProxy, core.alternateRefsCommand, protocol.ext.allow,
// commit/tag.gpgSign, gpg.*.program, http.sslVerify, dst), sehingga
// membuka folder proyek asing dan menjalankan status/diff/log tidak
// mengeksekusi kode dari .git/config. Kunci ber-subsection yang tidak
// bisa dioverride wildcard (filter.<nama>.clean/smudge/process,
// diff.<nama>.command/textconv, merge.<nama>.driver,
// credential.<url>.helper, url.<base>.insteadOf, submodule.<nama>.update,
// difftool/mergetool.<nama>.cmd) dienumerasi dari .git/config repo
// (termasuk file include/includeIf yang dirujuknya, config.worktree)
// lalu dioverride satu per satu. credential.helper global pengguna
// hanya dipakai fetch/pull/push (wajib persetujuan) dan hanya bila repo
// sendiri tidak menanam credential.helper. Output dibatasi
// MaxOutputBytes per stream, opsi penulisan file/eksekusi eksternal
// (--output, --open-files-in-pager, --ext-diff, --textconv, --no-index)
// diblokir, dan kredensial di URL remote disamarkan dari output.
package gitx

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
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
// menonaktifkan fitur terkait; core.pager=cat dan core.editor=true
// membuat git tidak pernah membuka pager/editor dari konfigurasi repo,
// core.hooksPath=/dev/null menonaktifkan hook repo maupun global untuk
// operasi lewat Lexosflow (hook adalah eksekusi kode tak terlihat di
// persetujuan UI).
var safeConfig = []string{
	"core.fsmonitor=false",
	"core.pager=cat",
	"diff.external=",
	"core.hooksPath=/dev/null",
	"core.editor=true",
	"sequence.editor=true",
	"core.askPass=",
	"core.sshCommand=ssh",
	"core.gitProxy=",
	"core.alternateRefsCommand=",
	"protocol.ext.allow=never",
	"credential.useHttpPath=false",
	"commit.gpgSign=false",
	"tag.gpgSign=false",
	"gpg.program=",
	"gpg.openpgp.program=",
	"gpg.ssh.program=",
	"gpg.x509.program=",
	"http.sslVerify=true",
	"http.followRedirects=initial",
	"transfer.fsckObjects=true",
	"fetch.fsckObjects=true",
	"core.protectHFS=true",
	"core.protectNTFS=true",
	"merge.default=",
	"diff.tool=",
	"merge.tool=",
}

// trapSubsections memetakan section config ber-subsection ke kunci yang
// wajib dioverride per nama yang ditemukan di config repo.
var trapSubsections = map[string][]string{
	"filter":     {"clean=", "smudge=", "process=", "required=false"},
	"diff":       {"command=", "textconv="},
	"merge":      {"driver=", "recursive="},
	"credential": {"helper="},
	"url":        {"insteadOf=", "pushInsteadOf="},
	"submodule":  {"update=none"},
	"difftool":   {"cmd="},
	"mergetool":  {"cmd="},
	"http":       {"proxy=", "extraHeader=", "sslVerify=true"},
}

var configSectionRe = regexp.MustCompile(`^\[([A-Za-z0-9.-]+)(?:[ \t]+"((?:[^"\\]|\\.)*)")?\]`)

// repoConfigFiles menemukan file config repo: .git/config (atau gitdir
// dari file .git), config.worktree, dan file yang dirujuk include.path /
// includeIf.*.path secara rekursif terbatas. File tak terbaca dilewati.
func repoConfigFiles(projectPath string) []string {
	gitPath := filepath.Join(projectPath, ".git")
	gitDir := gitPath
	if data, err := os.ReadFile(gitPath); err == nil {
		line := strings.TrimSpace(string(data))
		if strings.HasPrefix(line, "gitdir:") {
			dir := strings.TrimSpace(strings.TrimPrefix(line, "gitdir:"))
			if !filepath.IsAbs(dir) {
				dir = filepath.Join(projectPath, dir)
			}
			gitDir = filepath.Clean(dir)
		}
	}
	var files []string
	seen := map[string]bool{}
	var visit func(path string, depth int)
	visit = func(path string, depth int) {
		if depth > 5 || len(files) >= 32 {
			return
		}
		path = filepath.Clean(path)
		if seen[path] {
			return
		}
		seen[path] = true
		data, err := readConfigCapped(path)
		if err != nil {
			return
		}
		files = append(files, path)
		for _, inc := range configIncludes(data) {
			if strings.HasPrefix(inc, "~/") {
				if home, herr := os.UserHomeDir(); herr == nil {
					inc = filepath.Join(home, inc[2:])
				}
			}
			if !filepath.IsAbs(inc) {
				inc = filepath.Join(filepath.Dir(path), inc)
			}
			visit(inc, depth+1)
		}
	}
	visit(filepath.Join(gitDir, "config"), 0)
	visit(filepath.Join(gitDir, "config.worktree"), 0)
	// commondir (worktree terhubung): config bersama ada di sana.
	if data, err := os.ReadFile(filepath.Join(gitDir, "commondir")); err == nil {
		common := strings.TrimSpace(string(data))
		if common != "" {
			if !filepath.IsAbs(common) {
				common = filepath.Join(gitDir, common)
			}
			visit(filepath.Join(filepath.Clean(common), "config"), 0)
		}
	}
	return files
}

func readConfigCapped(path string) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data := make([]byte, 0, 64<<10)
	buf := make([]byte, 32<<10)
	for len(data) <= 1<<20 {
		n, rerr := f.Read(buf)
		data = append(data, buf[:n]...)
		if rerr != nil {
			break
		}
	}
	if len(data) > 1<<20 {
		data = data[:1<<20]
	}
	return data, nil
}

// configIncludes mengambil nilai include.path dan includeIf.*.path.
func configIncludes(data []byte) []string {
	var out []string
	section := ""
	for _, line := range strings.Split(string(data), "\n") {
		trimmed := strings.TrimSpace(line)
		if m := configSectionRe.FindStringSubmatch(trimmed); m != nil {
			section = strings.ToLower(m[1])
			continue
		}
		if section != "include" && !strings.HasPrefix(section, "includeif") {
			continue
		}
		key, value, ok := strings.Cut(trimmed, "=")
		if ok && strings.EqualFold(strings.TrimSpace(key), "path") {
			value = strings.Trim(strings.TrimSpace(value), "\"")
			if value != "" {
				out = append(out, value)
			}
		}
	}
	return out
}

// repoTrapOverrides mengenumerasi subsection berbahaya dari config repo
// dan membangun override -c per nama. Juga melaporkan apakah repo
// menanam credential.helper sendiri (section [credential] helper).
func repoTrapOverrides(projectPath string) (overrides []string, repoCredentialHelper bool) {
	names := map[string]map[string]bool{}
	for _, file := range repoConfigFiles(projectPath) {
		data, err := readConfigCapped(file)
		if err != nil {
			continue
		}
		section, subsection := "", ""
		for _, line := range strings.Split(string(data), "\n") {
			trimmed := strings.TrimSpace(line)
			if m := configSectionRe.FindStringSubmatch(trimmed); m != nil {
				section = strings.ToLower(m[1])
				subsection = strings.ReplaceAll(m[2], `\\"`, `"`)
				subsection = strings.ReplaceAll(subsection, `\\\\`, `\\`)
				if _, ok := trapSubsections[section]; ok && subsection != "" {
					if names[section] == nil {
						names[section] = map[string]bool{}
					}
					names[section][subsection] = true
				}
				continue
			}
			if section == "credential" && subsection == "" {
				if key, _, ok := strings.Cut(trimmed, "="); ok &&
					strings.EqualFold(strings.TrimSpace(key), "helper") {
					repoCredentialHelper = true
				}
			}
		}
	}
	sections := make([]string, 0, len(names))
	for section := range names {
		sections = append(sections, section)
	}
	sort.Strings(sections)
	for _, section := range sections {
		subs := make([]string, 0, len(names[section]))
		for sub := range names[section] {
			subs = append(subs, sub)
		}
		sort.Strings(subs)
		for _, sub := range subs {
			for _, kv := range trapSubsections[section] {
				overrides = append(overrides, section+"."+sub+"."+kv)
			}
		}
	}
	return overrides, repoCredentialHelper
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
	traps, repoCredentialHelper := repoTrapOverrides(projectPath)
	for _, kv := range traps {
		out = append(out, "-c", kv)
	}
	// credential.helper: kosongkan kecuali operasi jaringan yang sudah
	// wajib persetujuan DAN repo tidak menanam helper-nya sendiri
	// (helper global pengguna tetap bisa dipakai untuk push https).
	if len(args) == 0 || !networkOps[args[0]] || repoCredentialHelper {
		out = append(out, "-c", "credential.helper=")
	}
	return append(out, args...)
}

// NeedsApproval melaporkan apakah args git mengubah repo/jaringan.
// branch/remote bersifat fail-closed: hanya bentuk baca murni yang
// dikenal yang bebas persetujuan; membuat branch, mengubah upstream,
// remote update/show (jaringan), add/remove/set-url, dan bentuk tak
// dikenal semuanya wajib persetujuan.
func NeedsApproval(args []string) bool {
	if len(args) == 0 {
		return false
	}
	sub := args[0]
	if sub == "stash" && len(args) > 1 && (args[1] == "list" || args[1] == "show") {
		return false
	}
	if mutating[sub] {
		return true
	}
	switch sub {
	case "branch":
		return branchNeedsApproval(args[1:])
	case "remote":
		return remoteNeedsApproval(args[1:])
	}
	return false
}

// branchReadOnlyFlags adalah opsi branch yang hanya membaca daftar.
var branchReadOnlyFlags = map[string]bool{
	"-a": true, "--all": true, "-r": true, "--remotes": true,
	"-v": true, "-vv": true, "--verbose": true, "--list": true,
	"-l": true, "--show-current": true, "--no-color": true,
	"--color": true, "--color=always": true, "--color=never": true,
	"--color=auto": true, "--no-abbrev": true, "--abbrev": true,
	"--ignore-case": true, "-i": true,
}

func branchNeedsApproval(rest []string) bool {
	listMode := false
	for _, a := range rest {
		if a == "--list" || a == "-l" {
			listMode = true
			continue
		}
		if strings.HasPrefix(a, "--format=") || strings.HasPrefix(a, "--sort=") ||
			strings.HasPrefix(a, "--contains") || strings.HasPrefix(a, "--merged") ||
			strings.HasPrefix(a, "--no-merged") || strings.HasPrefix(a, "--points-at") ||
			strings.HasPrefix(a, "--abbrev=") || strings.HasPrefix(a, "--color=") {
			continue
		}
		if branchReadOnlyFlags[a] {
			continue
		}
		if strings.HasPrefix(a, "-") {
			return true // -d/-D/-m/-c/-f/-u/--track/--set-upstream-to/dll
		}
		// Argumen posisional: pola daftar hanya bila --list eksplisit;
		// selain itu `git branch <nama>` MEMBUAT branch.
		if !listMode {
			return true
		}
	}
	return false
}

func remoteNeedsApproval(rest []string) bool {
	if len(rest) == 0 {
		return false // daftar nama remote
	}
	switch rest[0] {
	case "-v", "--verbose":
		return len(rest) > 1
	case "get-url":
		return false
	default:
		// add/remove/rm/set-url/rename/prune/set-head/set-branches/
		// update/show (jaringan) dan bentuk tak dikenal: persetujuan.
		return true
	}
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
			a == "--ext-diff" || a == "--textconv" ||
			a == "--no-index" ||
			a == "--recurse-submodules" || strings.HasPrefix(a, "--recurse-submodules=") ||
			strings.HasPrefix(a, "--config-env") {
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
