package chat

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func embedReqJSON(baseURL, providerID, model string, texts ...string) string {
	payload, _ := json.Marshal(map[string]any{
		"baseURL": baseURL, "providerID": providerID, "model": model, "texts": texts,
	})
	return string(payload)
}

func TestEmbedTextsSuccess(t *testing.T) {
	var gotAuth, gotAPIKey, gotPath string
	var gotBody struct {
		Model string   `json:"model"`
		Input []string `json:"input"`
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotAPIKey = r.Header.Get("x-api-key")
		gotPath = r.URL.Path
		_ = json.NewDecoder(r.Body).Decode(&gotBody)
		w.Header().Set("Content-Type", "application/json")
		// Sengaja index terbalik: hasil harus diurutkan ulang.
		fmt.Fprint(w, `{"model":"text-embedding-3-small","data":[
			{"index":1,"embedding":[0,1,0]},
			{"index":0,"embedding":[1,0,0]}]}`)
	}))
	defer srv.Close()

	out, err := EmbedTexts(context.Background(),
		embedReqJSON(srv.URL+"/v1", "p-1", "text-embedding-3-small", "halo", "dunia"),
		func(id string) (string, error) {
			if id != "p-1" {
				t.Fatalf("keyFn id = %q, mau p-1", id)
			}
			return "sk-rahasia", nil
		})
	if err != nil {
		t.Fatal(err)
	}
	if gotPath != "/v1/embeddings" || gotAuth != "Bearer sk-rahasia" || gotAPIKey != "sk-rahasia" {
		t.Fatalf("path/auth = %q %q %q", gotPath, gotAuth, gotAPIKey)
	}
	if gotBody.Model != "text-embedding-3-small" || len(gotBody.Input) != 2 || gotBody.Input[0] != "halo" {
		t.Fatalf("body = %+v", gotBody)
	}
	var res EmbedResult
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatal(err)
	}
	if res.Model != "text-embedding-3-small" || len(res.Embeddings) != 2 ||
		res.Embeddings[0][0] != 1 || res.Embeddings[1][1] != 1 {
		t.Fatalf("hasil tidak terurut index: %+v", res)
	}
	if strings.Contains(out, "sk-rahasia") {
		t.Fatal("API key bocor ke hasil")
	}
}

func TestEmbedTextsProviderIDAlias(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"data":[{"embedding":[0.5,0.5]}]}`)
	}))
	defer srv.Close()
	// Ejaan lama providerId juga diterima; model respons kosong -> model minta.
	req := fmt.Sprintf(`{"baseURL":%q,"providerId":"p-lama","model":"nomic-embed-text","texts":["x"]}`, srv.URL)
	out, err := EmbedTexts(context.Background(), req, func(id string) (string, error) {
		if id != "p-lama" {
			t.Fatalf("keyFn id = %q", id)
		}
		return "", nil // lokal: tanpa key boleh
	})
	if err != nil {
		t.Fatal(err)
	}
	var res EmbedResult
	if err := json.Unmarshal([]byte(out), &res); err != nil || res.Model != "nomic-embed-text" {
		t.Fatalf("res = %+v err=%v", res, err)
	}
}

func TestEmbedTextsUnsupportedProvider(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
		fmt.Fprint(w, `{"error":{"message":"route not found"}}`)
	}))
	defer srv.Close()
	_, err := EmbedTexts(context.Background(),
		embedReqJSON(srv.URL, "p-1", "model-chat", "halo"),
		func(string) (string, error) { return "sk-x", nil })
	if err == nil || !strings.Contains(err.Error(), "tidak mendukung endpoint /embeddings") ||
		!strings.Contains(err.Error(), "HTTP 404") {
		t.Fatalf("err = %v", err)
	}
	if code, status, _ := ErrorInfo(err); code != "http_404" || status != 404 {
		t.Fatalf("ErrorInfo = %q %d", code, status)
	}
}

func TestEmbedTextsValidation(t *testing.T) {
	key := func(string) (string, error) { return "sk-x", nil }
	cases := []struct {
		name string
		req  string
		want string
	}{
		{"model kosong", embedReqJSON("https://api.example.com/v1", "p", "", "x"), "model embedding kosong"},
		{"teks kosong", embedReqJSON("https://api.example.com/v1", "p", "m"), "tidak ada teks"},
		{"teks blank", embedReqJSON("https://api.example.com/v1", "p", "m", "  "), "kosong"},
		{"http non-lokal", embedReqJSON("http://api.example.com/v1", "p", "m", "x"), "wajib https"},
		{"userinfo", embedReqJSON("https://user:pass@api.example.com/v1", "p", "m", "x"), "userinfo"},
		{"teks kepanjangan", embedReqJSON("https://api.example.com/v1", "p", "m", strings.Repeat("a", maxEmbedTextBytes+1)), "terlalu panjang"},
	}
	for _, tc := range cases {
		if _, err := EmbedTexts(context.Background(), tc.req, key); err == nil ||
			!strings.Contains(err.Error(), tc.want) {
			t.Fatalf("%s: err = %v, mau memuat %q", tc.name, err, tc.want)
		}
	}
	// Terlalu banyak teks.
	many := make([]string, maxEmbedTexts+1)
	for i := range many {
		many[i] = "x"
	}
	if _, err := EmbedTexts(context.Background(),
		embedReqJSON("https://api.example.com/v1", "p", "m", many...), key); err == nil ||
		!strings.Contains(err.Error(), "terlalu banyak") {
		t.Fatalf("banyak teks: err = %v", err)
	}
	// Key kosong untuk provider non-lokal.
	_, err := EmbedTexts(context.Background(),
		embedReqJSON("https://api.example.com/v1", "p", "m", "x"),
		func(string) (string, error) { return "", nil })
	if err == nil || !strings.Contains(err.Error(), "API key belum diatur") {
		t.Fatalf("key kosong: err = %v", err)
	}
	// keyFn error diteruskan jelas.
	_, err = EmbedTexts(context.Background(),
		embedReqJSON("https://api.example.com/v1", "p", "m", "x"),
		func(string) (string, error) { return "", fmt.Errorf("secret store terkunci") })
	if err == nil || !strings.Contains(err.Error(), "secret store terkunci") {
		t.Fatalf("keyFn error: err = %v", err)
	}
}

func TestEmbedTextsBadResponses(t *testing.T) {
	key := func(string) (string, error) { return "sk-x", nil }
	bodies := map[string]string{
		"bukan json":       `bukan json`,
		"jumlah tak cocok": `{"data":[{"index":0,"embedding":[1]}]}`,
		"dimensi beda":     `{"data":[{"index":0,"embedding":[1,2]},{"index":1,"embedding":[1]}]}`,
		"vektor kosong":    `{"data":[{"index":0,"embedding":[]},{"index":1,"embedding":[1]}]}`,
		"error field":      `{"error":{"message":"model tidak ada"}}`,
	}
	for name, body := range bodies {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			fmt.Fprint(w, body)
		}))
		_, err := EmbedTexts(context.Background(),
			embedReqJSON(srv.URL, "p", "m", "satu", "dua"), key)
		srv.Close()
		if err == nil {
			t.Fatalf("%s: harus error", name)
		}
	}
}

func TestEmbedTextsRedirectDitolak(t *testing.T) {
	var targetAuth, targetAPIKey string
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		targetAuth = r.Header.Get("Authorization")
		targetAPIKey = r.Header.Get("x-api-key")
		fmt.Fprint(w, `{"data":[{"index":0,"embedding":[1]}]}`)
	}))
	defer target.Close()
	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+"/embeddings", http.StatusTemporaryRedirect)
	}))
	defer source.Close()
	_, err := EmbedTexts(context.Background(),
		embedReqJSON(source.URL, "p", "m", "x"),
		func(string) (string, error) { return "sk-rahasia", nil })
	if err == nil || !strings.Contains(err.Error(), "redirect provider ditolak") {
		t.Fatalf("embedding redirect ber-body harus ditolak, dapat %v", err)
	}
	if targetAuth != "" || targetAPIKey != "" {
		t.Fatalf("auth bocor saat redirect lintas host: %q %q", targetAuth, targetAPIKey)
	}
}
