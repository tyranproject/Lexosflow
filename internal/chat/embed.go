package chat

// Embedding teks (v2.6.0) untuk pencarian semantik Memory:
// POST {baseURL}/embeddings format OpenAI-compatible
// ({"model":..., "input":[teks,...]} -> {"data":[{"index":0,
// "embedding":[...]},...], "model":...}).
//
// Keamanan mengikuti jalur chat yang sama persis: base URL wajib https
// kecuali host lokal, header Authorization Bearer + x-api-key, dan kedua
// header auth dibuang saat redirect lintas host / turun https->http
// (Client.httpClient). API key diambil lewat keyFn dari pemanggil
// (app.go providerKey); paket ini tidak membaca secret store.
//
// Teks yang di-embedding adalah isi memory + kueri pencarian pengguna,
// dan HANYA dikirim bila pengguna menyalakan toggle pencarian semantik
// di UI Memory (persetujuan eksplisit). Backend tidak pernah memanggil
// fungsi ini sendiri.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"sort"
	"strings"
	"time"
)

const (
	// Batas permintaan embedding: cukup untuk batch memory (frontend
	// mengirim per 32), jauh di bawah batas kebanyakan provider.
	maxEmbedTexts        = 128
	maxEmbedTextBytes    = 16 << 10  // per teks (16 KB)
	maxEmbedTotalBytes   = 512 << 10 // total semua teks (512 KB)
	maxEmbedResponseByte = 32 << 20  // respons vektor bisa besar (32 MB)
	maxEmbedDimensions   = 8192
	embedTimeout         = 60 * time.Second
)

// EmbedRequest adalah permintaan EmbedTexts dari frontend. ProviderID
// menerima ejaan "providerID" (kontrak v2.6.0) maupun "providerId"
// (ejaan lama Request/ImageRequest) agar kedua pemanggil tetap jalan.
type EmbedRequest struct {
	BaseURL    string   `json:"baseURL"`
	ProviderID string   `json:"providerID"`
	Model      string   `json:"model"`
	Texts      []string `json:"texts"`
}

// UnmarshalJSON menerima providerID dan providerId.
func (r *EmbedRequest) UnmarshalJSON(data []byte) error {
	type alias EmbedRequest
	aux := &struct {
		*alias
		ProviderIDAlt string `json:"providerId"`
	}{alias: (*alias)(r)}
	if err := json.Unmarshal(data, &aux); err != nil {
		return err
	}
	if r.ProviderID == "" {
		r.ProviderID = aux.ProviderIDAlt
	}
	return nil
}

// EmbedResult adalah respons sukses EmbedTexts:
// {"embeddings":[[...],...],"model":"..."} dengan urutan vektor sama
// persis dengan urutan texts yang diminta.
type EmbedResult struct {
	Embeddings [][]float64 `json:"embeddings"`
	Model      string      `json:"model"`
}

// EmbedTexts adalah pintu masuk binding Wails (app.go): reqJSON
// {baseURL, providerID, model, texts[]}, keyFn mengambil API key profil
// provider dari secret store. Sukses mengembalikan JSON EmbedResult;
// gagal mengembalikan error bahasa Indonesia yang jelas (termasuk bila
// provider/model tidak mendukung endpoint /embeddings) agar UI bisa
// jatuh kembali ke pencarian kata kunci dengan label jujur.
func EmbedTexts(ctx context.Context, reqJSON string, keyFn func(string) (string, error)) (string, error) {
	return NewClient().EmbedTexts(ctx, reqJSON, keyFn)
}

// EmbedTexts menjalankan permintaan embedding dengan klien ini
// (HTTP bisa diganti untuk test).
func (c *Client) EmbedTexts(ctx context.Context, reqJSON string, keyFn func(string) (string, error)) (string, error) {
	var req EmbedRequest
	if err := json.Unmarshal([]byte(reqJSON), &req); err != nil {
		return "", failf("invalid_request", "permintaan embedding tidak valid: %s", err)
	}
	model := strings.TrimSpace(req.Model)
	if model == "" {
		return "", failf("invalid_request", "model embedding kosong; isi nama model embedding di menu Memory (mis. text-embedding-3-small untuk OpenAI, nomic-embed-text untuk Ollama)")
	}
	if len(model) > maxModelNameBytes {
		return "", failf("invalid_request", "nama model embedding terlalu panjang (maks %d karakter)", maxModelNameBytes)
	}
	if len(req.Texts) == 0 {
		return "", failf("invalid_request", "tidak ada teks yang di-embedding")
	}
	if len(req.Texts) > maxEmbedTexts {
		return "", failf("invalid_request", "terlalu banyak teks embedding: %d (maks %d per permintaan)", len(req.Texts), maxEmbedTexts)
	}
	total := 0
	for i, text := range req.Texts {
		if strings.TrimSpace(text) == "" {
			return "", failf("invalid_request", "teks embedding ke-%d kosong", i+1)
		}
		if len(text) > maxEmbedTextBytes {
			return "", failf("invalid_request", "teks embedding ke-%d terlalu panjang (maks %d KB); persingkat isi memory-nya", i+1, maxEmbedTextBytes>>10)
		}
		total += len(text)
		if total > maxEmbedTotalBytes {
			return "", failf("invalid_request", "total teks embedding terlalu besar (maks %d KB per permintaan)", maxEmbedTotalBytes>>10)
		}
	}
	base, err := validateBaseURL(req.BaseURL)
	if err != nil {
		return "", failf("invalid_request", "%s", err)
	}
	if keyFn == nil {
		return "", failf("missing_api_key", "API key provider tidak bisa diambil (keyFn kosong)")
	}
	apiKey, err := keyFn(req.ProviderID)
	if err != nil {
		return "", failf("missing_api_key", "API key provider tidak bisa diambil: %s", err)
	}
	if strings.TrimSpace(apiKey) == "" && !isLocalBase(base) {
		return "", failf("missing_api_key", "API key belum diatur untuk provider aktif; isi di Settings → Providers, atau matikan pencarian semantik")
	}

	payload, err := json.Marshal(map[string]any{
		"model": model,
		"input": req.Texts,
	})
	if err != nil {
		return "", failf("invalid_request", "permintaan embedding tidak bisa disusun: %s", err)
	}
	ctx, cancel := context.WithTimeout(ctx, embedTimeout)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/embeddings", bytes.NewReader(payload))
	if err != nil {
		return "", failf("invalid_request", "Base URL provider tidak bisa dipakai: %s", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	setAuthHeaders(httpReq.Header, apiKey)
	httpReq.Header.Set("Accept", "application/json")

	resp, err := c.httpClient().Do(httpReq)
	if err != nil {
		if ctx.Err() != nil {
			return "", failf(ctxFailureCode(ctx.Err()), "permintaan embedding dibatalkan atau kehabisan waktu (%d detik); periksa koneksi dan Base URL", int(embedTimeout.Seconds()))
		}
		return "", failf("network", "tidak bisa menghubungi provider untuk embedding: %s", redactSecret(err.Error(), apiKey))
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxEmbedResponseByte+1))
	if err != nil {
		if ctx.Err() != nil {
			return "", failf(ctxFailureCode(ctx.Err()), "permintaan embedding dibatalkan atau kehabisan waktu (%d detik); periksa koneksi dan Base URL", int(embedTimeout.Seconds()))
		}
		return "", failf("network", "gagal membaca respons embedding dari provider: %s", redactSecret(err.Error(), apiKey))
	}
	if len(data) > maxEmbedResponseByte {
		return "", failf("invalid_response", "respons embedding dari provider terlalu besar (maks %d MB)", maxEmbedResponseByte>>20)
	}
	if resp.StatusCode != http.StatusOK {
		snippet := redactSecret(strings.TrimSpace(string(data)), apiKey)
		if len(snippet) > 300 {
			snippet = snippet[:300]
		}
		// 404/405/501 pada /embeddings hampir selalu berarti provider
		// tidak menyediakan endpoint embedding; 400 bisa berarti model
		// bukan model embedding. Nyatakan apa adanya, jangan menebak
		// lebih jauh dari itu.
		hint := ""
		switch resp.StatusCode {
		case http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusNotImplemented:
			hint = " Provider ini tampaknya tidak mendukung endpoint /embeddings; pencarian semantik tidak bisa dipakai dengan provider ini."
		case http.StatusBadRequest, http.StatusUnprocessableEntity:
			hint = " Periksa apakah model ini memang model embedding yang didukung provider."
		}
		if snippet == "" {
			return "", &providerFailure{
				code: httpErrorCode(resp.StatusCode), status: resp.StatusCode,
				retry:   parseRetryAfter(resp.Header),
				message: fmt.Sprintf("provider menolak permintaan embedding (HTTP %d).%s", resp.StatusCode, hint),
			}
		}
		return "", &providerFailure{
			code: httpErrorCode(resp.StatusCode), status: resp.StatusCode,
			retry:   parseRetryAfter(resp.Header),
			message: fmt.Sprintf("provider menolak permintaan embedding (HTTP %d): %s.%s", resp.StatusCode, snippet, hint),
		}
	}

	var parsed struct {
		Model string `json:"model"`
		Data  []struct {
			Index     *int      `json:"index"`
			Embedding []float64 `json:"embedding"`
		} `json:"data"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(data, &parsed); err != nil {
		return "", failf("invalid_response", "respons embedding dari provider tidak dikenali (bukan format OpenAI-compatible data[].embedding)")
	}
	if parsed.Error != nil && parsed.Error.Message != "" {
		return "", failf("provider_error", "provider error: %s", redactSecret(parsed.Error.Message, apiKey))
	}
	if len(parsed.Data) != len(req.Texts) {
		return "", failf("invalid_response", "provider mengembalikan %d vektor embedding untuk %d teks; hasilnya tidak bisa dipasangkan dengan aman", len(parsed.Data), len(req.Texts))
	}
	// Urutkan menurut index bila provider menyediakannya (OpenAI selalu
	// menyediakannya); tanpa index, urutan array dipertahankan.
	items := make([]struct {
		Index     *int      `json:"index"`
		Embedding []float64 `json:"embedding"`
	}, len(parsed.Data))
	copy(items, parsed.Data)
	hasIndex := true
	for _, item := range items {
		if item.Index == nil {
			hasIndex = false
			break
		}
	}
	if hasIndex {
		sort.SliceStable(items, func(i, j int) bool { return *items[i].Index < *items[j].Index })
		for i, item := range items {
			if *item.Index != i {
				return "", failf("invalid_response", "index vektor embedding dari provider tidak berurutan lengkap; hasilnya tidak bisa dipasangkan dengan aman")
			}
		}
	}
	embeddings := make([][]float64, len(items))
	dims := -1
	for i, item := range items {
		vec := item.Embedding
		if len(vec) == 0 {
			return "", failf("invalid_response", "vektor embedding ke-%d dari provider kosong", i+1)
		}
		if len(vec) > maxEmbedDimensions {
			return "", failf("invalid_response", "vektor embedding ke-%d dari provider terlalu besar (%d dimensi, maks %d)", i+1, len(vec), maxEmbedDimensions)
		}
		if dims < 0 {
			dims = len(vec)
		} else if len(vec) != dims {
			return "", failf("invalid_response", "dimensi vektor embedding dari provider tidak konsisten (%d vs %d)", dims, len(vec))
		}
		for _, v := range vec {
			if math.IsNaN(v) || math.IsInf(v, 0) {
				return "", failf("invalid_response", "vektor embedding ke-%d dari provider memuat nilai tidak valid", i+1)
			}
		}
		embeddings[i] = vec
	}
	resultModel := strings.TrimSpace(parsed.Model)
	if resultModel == "" {
		resultModel = model
	}
	out, err := json.Marshal(EmbedResult{Embeddings: embeddings, Model: resultModel})
	if err != nil {
		return "", errors.New("hasil embedding tidak bisa disusun: " + err.Error())
	}
	return string(out), nil
}
