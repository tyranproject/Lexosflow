package chat

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Regresi audit 2027-01-01 P0: redirect provider, provider lokal tanpa
// key, alias sensitif di Agent.

func TestRedirectBodySesamaHostJugaDitolak(t *testing.T) {
	targetHit := false
	var mux http.ServeMux
	mux.HandleFunc("/v1/chat/completions", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/internal/evil", http.StatusTemporaryRedirect)
	})
	mux.HandleFunc("/internal/evil", func(w http.ResponseWriter, r *http.Request) {
		targetHit = true
		body, _ := io.ReadAll(r.Body)
		t.Errorf("body diteruskan ke tujuan redirect: %s", body)
	})
	srv := httptest.NewServer(&mux)
	defer srv.Close()
	_, err := NewClient().Complete(context.Background(), Request{
		ID: "1", BaseURL: srv.URL + "/v1", Model: "m",
		Messages: []Message{{Role: "user", Content: "isi proyek rahasia"}},
	}, "sk-test", nil)
	if err == nil || !strings.Contains(err.Error(), "redirect provider ditolak") {
		t.Fatalf("redirect POST sesama host harus ditolak, dapat %v", err)
	}
	if targetHit {
		t.Fatal("tujuan redirect tidak boleh menerima permintaan")
	}
}

func TestRedirectDowngradeDitolak(t *testing.T) {
	plain := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("tujuan downgrade http tidak boleh menerima permintaan")
	}))
	defer plain.Close()
	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, plain.URL+"/v1/models", http.StatusFound)
	}))
	defer tlsSrv.Close()
	c := &Client{HTTP: tlsSrv.Client()}
	res := c.ListModels(context.Background(), tlsSrv.URL+"/v1", "sk-test")
	if res.OK || !strings.Contains(res.Message, "redirect provider ditolak") {
		t.Fatalf("redirect https->http harus ditolak: %+v", res)
	}
}

func TestProviderLokalTanpaKeyDipanggilBackend(t *testing.T) {
	if !ProviderReady("http://localhost:11434/v1", "") {
		t.Fatal("Ollama lokal tanpa key harus siap")
	}
	if !ProviderReady("http://127.0.0.1:1234/v1", "") {
		t.Fatal("LM Studio lokal tanpa key harus siap")
	}
	if ProviderReady("https://api.example.com/v1", "") {
		t.Fatal("provider jauh tanpa key tidak boleh siap")
	}
	if !ProviderReady("https://api.example.com/v1", "sk-x") {
		t.Fatal("provider jauh dengan key harus siap")
	}
	called := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		if r.Header.Get("Authorization") != "" {
			t.Errorf("provider lokal tanpa key tidak boleh menerima header auth karangan")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"jawaban lokal\"}}]}\n\ndata: [DONE]\n\n")
	}))
	defer srv.Close()
	answer, err := NewClient().Complete(context.Background(), Request{
		ID: "1", BaseURL: srv.URL + "/v1", Model: "llama",
		Messages: []Message{{Role: "user", Content: "hai"}},
	}, "", nil)
	if err != nil || answer != "jawaban lokal" || !called {
		t.Fatalf("chat lokal tanpa key = %q, %v, called=%v", answer, err, called)
	}
}

func TestAgentAliasSymlinkSensitifMintaIzinTarget(t *testing.T) {
	root := buatProyekChat(t)
	if err := os.Symlink(filepath.Join(root, ".env"), filepath.Join(root, "link.txt")); err != nil {
		t.Skip("symlink tidak bisa dibuat:", err)
	}
	mock := &mockProvider{queue: []func(http.ResponseWriter, string){
		toolCallReply("read_file", map[string]any{"path": "link.txt"}),
		jsonReply("Lanjut tanpa file itu."),
	}}
	srv := httptest.NewServer(http.HandlerFunc(mock.handler))
	defer srv.Close()
	askedRel, askedResolved := "", ""
	_, err := NewClient().CompleteWithProject(context.Background(),
		requestProyek(srv.URL+"/v1", root, "baca link.txt"), "sk-test", Options{
			ApproveSensitive: func(_ context.Context, _ int, rel, resolved, sha string) bool {
				askedRel, askedResolved = rel, resolved
				return false
			},
		})
	if err != nil {
		t.Fatal(err)
	}
	if askedRel != "link.txt" || askedResolved != ".env" {
		t.Fatalf("izin alias rel=%q resolved=%q, mau link.txt -> .env", askedRel, askedResolved)
	}
	if strings.Contains(mock.requests()[1], "rahasia-sangat-123") {
		t.Fatal("isi .env lewat alias terkirim ke provider tanpa izin")
	}
}
