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
