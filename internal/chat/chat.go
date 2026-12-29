// Package chat memanggil API AI OpenAI-compatible:
// POST {baseURL}/chat/completions (stream SSE) dan GET {baseURL}/models.
// API key diambil pemanggil dari secret store; paket ini tidak menyimpannya.
//
// Keamanan (v2.1.0):
//   - Base URL wajib https, kecuali host lokal (localhost/127.0.0.1/::1,
//     mis. Ollama). Userinfo (user:pass@host), query, dan fragment ditolak.
//   - Saat redirect lintas host (atau turun https -> http), header
//     Authorization DAN x-api-key dibuang; klien Go bawaan hanya membuang
//     Authorization, jadi x-api-key harus dibuang manual.
//   - Ukuran pesan, jumlah pesan, dan temperature dibatasi di backend.
//   - Complete menghormati context: membatalkan context menghentikan
//     permintaan provider sungguhan (tombol Stop chat).
package chat

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
)

// Message adalah satu pesan chat.
type Message struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

// Request adalah permintaan ChatComplete dari frontend.
type Request struct {
	ID          string    `json:"id"`
	BaseURL     string    `json:"baseURL"`
	Model       string    `json:"model"`
	Messages    []Message `json:"messages"`
	Temperature *float64  `json:"temperature,omitempty"`
}

// TestResult adalah hasil TestConnection.
type TestResult struct {
	OK      bool     `json:"ok"`
	Message string   `json:"message"`
	Models  []string `json:"models,omitempty"`
}

// ModelsResult adalah hasil ListModels: kontrak binding frontend
// {"ok":bool,"models":[string],"message":string}. Models tidak pernah nil.
type ModelsResult struct {
	OK      bool     `json:"ok"`
	Models  []string `json:"models"`
	Message string   `json:"message"`
}

const (
	maxResponseBytes  = 8 << 20 // 8 MB respons chat/stream
	maxModelsBytes    = 2 << 20 // 2 MB respons daftar model
	maxModels         = 500     // jumlah model maksimum yang dikembalikan
	maxModelIDLen     = 256
	maxMessages       = 500
	maxMessageBytes   = 1 << 20 // total isi semua pesan (1 MB)
	maxModelNameBytes = 256
	minTemperature    = 0.0
	maxTemperature    = 2.0
	maxRedirects      = 5
)

// Client adalah klien API AI; HTTP bisa diganti untuk test.
type Client struct {
	HTTP *http.Client
}

// NewClient membuat Client dengan timeout longgar untuk streaming.
func NewClient() *Client {
	return &Client{HTTP: &http.Client{Timeout: 10 * time.Minute}}
}

// httpClient mengembalikan salinan klien dengan kebijakan redirect aman:
// maks 5 redirect, dan header auth dibuang saat host berubah atau skema
// turun dari https ke http.
func (c *Client) httpClient() *http.Client {
	base := c.HTTP
	if base == nil {
		base = http.DefaultClient
	}
	clone := *base
	clone.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) >= maxRedirects {
			return fmt.Errorf("terlalu banyak redirect dari provider (maks %d)", maxRedirects)
		}
		orig := via[0].URL
		if !strings.EqualFold(req.URL.Host, orig.Host) ||
			(orig.Scheme == "https" && req.URL.Scheme != "https") {
			req.Header.Del("Authorization")
			req.Header.Del("x-api-key")
		}
		return nil
	}
	return &clone
}

// isLocalHost melaporkan apakah host adalah mesin sendiri.
func isLocalHost(host string) bool {
	host = strings.ToLower(strings.TrimSpace(host))
	return host == "localhost" || host == "127.0.0.1" || host == "::1"
}

// validateBaseURL memeriksa base URL provider dan mengembalikan bentuk
// bersihnya (tanpa garis miring akhir).
func validateBaseURL(baseURL string) (string, error) {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if baseURL == "" {
		return "", errors.New("base URL provider kosong; isi di Settings → Providers")
	}
	u, err := url.Parse(baseURL)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return "", fmt.Errorf("base URL provider tidak valid: %q", baseURL)
	}
	if u.User != nil {
		return "", errors.New("base URL provider tidak boleh memuat userinfo (user:password@host); API key diisi terpisah di Settings → Providers")
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return "", errors.New("base URL provider tidak boleh memuat query/fragment (?...)")
	}
	if u.Scheme == "http" && !isLocalHost(u.Hostname()) {
		return "", fmt.Errorf("base URL provider wajib https agar API key tidak terkirim tanpa enkripsi (http hanya untuk localhost): %q", baseURL)
	}
	return baseURL, nil
}

// setAuthHeaders memasang API key dalam dua format yang umum diterima
// provider OpenAI-compatible: Authorization Bearer dan x-api-key.
func setAuthHeaders(h http.Header, apiKey string) {
	apiKey = strings.TrimSpace(apiKey)
	if apiKey == "" {
		return
	}
	h.Set("Authorization", "Bearer "+apiKey)
	h.Set("x-api-key", apiKey)
}

// IsLocalBaseURL melaporkan apakah base URL valid dan menunjuk mesin
// sendiri (mis. Ollama lokal yang tidak butuh API key).
func IsLocalBaseURL(baseURL string) bool {
	base, err := validateBaseURL(baseURL)
	return err == nil && isLocalBase(base)
}

// isLocalBase melaporkan apakah base URL menunjuk mesin sendiri
// (mis. Ollama lokal yang tidak butuh API key).
func isLocalBase(base string) bool {
	u, err := url.Parse(base)
	if err != nil {
		return false
	}
	return isLocalHost(u.Hostname())
}

// validateRequest membatasi ukuran/jumlah pesan dan temperature.
func validateRequest(req Request) error {
	if strings.TrimSpace(req.Model) == "" {
		return errors.New("model kosong")
	}
	if len(req.Model) > maxModelNameBytes {
		return fmt.Errorf("nama model terlalu panjang (maks %d karakter)", maxModelNameBytes)
	}
	if len(req.Messages) == 0 {
		return errors.New("pesan chat kosong")
	}
	if len(req.Messages) > maxMessages {
		return fmt.Errorf("terlalu banyak pesan chat: %d (maks %d); mulai sesi baru atau ringkas percakapan", len(req.Messages), maxMessages)
	}
	total := 0
	for _, m := range req.Messages {
		switch m.Role {
		case "system", "user", "assistant", "tool":
		default:
			return fmt.Errorf("role pesan tidak valid: %q", m.Role)
		}
		total += len(m.Content)
		if total > maxMessageBytes {
			return fmt.Errorf("total isi pesan chat terlalu besar (maks %d byte); ringkas percakapan atau mulai sesi baru", maxMessageBytes)
		}
	}
	if req.Temperature != nil {
		t := *req.Temperature
		if math.IsNaN(t) || math.IsInf(t, 0) || t < minTemperature || t > maxTemperature {
			return fmt.Errorf("temperature harus antara %.1f dan %.1f", minTemperature, maxTemperature)
		}
	}
	return nil
}

// Complete menjalankan chat streaming; onChunk dipanggil per potongan teks.
// Mengembalikan jawaban final utuh. Membatalkan ctx menghentikan permintaan
// ke provider; error yang dikembalikan membungkus ctx.Err().
func (c *Client) Complete(ctx context.Context, req Request, apiKey string, onChunk func(string)) (string, error) {
	base, err := validateBaseURL(req.BaseURL)
	if err != nil {
		return "", err
	}
	if err := validateRequest(req); err != nil {
		return "", err
	}
	if strings.TrimSpace(apiKey) == "" && !isLocalBase(base) {
		return "", errors.New("API key belum diatur; isi di Settings → Providers")
	}
	body := map[string]any{
		"model":    req.Model,
		"messages": req.Messages,
		"stream":   true,
	}
	if req.Temperature != nil {
		body["temperature"] = *req.Temperature
	}
	payload, err := json.Marshal(body)
	if err != nil {
		return "", err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/chat/completions", bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	setAuthHeaders(httpReq.Header, apiKey)
	httpReq.Header.Set("Accept", "text/event-stream")

	resp, err := c.httpClient().Do(httpReq)
	if err != nil {
		if ctx.Err() != nil {
			return "", fmt.Errorf("chat dibatalkan: %w", ctx.Err())
		}
		return "", fmt.Errorf("menghubungi provider: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		snippet, rerr := io.ReadAll(io.LimitReader(resp.Body, 2048))
		if rerr != nil {
			return "", fmt.Errorf("provider menolak (HTTP %d) dan isi respons gagal dibaca: %w", resp.StatusCode, rerr)
		}
		return "", fmt.Errorf("provider menolak (HTTP %d): %s", resp.StatusCode, strings.TrimSpace(string(snippet)))
	}
	// Sebagian provider mengabaikan stream dan membalas JSON biasa.
	if strings.Contains(resp.Header.Get("Content-Type"), "application/json") {
		data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
		if err != nil {
			if ctx.Err() != nil {
				return "", fmt.Errorf("chat dibatalkan: %w", ctx.Err())
			}
			return "", fmt.Errorf("membaca respons provider: %w", err)
		}
		var parsed struct {
			Choices []struct {
				Message Message `json:"message"`
			} `json:"choices"`
		}
		if err := json.Unmarshal(data, &parsed); err != nil || len(parsed.Choices) == 0 {
			return "", errors.New("respons provider tidak dikenali")
		}
		text := parsed.Choices[0].Message.Content
		if onChunk != nil && text != "" {
			onChunk(text)
		}
		return text, nil
	}
	text, err := ParseSSE(io.LimitReader(resp.Body, maxResponseBytes), onChunk)
	if err != nil && ctx.Err() != nil {
		return text, fmt.Errorf("chat dibatalkan: %w", ctx.Err())
	}
	return text, err
}

// ParseSSE membaca stream SSE OpenAI-compatible: baris "data: {json}" dengan
// choices[0].delta.content, diakhiri "data: [DONE]". Baris sangat panjang
// dibaca dengan bufio.Reader (bukan Scanner berbatas) agar tidak macet.
func ParseSSE(r io.Reader, onChunk func(string)) (string, error) {
	var sb strings.Builder
	br := bufio.NewReaderSize(r, 64<<10)
	for {
		rawLine, readErr := br.ReadString('\n')
		line := strings.TrimSpace(rawLine)
		if strings.HasPrefix(line, "data:") {
			data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
			if data == "[DONE]" {
				return sb.String(), nil
			}
			var chunk struct {
				Choices []struct {
					Delta struct {
						Content string `json:"content"`
					} `json:"delta"`
					Message *Message `json:"message"`
				} `json:"choices"`
				Error *struct {
					Message string `json:"message"`
				} `json:"error"`
			}
			if err := json.Unmarshal([]byte(data), &chunk); err == nil {
				if chunk.Error != nil && chunk.Error.Message != "" {
					return sb.String(), fmt.Errorf("provider error: %s", chunk.Error.Message)
				}
				if len(chunk.Choices) > 0 {
					text := chunk.Choices[0].Delta.Content
					if text == "" && chunk.Choices[0].Message != nil {
						text = chunk.Choices[0].Message.Content
					}
					if text != "" {
						sb.WriteString(text)
						if onChunk != nil {
							onChunk(text)
						}
					}
				}
			}
			// Baris rusak dilewati, jangan gagalkan seluruh jawaban.
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				return sb.String(), nil
			}
			return sb.String(), fmt.Errorf("membaca stream provider: %w", readErr)
		}
	}
}

// parseModels mengurai respons GET /models OpenAI-compatible
// ({"data":[{"id":...}]}): id kosong/terlalu panjang dilewati, duplikat
// dibuang, hasil diurutkan dan dibatasi maxModels.
func parseModels(data []byte) ([]string, error) {
	var parsed struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(data, &parsed); err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	models := []string{}
	for _, m := range parsed.Data {
		id := strings.TrimSpace(m.ID)
		if id == "" || len(id) > maxModelIDLen || seen[id] {
			continue
		}
		seen[id] = true
		models = append(models, id)
		if len(models) >= maxModels {
			break
		}
	}
	sort.Strings(models)
	return models, nil
}

// ListModels mengambil GET {baseURL}/models memakai API key tersimpan.
// Kegagalan provider dikembalikan sebagai ok=false + pesan bahasa Indonesia
// yang jelas (bukan error Go mentah), agar frontend bisa tetap menawarkan
// isian model manual.
func (c *Client) ListModels(ctx context.Context, baseURL, apiKey string) ModelsResult {
	fail := func(msg string) ModelsResult {
		return ModelsResult{OK: false, Models: []string{}, Message: msg}
	}
	base, err := validateBaseURL(baseURL)
	if err != nil {
		return fail(err.Error())
	}
	if strings.TrimSpace(apiKey) == "" && !isLocalBase(base) {
		return fail("API key belum tersimpan. Isi API key lalu simpan, baru ambil daftar model.")
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/models", nil)
	if err != nil {
		return fail("Base URL provider tidak bisa dipakai: " + err.Error())
	}
	setAuthHeaders(httpReq.Header, apiKey)
	httpReq.Header.Set("Accept", "application/json")
	resp, err := c.httpClient().Do(httpReq)
	if err != nil {
		if ctx.Err() != nil {
			return fail("Mengambil daftar model dibatalkan atau kehabisan waktu (15 detik). Periksa koneksi dan Base URL.")
		}
		return fail("Tidak bisa menghubungi provider untuk daftar model: " + err.Error())
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxModelsBytes))
	if err != nil {
		return fail("Gagal membaca respons daftar model dari provider: " + err.Error())
	}
	if resp.StatusCode != http.StatusOK {
		snippet := strings.TrimSpace(string(data))
		if len(snippet) > 300 {
			snippet = snippet[:300]
		}
		if snippet == "" {
			return fail(fmt.Sprintf("Provider menolak permintaan daftar model (HTTP %d). Periksa Base URL dan API key, atau isi nama model manual.", resp.StatusCode))
		}
		return fail(fmt.Sprintf("Provider menolak permintaan daftar model (HTTP %d): %s", resp.StatusCode, snippet))
	}
	models, err := parseModels(data)
	if err != nil {
		return fail("Respons daftar model dari provider tidak dikenali (bukan format OpenAI-compatible). Isi nama model manual.")
	}
	if len(models) == 0 {
		return ModelsResult{OK: true, Models: models,
			Message: "Terhubung, tetapi provider tidak mengembalikan daftar model. Isi nama model manual."}
	}
	return ModelsResult{OK: true, Models: models,
		Message: fmt.Sprintf("Terhubung; %d model tersedia.", len(models))}
}

// TestConnection memeriksa GET {baseURL}/models (key dipakai bila ada) dan,
// bila model diisi, apakah model itu ada di daftar provider.
func (c *Client) TestConnection(ctx context.Context, baseURL, model, apiKey string) TestResult {
	res := c.ListModels(ctx, baseURL, apiKey)
	if !res.OK {
		// Pesan ListModels sudah jelas; sesuaikan konteks tes koneksi.
		return TestResult{OK: false, Message: res.Message}
	}
	msg := res.Message
	if model != "" {
		found := false
		for _, m := range res.Models {
			if m == model {
				found = true
				break
			}
		}
		if len(res.Models) > 0 && !found {
			msg = fmt.Sprintf("Terhubung, tetapi model %q tidak ada di daftar provider (%d model).", model, len(res.Models))
		} else if found {
			msg = fmt.Sprintf("Terhubung; model %q tersedia.", model)
		}
	}
	return TestResult{OK: true, Message: msg, Models: res.Models}
}
