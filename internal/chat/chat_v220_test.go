package chat

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// pngDataURI adalah data URI PNG 1x1 valid untuk tes gambar lampiran.
func pngDataURI() string {
	return "data:image/png;base64," +
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII="
}

func readBodyJSON(t *testing.T, r *http.Request) map[string]any {
	t.Helper()
	data, err := io.ReadAll(r.Body)
	if err != nil {
		t.Errorf("baca body: %v", err)
		return nil
	}
	var body map[string]any
	if err := json.Unmarshal(data, &body); err != nil {
		t.Errorf("body bukan JSON: %v (%s)", err, data)
		return nil
	}
	return body
}

func TestCompleteEffortTerkirimSebagaiReasoningEffort(t *testing.T) {
	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotBody = readBodyJSON(t, r)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n")
	}))
	defer srv.Close()

	answer, note, err := NewClient().CompleteDetailed(context.Background(), Request{
		ID: "1", BaseURL: srv.URL + "/v1", Model: "model-a", Effort: "high",
		Messages: []Message{{Role: "user", Content: "hai"}},
	}, "sk-test", nil)
	if err != nil {
		t.Fatal(err)
	}
	if answer != "ok" || note != "" {
		t.Fatalf("answer=%q note=%q", answer, note)
	}
	if gotBody["reasoning_effort"] != "high" {
		t.Fatalf("reasoning_effort tidak terkirim: %v", gotBody)
	}

	// Tanpa effort, field tidak boleh ada sama sekali.
	_, _, err = NewClient().CompleteDetailed(context.Background(), Request{
		ID: "2", BaseURL: srv.URL + "/v1", Model: "model-a",
		Messages: []Message{{Role: "user", Content: "hai"}},
	}, "sk-test", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, exists := gotBody["reasoning_effort"]; exists {
		t.Fatalf("reasoning_effort terkirim padahal effort kosong: %v", gotBody)
	}
}

func TestCompleteRetryTanpaEffortSaat400Parameter(t *testing.T) {
	var bodies []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bodies = append(bodies, readBodyJSON(t, r))
		if len(bodies) == 1 {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			fmt.Fprint(w, `{"error":{"message":"Unsupported parameter: 'reasoning_effort' is not supported with this model."}}`)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"jawaban\"}}]}\n\ndata: [DONE]\n\n")
	}))
	defer srv.Close()

	var chunks []string
	answer, note, err := NewClient().CompleteDetailed(context.Background(), Request{
		ID: "1", BaseURL: srv.URL + "/v1", Model: "model-a", Effort: "medium",
		Messages: []Message{{Role: "user", Content: "hai"}},
	}, "sk-test", func(chunk string) { chunks = append(chunks, chunk) })
	if err != nil {
		t.Fatal(err)
	}
	if answer != "jawaban" || len(chunks) != 1 {
		t.Fatalf("answer=%q chunks=%v", answer, chunks)
	}
	if !strings.Contains(note, "reasoning_effort") {
		t.Fatalf("note retry harus menyebut reasoning_effort: %q", note)
	}
	if len(bodies) != 2 {
		t.Fatalf("harus tepat 2 permintaan (awal + 1 retry), dapat %d", len(bodies))
	}
	if bodies[0]["reasoning_effort"] != "medium" {
		t.Fatalf("permintaan pertama harus memuat reasoning_effort: %v", bodies[0])
	}
	if _, exists := bodies[1]["reasoning_effort"]; exists {
		t.Fatalf("retry tidak boleh memuat reasoning_effort: %v", bodies[1])
	}
}

func TestComplete400BukanParameterTidakRetry(t *testing.T) {
	calls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.WriteHeader(http.StatusBadRequest)
		fmt.Fprint(w, `{"error":{"message":"model tidak ditemukan"}}`)
	}))
	defer srv.Close()

	_, note, err := NewClient().CompleteDetailed(context.Background(), Request{
		ID: "1", BaseURL: srv.URL + "/v1", Model: "model-a", Effort: "low",
		Messages: []Message{{Role: "user", Content: "hai"}},
	}, "sk-test", nil)
	if err == nil || !strings.Contains(err.Error(), "400") {
		t.Fatalf("400 bukan parameter harus error apa adanya: %v", err)
	}
	if calls != 1 || note != "" {
		t.Fatalf("tidak boleh retry: calls=%d note=%q", calls, note)
	}
}

func TestCompleteImagesJadiContentPartsUserTerakhir(t *testing.T) {
	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotBody = readBodyJSON(t, r)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"terlihat\"}}]}\n\ndata: [DONE]\n\n")
	}))
	defer srv.Close()

	img := pngDataURI()
	answer, err := NewClient().Complete(context.Background(), Request{
		ID: "1", BaseURL: srv.URL + "/v1", Model: "model-vision",
		Messages: []Message{
			{Role: "system", Content: "kamu asisten"},
			{Role: "user", Content: "pesan lama"},
			{Role: "assistant", Content: "siap"},
			{Role: "user", Content: "gambar apa ini?"},
		},
		Images: []string{img, img},
	}, "sk-test", nil)
	if err != nil {
		t.Fatal(err)
	}
	if answer != "terlihat" {
		t.Fatalf("answer=%q", answer)
	}
	messages, ok := gotBody["messages"].([]any)
	if !ok || len(messages) != 4 {
		t.Fatalf("messages tidak sesuai: %v", gotBody["messages"])
	}
	// Pesan selain user terakhir tetap content string.
	for i := 0; i < 3; i++ {
		msg := messages[i].(map[string]any)
		if _, isString := msg["content"].(string); !isString {
			t.Fatalf("pesan ke-%d content harus string: %v", i, msg)
		}
	}
	last := messages[3].(map[string]any)
	if last["role"] != "user" {
		t.Fatalf("pesan terakhir role=%v", last["role"])
	}
	parts, ok := last["content"].([]any)
	if !ok || len(parts) != 3 {
		t.Fatalf("content parts harus [text, image_url, image_url]: %v", last["content"])
	}
	textPart := parts[0].(map[string]any)
	if textPart["type"] != "text" || textPart["text"] != "gambar apa ini?" {
		t.Fatalf("part teks salah: %v", textPart)
	}
	for i := 1; i < 3; i++ {
		part := parts[i].(map[string]any)
		if part["type"] != "image_url" {
			t.Fatalf("part ke-%d type=%v", i, part["type"])
		}
		imageURL := part["image_url"].(map[string]any)
		if imageURL["url"] != img {
			t.Fatalf("part ke-%d image_url.url tidak sama dengan data URI", i)
		}
	}
}

func TestCompleteValidasiEffortDanImages(t *testing.T) {
	c := NewClient()
	base := Request{BaseURL: "https://api.example.com/v1", Model: "m",
		Messages: []Message{{Role: "user", Content: "hai"}}}
	img := pngDataURI()

	req := base
	req.Effort = "turbo"
	if _, err := c.Complete(context.Background(), req, "k", nil); err == nil ||
		!strings.Contains(err.Error(), "effort tidak valid") {
		t.Fatalf("effort turbo harus ditolak: %v", err)
	}

	req = base
	req.Images = []string{img, img, img, img, img}
	if _, err := c.Complete(context.Background(), req, "k", nil); err == nil ||
		!strings.Contains(err.Error(), "maks 4") {
		t.Fatalf("5 gambar harus ditolak: %v", err)
	}

	for _, bad := range []string{
		"https://example.com/gambar.png",                      // bukan data URI
		"data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",          // format tidak diizinkan
		"data:image/png;base64,bukan!!base64",                 // base64 rusak
		"data:image/png;base64,",                              // kosong
		"data:image/png;base64," + strings.Repeat("A", 5<<20), // > ~5 MB
	} {
		req = base
		req.Images = []string{bad}
		if _, err := c.Complete(context.Background(), req, "k", nil); err == nil ||
			!strings.Contains(err.Error(), "gambar lampiran") {
			t.Fatalf("gambar %q... harus ditolak dengan pesan jelas: %v", bad[:24], err)
		}
	}

	req = base
	req.Messages = []Message{{Role: "system", Content: "sistem saja"}}
	req.Images = []string{img}
	if _, err := c.Complete(context.Background(), req, "k", nil); err == nil ||
		!strings.Contains(err.Error(), "pesan user") {
		t.Fatalf("gambar tanpa pesan user harus ditolak: %v", err)
	}
}

func TestGenerateImageB64DanURL(t *testing.T) {
	pngB64 := base64.StdEncoding.EncodeToString([]byte("isi-png-tiruan"))
	var gotPath, gotAuth, gotXKey string
	var gotBody map[string]any
	mode := "b64"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		gotXKey = r.Header.Get("x-api-key")
		gotBody = readBodyJSON(t, r)
		w.Header().Set("Content-Type", "application/json")
		if mode == "b64" {
			fmt.Fprintf(w, `{"data":[{"b64_json":%q}]}`, pngB64)
		} else {
			fmt.Fprint(w, `{"data":[{"url":"https://cdn.example.com/hasil.png"}]}`)
		}
	}))
	defer srv.Close()

	res := NewClient().GenerateImage(context.Background(), ImageRequest{
		BaseURL: srv.URL + "/v1", Model: "model-gambar", Prompt: "kucing oranye",
	}, "sk-test")
	if !res.OK || res.Image != "data:image/png;base64,"+pngB64 {
		t.Fatalf("GenerateImage b64 = %+v", res)
	}
	if gotPath != "/v1/images/generations" {
		t.Fatalf("path = %q", gotPath)
	}
	if gotAuth != "Bearer sk-test" || gotXKey != "sk-test" {
		t.Fatalf("header auth tidak lengkap: Authorization=%q x-api-key=%q", gotAuth, gotXKey)
	}
	if gotBody["model"] != "model-gambar" || gotBody["prompt"] != "kucing oranye" || gotBody["n"] != float64(1) {
		t.Fatalf("body images/generations salah: %v", gotBody)
	}

	mode = "url"
	res = NewClient().GenerateImage(context.Background(), ImageRequest{
		BaseURL: srv.URL + "/v1", Model: "model-gambar", Prompt: "kucing oranye",
	}, "sk-test")
	if !res.OK || res.Image != "https://cdn.example.com/hasil.png" {
		t.Fatalf("GenerateImage url = %+v", res)
	}
}

func TestGenerateImageErrorHTTPDanValidasi(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		// Provider nakal menggemakan key; pesan hasil tidak boleh memuatnya.
		fmt.Fprint(w, `{"error":"key sk-rahasia-123 ditolak"}`)
	}))
	defer srv.Close()

	res := NewClient().GenerateImage(context.Background(), ImageRequest{
		BaseURL: srv.URL + "/v1", Model: "model-gambar", Prompt: "kucing",
	}, "sk-rahasia-123")
	if res.OK || res.Image != "" {
		t.Fatalf("error HTTP harus ok=false tanpa image: %+v", res)
	}
	if !strings.Contains(res.Message, "401") {
		t.Fatalf("pesan harus menyebut HTTP 401: %q", res.Message)
	}
	if strings.Contains(res.Message, "sk-rahasia-123") {
		t.Fatalf("API key bocor ke pesan error: %q", res.Message)
	}

	// Model kosong: pesan jelas minta isi model gambar, tanpa menghubungi provider.
	res = NewClient().GenerateImage(context.Background(), ImageRequest{
		BaseURL: srv.URL + "/v1", Model: "  ", Prompt: "kucing",
	}, "sk-test")
	if res.OK || !strings.Contains(res.Message, "Model gambar belum diisi") {
		t.Fatalf("model kosong = %+v", res)
	}

	// Prompt kosong dan base URL http ke host jauh juga ditolak jelas.
	res = NewClient().GenerateImage(context.Background(), ImageRequest{
		BaseURL: srv.URL + "/v1", Model: "model-gambar", Prompt: "",
	}, "sk-test")
	if res.OK || !strings.Contains(res.Message, "Prompt gambar kosong") {
		t.Fatalf("prompt kosong = %+v", res)
	}
	res = NewClient().GenerateImage(context.Background(), ImageRequest{
		BaseURL: "http://api.example.com/v1", Model: "model-gambar", Prompt: "kucing",
	}, "sk-test")
	if res.OK || !strings.Contains(res.Message, "https") {
		t.Fatalf("http host jauh harus ditolak: %+v", res)
	}
	res = NewClient().GenerateImage(context.Background(), ImageRequest{
		BaseURL: "https://api.example.com/v1", Model: "model-gambar", Prompt: "kucing",
	}, "")
	if res.OK || !strings.Contains(res.Message, "API key belum diatur") {
		t.Fatalf("tanpa key = %+v", res)
	}
}

func TestGenerateImageRedirectDitolak(t *testing.T) {
	var gotAuth, gotXKey string
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotXKey = r.Header.Get("x-api-key")
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"data":[{"url":"https://cdn.example.com/hasil.png"}]}`)
	}))
	defer target.Close()
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+"/v1/images/generations", http.StatusTemporaryRedirect)
	}))
	defer origin.Close()

	res := NewClient().GenerateImage(context.Background(), ImageRequest{
		BaseURL: origin.URL + "/v1", Model: "model-gambar", Prompt: "kucing",
	}, "sk-rahasia")
	if res.OK || !strings.Contains(res.Message, "redirect provider ditolak") {
		t.Fatalf("GenerateImage redirect ber-body harus ditolak: %+v", res)
	}
	if gotAuth != "" || gotXKey != "" {
		t.Fatalf("header auth bocor ke host redirect: Authorization=%q x-api-key=%q", gotAuth, gotXKey)
	}
}
