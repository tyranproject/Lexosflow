package projectctx

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Regresi audit 2027-01-01 P0: alias symlink/hardlink ke file sensitif,
// daftar sensitif lengkap, pratinjau diff utuh.

func TestIsSensitiveDaftarLengkap(t *testing.T) {
	for _, rel := range []string{
		".envrc", ".npmrc", ".netrc", ".pypirc", "app.keystore",
		"release.jks", "kubeconfig", "deploy/kubeconfig-prod",
		".kube/config", ".aws/credentials", "prod.tfvars",
		"terraform.tfstate", ".docker/config.json", ".htpasswd",
		".pgpass", "service-account-prod.json", "config/api_key.txt",
		"access_token.json", ".azure/accessTokens.json",
		"vault.kdbx", "client.ovpn", "AuthKey_ABC.p8",
	} {
		if !IsSensitive(rel) {
			t.Errorf("IsSensitive(%q) harus true", rel)
		}
	}
	for _, rel := range []string{"main.go", "src/tokenizer.ts", "docs/environment.md", "keyboard.ts"} {
		if IsSensitive(rel) {
			t.Errorf("IsSensitive(%q) harus false", rel)
		}
	}
}

func TestSymlinkAliasSensitifButuhIzin(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, ".env"), []byte("TOKEN=rahasia-alias\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, ".env"), filepath.Join(root, "link.txt")); err != nil {
		t.Skip("symlink tidak bisa dibuat:", err)
	}
	content, err := ReadFile(root, "link.txt", false)
	if !errors.Is(err, ErrSensitive) || content != "" {
		t.Fatalf("alias symlink .env tanpa izin = %q, %v", content, err)
	}
	ti, err := InspectTarget(root, "link.txt")
	if err != nil || !ti.Sensitive || ti.ResolvedRel != ".env" || ti.SHA256 == "" {
		t.Fatalf("InspectTarget alias = %+v, %v", ti, err)
	}
	// Dengan izin terikat hash target yang disetujui: boleh.
	content, err = ReadFileApproved(root, "link.txt", ti.ResolvedRel, ti.SHA256)
	if err != nil || !strings.Contains(content, "rahasia-alias") {
		t.Fatalf("baca alias dengan izin terikat = %q, %v", content, err)
	}
	// Isi berubah setelah persetujuan: hash tidak cocok, ditolak.
	if err := os.WriteFile(filepath.Join(root, ".env"), []byte("TOKEN=diganti\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadFileApproved(root, "link.txt", ti.ResolvedRel, ti.SHA256); err == nil {
		t.Fatal("baca setelah isi berubah sejak persetujuan harus ditolak (TOCTOU)")
	}
	// Search tidak membocorkan isi lewat alias.
	hits, err := SearchText(root, "diganti")
	if err != nil {
		t.Fatal(err)
	}
	if len(hits) != 0 {
		t.Fatalf("search membocorkan alias sensitif: %+v", hits)
	}
}

func TestHardlinkAliasSensitifButuhIzin(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, ".env"), []byte("TOKEN=rahasia-hardlink\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(filepath.Join(root, ".env"), filepath.Join(root, "biasa.txt")); err != nil {
		t.Skip("hardlink tidak bisa dibuat:", err)
	}
	content, err := ReadFile(root, "biasa.txt", false)
	if !errors.Is(err, ErrSensitive) || content != "" {
		t.Fatalf("alias hardlink .env tanpa izin = %q, %v", content, err)
	}
	ti, err := InspectTarget(root, "biasa.txt")
	if err != nil || !ti.Sensitive || !ti.Hardlinked {
		t.Fatalf("InspectTarget hardlink = %+v, %v", ti, err)
	}
	hits, err := SearchText(root, "rahasia-hardlink")
	if err != nil || len(hits) != 0 {
		t.Fatalf("search membocorkan hardlink sensitif: %+v, %v", hits, err)
	}
	// Menulis lewat hardlink ditolak mutlak.
	if _, err := PlanWrite(root, "biasa.txt", "timpa\n"); !errors.Is(err, ErrSensitive) {
		t.Fatalf("PlanWrite hardlink harus ErrSensitive, dapat %v", err)
	}
}

func TestTulisLewatFolderSymlinkSensitifDitolak(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".ssh"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, ".ssh"), filepath.Join(root, "tautan")); err != nil {
		t.Skip("symlink tidak bisa dibuat:", err)
	}
	if _, err := PlanWrite(root, "tautan/config", "x\n"); !errors.Is(err, ErrSensitive) {
		t.Fatalf("tulis ke .ssh lewat symlink harus ErrSensitive, dapat %v", err)
	}
	if _, err := ListFilesAt(root, "tautan"); !errors.Is(err, ErrSensitive) {
		t.Fatalf("daftar .ssh lewat symlink harus ErrSensitive, dapat %v", err)
	}
}

func TestDiffPratinjauUtuhDanHash(t *testing.T) {
	root := t.TempDir()
	var sb strings.Builder
	for i := 0; i < 3000; i++ {
		fmt.Fprintf(&sb, "baris %d\n", i)
	}
	plan, err := PlanWrite(root, "besar.txt", sb.String())
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(plan.Diff, "diff dipotong") {
		t.Fatal("diff pratinjau tidak boleh dipotong")
	}
	if !strings.Contains(plan.Diff, "+baris 2999") {
		t.Fatal("diff utuh harus memuat baris terakhir")
	}
	if plan.NewSHA256 == "" || plan.BaseSHA256 == "" || plan.NewBytes != sb.Len() {
		t.Fatalf("hash/ukuran rencana tidak lengkap: %+v", plan)
	}
}
