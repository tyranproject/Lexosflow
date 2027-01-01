package chat

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCompleteSSEAndTestConnection(t *testing.T) {
	var gotAuth, gotXKey string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotXKey = r.Header.Get("x-api-key")
		switch r.URL.Path {
		case "/v1/chat/completions":
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"Halo\"}}]}\n\n")
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\" dunia\"}}]}\n\n")
			fmt.Fprint(w, "data: [DONE]\n\n")
		case "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprint(w, `{"data":[{"id":"model-a"},{"id":"model-b"}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := NewClient()
	var chunks []string
	answer, err := c.Complete(context.Background(), Request{
		ID: "1", BaseURL: srv.URL + "/v1", Model: "model-a",
		Messages: []Message{{Role: "user", Content: "hai"}},
	}, "sk-test", func(chunk string) { chunks = append(chunks, chunk) })
	if err != nil {
		t.Fatal(err)
	}
	if answer != "Halo dunia" || len(chunks) != 2 {
		t.Fatalf("answer=%q chunks=%v", answer, chunks)
	}
	if gotAuth != "Bearer sk-test" {
		t.Fatalf("Authorization = %q", gotAuth)
	}

	if gotXKey != "sk-test" {
		t.Fatalf("x-api-key = %q", gotXKey)
	}

	res := c.TestConnection(context.Background(), srv.URL+"/v1", "model-a", "sk-test")
	if !res.OK || len(res.Models) != 2 {
		t.Fatalf("TestConnection = %+v", res)
	}
	res = c.TestConnection(context.Background(), srv.URL+"/v1", "model-zzz", "")
	if !res.OK || !strings.Contains(res.Message, "tidak ada") {
		t.Fatalf("TestConnection model hilang = %+v", res)
	}
}

func TestCompleteWithoutKeyAndBadInput(t *testing.T) {
	c := NewClient()
	_, err := c.Complete(context.Background(), Request{
		BaseURL: "https://example.com/v1", Model: "m",
		Messages: []Message{{Role: "user", Content: "hai"}},
	}, "", nil)
	if err == nil || !strings.Contains(err.Error(), "API key belum diatur") {
		t.Fatalf("tanpa key harus error jelas, dapat: %v", err)
	}
	if _, err := c.Complete(context.Background(), Request{BaseURL: "ftp://x", Model: "m",
		Messages: []Message{{Role: "user", Content: "hai"}}}, "k", nil); err == nil {
		t.Fatal("baseURL bukan http/https harus ditolak")
	}
	if res := c.TestConnection(context.Background(), "", "m", ""); res.OK {
		t.Fatal("baseURL kosong harus ok=false")
	}
	res := c.TestConnection(context.Background(), "https://api.example.com/v1", "m", "")
	if res.OK || !strings.Contains(res.Message, "belum tersimpan") {
		t.Fatalf("tanpa key ke provider jauh harus pesan jelas, dapat: %+v", res)
	}
}

func TestParseSSESkipsBrokenLines(t *testing.T) {
	stream := ": komentar\n" +
		"data: bukan-json\n" +
		"data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n" +
		"data: [DONE]\n"
	got, err := ParseSSE(strings.NewReader(stream), nil)
	if err != nil || got != "ok" {
		t.Fatalf("ParseSSE = %q, %v", got, err)
	}
}

func TestListModelsParsingUrutDedupe(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/models" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer sk-uji" || r.Header.Get("x-api-key") != "sk-uji" {
			t.Errorf("header auth ListModels tidak lengkap: %v", r.Header)
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"data":[{"id":"model-b"},{"id":"model-a"},{"id":"model-b"},{"id":""}]}`)
	}))
	defer srv.Close()
	res := NewClient().ListModels(context.Background(), srv.URL+"/v1", "sk-uji")
	if !res.OK || len(res.Models) != 2 || res.Models[0] != "model-a" || res.Models[1] != "model-b" {
		t.Fatalf("ListModels = %+v", res)
	}
}

func TestListModelsErrorProvider(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		fmt.Fprint(w, `{"error":"key salah"}`)
	}))
	defer srv.Close()
	res := NewClient().ListModels(context.Background(), srv.URL+"/v1", "sk-uji")
	if res.OK || res.Models == nil || len(res.Models) != 0 {
		t.Fatalf("ListModels error harus ok=false models=[]: %+v", res)
	}
	if !strings.Contains(res.Message, "401") {
		t.Fatalf("pesan harus menyebut HTTP 401: %q", res.Message)
	}
	// Respons bukan JSON model dikenali.
	srv2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `bukan json`)
	}))
	defer srv2.Close()
	res = NewClient().ListModels(context.Background(), srv2.URL, "sk-uji")
	if res.OK || !strings.Contains(res.Message, "manual") {
		t.Fatalf("ListModels respons rusak = %+v", res)
	}
}

func TestValidateBaseURLHTTPSDanUserinfo(t *testing.T) {
	c := NewClient()
	for _, bad := range []string{
		"http://api.example.com/v1",         // http ke host jauh
		"https://user:pass@api.example.com", // userinfo
		"https://api.example.com/v1?x=1",    // query
		"ftp://api.example.com",             // skema lain
		"",                                  // kosong
	} {
		if res := c.ListModels(context.Background(), bad, "sk-uji"); res.OK {
			t.Fatalf("baseURL %q harus ditolak: %+v", bad, res)
		}
	}
	for _, okURL := range []string{
		"http://localhost:11434/v1",
		"http://127.0.0.1:11434/v1",
		"http://[::1]:11434/v1",
		"https://api.example.com/v1",
	} {
		if _, err := validateBaseURL(okURL); err != nil {
			t.Fatalf("baseURL %q harus diterima: %v", okURL, err)
		}
	}
}

func TestRedirectLintasHostDitolak(t *testing.T) {
	var gotAuth, gotXKey string
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotXKey = r.Header.Get("x-api-key")
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"data":[{"id":"model-a"}]}`)
	}))
	defer target.Close()
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+"/v1/models", http.StatusFound)
	}))
	defer origin.Close()
	res := NewClient().ListModels(context.Background(), origin.URL+"/v1", "sk-rahasia")
	if res.OK || !strings.Contains(res.Message, "redirect provider ditolak") {
		t.Fatalf("ListModels redirect lintas host harus ditolak: %+v", res)
	}
	if gotAuth != "" || gotXKey != "" {
		t.Fatalf("header auth bocor ke host redirect: Authorization=%q x-api-key=%q", gotAuth, gotXKey)
	}
}

func TestCompleteBatasPesanDanTemperature(t *testing.T) {
	c := NewClient()
	base := Request{BaseURL: "https://api.example.com/v1", Model: "m",
		Messages: []Message{{Role: "user", Content: "hai"}}}
	hot := 3.0
	req := base
	req.Temperature = &hot
	if _, err := c.Complete(context.Background(), req, "k", nil); err == nil ||
		!strings.Contains(err.Error(), "temperature") {
		t.Fatalf("temperature 3 harus ditolak: %v", err)
	}
	req = base
	req.Messages = []Message{{Role: "user", Content: strings.Repeat("a", maxMessageBytes+1)}}
	if _, err := c.Complete(context.Background(), req, "k", nil); err == nil ||
		!strings.Contains(err.Error(), "terlalu besar") {
		t.Fatalf("pesan >1MB harus ditolak: %v", err)
	}
	req = base
	req.Messages = make([]Message, maxMessages+1)
	for i := range req.Messages {
		req.Messages[i] = Message{Role: "user", Content: "x"}
	}
	if _, err := c.Complete(context.Background(), req, "k", nil); err == nil ||
		!strings.Contains(err.Error(), "terlalu banyak") {
		t.Fatalf("pesan >%d harus ditolak: %v", maxMessages, err)
	}
}

func TestCompleteDibatalkanContext(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-r.Context().Done() // provider lambat; hanya berhenti bila dibatalkan
	}))
	defer srv.Close()
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		// Batalkan segera setelah permintaan berjalan.
		cancel()
	}()
	_, err := NewClient().Complete(ctx, Request{
		BaseURL: srv.URL + "/v1", Model: "m",
		Messages: []Message{{Role: "user", Content: "hai"}},
	}, "k", nil)
	if err == nil || !strings.Contains(err.Error(), "dibatalkan") {
		t.Fatalf("chat dibatalkan harus error jelas: %v", err)
	}
}
