package chat

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"lexosflow/internal/secret"
)

// TestProviderKeyPerProfileHeader membuktikan alur v2.3.0: dua profil
// dengan key berbeda mengirim header Authorization masing-masing.
// Profil tanpa key sendiri TIDAK menerima key legacy (hanya profil
// asal migrasi yang boleh); ke server lokal ia jalan tanpa header auth.
func TestProviderKeyPerProfileHeader(t *testing.T) {
	store, err := secret.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Set(secret.LegacyProviderName, "sk-legacy"); err != nil {
		t.Fatal(err)
	}
	if err := store.Set("provider:p-a", "sk-aaa"); err != nil {
		t.Fatal(err)
	}
	if err := store.Set("provider:p-b", "sk-bbb"); err != nil {
		t.Fatal(err)
	}

	var gotAuth []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = append(gotAuth, r.Header.Get("Authorization"))
		switch r.URL.Path {
		case "/v1/chat/completions":
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n")
		case "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprint(w, `{"data":[{"id":"model-a"}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := NewClient()
	complete := func(providerID string) {
		t.Helper()
		// Sama seperti app.go: key dipilih dari secret store per profil.
		key, err := store.ProviderKey(providerID)
		if err != nil {
			t.Fatal(err)
		}
		answer, err := c.Complete(context.Background(), Request{
			ID: "1", BaseURL: srv.URL + "/v1", Model: "model-a",
			ProviderID: providerID,
			Messages:   []Message{{Role: "user", Content: "hai"}},
		}, key, nil)
		if err != nil || answer != "ok" {
			t.Fatalf("Complete(%s) = %q, %v", providerID, answer, err)
		}
	}
	complete("p-a")
	complete("p-b")
	complete("p-tanpa-key") // tanpa key: legacy tidak diberikan
	complete("")            // tanpa profil: legacy tidak diberikan

	want := []string{"Bearer sk-aaa", "Bearer sk-bbb", "", ""}
	if len(gotAuth) != len(want) {
		t.Fatalf("header terkirim = %v, mau %v", gotAuth, want)
	}
	for i := range want {
		if gotAuth[i] != want[i] {
			t.Fatalf("header[%d] = %q, mau %q (semua: %v)", i, gotAuth[i], want[i], gotAuth)
		}
	}

	// ListModels/TestConnection memakai key profil yang sama.
	key, err := store.ProviderKey("p-b")
	if err != nil {
		t.Fatal(err)
	}
	if res := c.ListModels(context.Background(), srv.URL+"/v1", key); !res.OK {
		t.Fatalf("ListModels = %+v", res)
	}
	if last := gotAuth[len(gotAuth)-1]; last != "Bearer sk-bbb" {
		t.Fatalf("ListModels header = %q", last)
	}
}

// TestRequestProviderIDJSON memastikan field providerId terbaca dari reqJSON
// frontend (ChatComplete & GenerateImage).
func TestRequestProviderIDJSON(t *testing.T) {
	var req Request
	if err := json.Unmarshal([]byte(
		`{"id":"1","baseURL":"https://x/v1","model":"m","providerId":"p-a","messages":[{"role":"user","content":"hai"}]}`),
		&req); err != nil {
		t.Fatal(err)
	}
	if req.ProviderID != "p-a" {
		t.Fatalf("Request.ProviderID = %q", req.ProviderID)
	}
	var img ImageRequest
	if err := json.Unmarshal([]byte(
		`{"baseURL":"https://x/v1","model":"m","prompt":"kucing","providerId":"p-b"}`),
		&img); err != nil {
		t.Fatal(err)
	}
	if img.ProviderID != "p-b" {
		t.Fatalf("ImageRequest.ProviderID = %q", img.ProviderID)
	}
}
