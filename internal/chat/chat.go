// Package chat memanggil API AI OpenAI-compatible:
// POST {baseURL}/chat/completions (stream SSE), GET {baseURL}/models, dan
// POST {baseURL}/images/generations (GenerateImage, v2.2.0).
// API key diambil pemanggil dari secret store; paket ini tidak menyimpannya.
//
// v2.2.0: Request menerima effort ("low"|"medium"|"high" -> reasoning_effort;
// bila provider menolaknya dengan HTTP 400 yang menyebut
// reasoning_effort/parameter, permintaan diulangi sekali tanpa effort dan
// CompleteDetailed mengembalikan catatan retry) dan images (data URI gambar
// yang ditempel sebagai content parts image_url pada pesan user terakhir).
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
	"encoding/base64"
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
	ID      string `json:"id"`
	BaseURL string `json:"baseURL"`
	Model   string `json:"model"`
	// ProviderID opsional (v2.3.0): id profil provider; backend (app.go)
	// memakainya memilih API key secret "provider:<id>" dengan fallback
	// legacy "provider". Paket ini sendiri tidak membaca secret store.
	ProviderID  string    `json:"providerId,omitempty"`
	Messages    []Message `json:"messages"`
	Temperature *float64  `json:"temperature,omitempty"`
	// Effort opsional (v2.2.0): "low", "medium", atau "high"; dikirim
	// sebagai reasoning_effort. Kosong = tidak dikirim.
	Effort string `json:"effort,omitempty"`
	// Images opsional (v2.2.0): data URI gambar (maks 4, tiap maks ~5 MB,
	// png/jpeg/webp/gif) yang ditempel ke pesan user terakhir sebagai
	// content parts image_url.
	Images []string `json:"images,omitempty"`
}

// ImageRequest adalah permintaan GenerateImage dari frontend.
type ImageRequest struct {
	BaseURL string `json:"baseURL"`
	Model   string `json:"model"`
	Prompt  string `json:"prompt"`
	// ProviderID opsional (v2.3.0): sama seperti Request.ProviderID.
	ProviderID string `json:"providerId,omitempty"`
}

// ImageResult adalah hasil GenerateImage: kontrak binding frontend
// {"ok":true,"image":"data:image/png;base64,..."|url} atau
// {"ok":false,"message":"..."}.
type ImageResult struct {
	OK      bool   `json:"ok"`
	Image   string `json:"image,omitempty"`
	Message string `json:"message,omitempty"`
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

	// v2.2.0: gambar lampiran chat dan generate gambar.
	maxImages             = 4
	maxImageDataURIBytes  = 5 << 20  // ~5 MB per data URI gambar
	maxImageResponseBytes = 24 << 20 // respons images/generations (b64 besar)
	maxPromptBytes        = 32 << 10 // prompt generate gambar
	imageTimeout          = 2 * time.Minute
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
	if _, err := normalizeEffort(req.Effort); err != nil {
		return err
	}
	return validateImages(req)
}

// normalizeEffort memeriksa effort: kosong berarti tidak dikirim; nilai
// valid hanya low/medium/high (huruf besar/kecil dan spasi tepi ditoleransi).
func normalizeEffort(effort string) (string, error) {
	effort = strings.ToLower(strings.TrimSpace(effort))
	switch effort {
	case "", "low", "medium", "high":
		return effort, nil
	default:
		return "", fmt.Errorf("effort tidak valid: %q (pilih low, medium, atau high)", effort)
	}
}

// imageDataURIPrefixes adalah format gambar lampiran yang diterima.
var imageDataURIPrefixes = []string{
	"data:image/png;base64,",
	"data:image/jpeg;base64,",
	"data:image/webp;base64,",
	"data:image/gif;base64,",
}

// validateImages membatasi gambar lampiran chat (v2.2.0): maks 4 gambar,
// tiap data URI maks ~5 MB, hanya png/jpeg/webp/gif base64 yang benar-benar
// bisa di-decode, dan harus ada pesan user untuk menempelkannya.
func validateImages(req Request) error {
	if len(req.Images) == 0 {
		return nil
	}
	if len(req.Images) > maxImages {
		return fmt.Errorf("terlalu banyak gambar lampiran: %d (maks %d gambar)", len(req.Images), maxImages)
	}
	hasUser := false
	for _, m := range req.Messages {
		if m.Role == "user" {
			hasUser = true
			break
		}
	}
	if !hasUser {
		return errors.New("gambar lampiran membutuhkan pesan user; tulis pesan dulu baru lampirkan gambar")
	}
	for i, img := range req.Images {
		img = strings.TrimSpace(img)
		if len(img) > maxImageDataURIBytes {
			return fmt.Errorf("gambar lampiran ke-%d terlalu besar (maks ~5 MB per gambar); perkecil atau kompres gambarnya", i+1)
		}
		payload := ""
		for _, prefix := range imageDataURIPrefixes {
			if strings.HasPrefix(img, prefix) {
				payload = strings.TrimPrefix(img, prefix)
				break
			}
		}
		if payload == "" {
			return fmt.Errorf("gambar lampiran ke-%d tidak valid: harus data URI gambar png, jpeg, webp, atau gif (data:image/...;base64,...)", i+1)
		}
		if _, err := base64.StdEncoding.DecodeString(payload); err != nil {
			return fmt.Errorf("gambar lampiran ke-%d rusak: isi base64 tidak bisa dibaca", i+1)
		}
	}
	return nil
}

// wireMessage adalah bentuk pesan yang dikirim ke provider; Content string
// biasa, atau []contentPart untuk pesan user terakhir bergambar.
type wireMessage struct {
	Role    string `json:"role"`
	Content any    `json:"content"`
}

type contentPart struct {
	Type     string         `json:"type"`
	Text     string         `json:"text,omitempty"`
	ImageURL *imageURLValue `json:"image_url,omitempty"`
}

type imageURLValue struct {
	URL string `json:"url"`
}

// buildWireMessages mengubah pesan frontend menjadi bentuk provider. Bila
// ada gambar, pesan user TERAKHIR menjadi content parts
// [{type:text,...},{type:image_url,image_url:{url:dataURI}},...]; bagian
// teks dilewati bila kosong agar provider yang menolak teks kosong tetap
// menerima gambarnya. Pesan lain tetap string seperti sebelumnya.
func buildWireMessages(req Request) []wireMessage {
	lastUser := -1
	if len(req.Images) > 0 {
		for i := len(req.Messages) - 1; i >= 0; i-- {
			if req.Messages[i].Role == "user" {
				lastUser = i
				break
			}
		}
	}
	out := make([]wireMessage, len(req.Messages))
	for i, m := range req.Messages {
		if i != lastUser {
			out[i] = wireMessage{Role: m.Role, Content: m.Content}
			continue
		}
		parts := make([]contentPart, 0, len(req.Images)+1)
		if m.Content != "" {
			parts = append(parts, contentPart{Type: "text", Text: m.Content})
		}
		for _, img := range req.Images {
			parts = append(parts, contentPart{
				Type:     "image_url",
				ImageURL: &imageURLValue{URL: strings.TrimSpace(img)},
			})
		}
		out[i] = wireMessage{Role: m.Role, Content: parts}
	}
	return out
}

// redactSecret membuang API key dari cuplikan respons provider bila provider
// menggemakannya di pesan error, agar key tidak bocor ke frontend/log.
func redactSecret(s, apiKey string) string {
	apiKey = strings.TrimSpace(apiKey)
	if apiKey == "" {
		return s
	}
	return strings.ReplaceAll(s, apiKey, "***")
}

// providerError adalah penolakan HTTP dari provider; snippet sudah
// dibersihkan dari API key. Dipakai CompleteDetailed untuk memutuskan
// retry tanpa reasoning_effort.
type providerError struct {
	status  int
	snippet string
}

func (e *providerError) Error() string {
	if e.snippet == "" {
		return fmt.Sprintf("provider menolak (HTTP %d)", e.status)
	}
	return fmt.Sprintf("provider menolak (HTTP %d): %s", e.status, e.snippet)
}

// Complete menjalankan chat streaming; onChunk dipanggil per potongan teks.
// Mengembalikan jawaban final utuh. Membatalkan ctx menghentikan permintaan
// ke provider; error yang dikembalikan membungkus ctx.Err().
func (c *Client) Complete(ctx context.Context, req Request, apiKey string, onChunk func(string)) (string, error) {
	text, _, err := c.CompleteDetailed(ctx, req, apiKey, onChunk)
	return text, err
}

// CompleteDetailed seperti Complete, ditambah catatan (note) untuk frontend:
// terisi bila effort ditolak provider (HTTP 400 menyebut
// reasoning_effort/parameter) lalu permintaan diulangi SEKALI tanpa
// reasoning_effort. Retry aman dari chunk ganda karena penolakan HTTP
// terjadi sebelum streaming dimulai.
func (c *Client) CompleteDetailed(ctx context.Context, req Request, apiKey string, onChunk func(string)) (string, string, error) {
	base, err := validateBaseURL(req.BaseURL)
	if err != nil {
		return "", "", err
	}
	if err := validateRequest(req); err != nil {
		return "", "", err
	}
	if strings.TrimSpace(apiKey) == "" && !isLocalBase(base) {
		return "", "", errors.New("API key belum diatur; isi di Settings → Providers")
	}
	effort, _ := normalizeEffort(req.Effort) // sudah divalidasi validateRequest
	text, err := c.completeOnce(ctx, base, req, apiKey, effort, onChunk)
	if err == nil || effort == "" {
		return text, "", err
	}
	var perr *providerError
	if !errors.As(err, &perr) || perr.status != http.StatusBadRequest {
		return text, "", err
	}
	snippet := strings.ToLower(perr.snippet)
	if !strings.Contains(snippet, "reasoning_effort") && !strings.Contains(snippet, "parameter") {
		return text, "", err
	}
	note := "Provider tidak mendukung reasoning_effort untuk model ini; jawaban dibuat tanpa effort."
	text, err = c.completeOnce(ctx, base, req, apiKey, "", onChunk)
	return text, note, err
}

// completeOnce menjalankan satu permintaan /chat/completions; effort kosong
// berarti reasoning_effort tidak dikirim.
func (c *Client) completeOnce(ctx context.Context, base string, req Request, apiKey, effort string, onChunk func(string)) (string, error) {
	body := map[string]any{
		"model":    req.Model,
		"messages": buildWireMessages(req),
		"stream":   true,
	}
	if req.Temperature != nil {
		body["temperature"] = *req.Temperature
	}
	if effort != "" {
		body["reasoning_effort"] = effort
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
		return "", &providerError{
			status:  resp.StatusCode,
			snippet: redactSecret(strings.TrimSpace(string(snippet)), apiKey),
		}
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
		snippet := redactSecret(strings.TrimSpace(string(data)), apiKey)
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

// GenerateImage memanggil POST {baseURL}/images/generations (v2.2.0) dengan
// API key tersimpan dan header yang sama seperti chat (termasuk kebijakan
// redirect aman dan kewajiban https kecuali lokal). Hasil selalu
// ImageResult: ok=true + image (data URI png dari b64_json, atau url dari
// provider), atau ok=false + pesan bahasa Indonesia yang jelas (status HTTP
// + cuplikan aman tanpa API key). Timeout 2 menit; respons dibatasi
// maxImageResponseBytes.
func (c *Client) GenerateImage(ctx context.Context, req ImageRequest, apiKey string) ImageResult {
	fail := func(msg string) ImageResult {
		return ImageResult{OK: false, Message: msg}
	}
	model := strings.TrimSpace(req.Model)
	if model == "" {
		return fail("Model gambar belum diisi. Isi nama model gambar di Settings → Providers (mis. model image provider Anda), lalu coba lagi.")
	}
	if len(model) > maxModelNameBytes {
		return fail(fmt.Sprintf("Nama model gambar terlalu panjang (maks %d karakter).", maxModelNameBytes))
	}
	prompt := strings.TrimSpace(req.Prompt)
	if prompt == "" {
		return fail("Prompt gambar kosong. Tulis deskripsi gambar yang ingin dibuat.")
	}
	if len(prompt) > maxPromptBytes {
		return fail(fmt.Sprintf("Prompt gambar terlalu panjang (maks %d byte); persingkat deskripsinya.", maxPromptBytes))
	}
	base, err := validateBaseURL(req.BaseURL)
	if err != nil {
		return fail(err.Error())
	}
	if strings.TrimSpace(apiKey) == "" && !isLocalBase(base) {
		return fail("API key belum diatur; isi di Settings → Providers")
	}
	payload, err := json.Marshal(map[string]any{
		"model":  model,
		"prompt": prompt,
		"n":      1,
	})
	if err != nil {
		return fail("Permintaan gambar tidak bisa disusun: " + err.Error())
	}
	ctx, cancel := context.WithTimeout(ctx, imageTimeout)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/images/generations", bytes.NewReader(payload))
	if err != nil {
		return fail("Base URL provider tidak bisa dipakai: " + err.Error())
	}
	httpReq.Header.Set("Content-Type", "application/json")
	setAuthHeaders(httpReq.Header, apiKey)
	httpReq.Header.Set("Accept", "application/json")
	resp, err := c.httpClient().Do(httpReq)
	if err != nil {
		if ctx.Err() != nil {
			return fail("Membuat gambar dibatalkan atau kehabisan waktu (2 menit). Periksa koneksi dan Base URL, lalu coba lagi.")
		}
		return fail("Tidak bisa menghubungi provider untuk membuat gambar: " + redactSecret(err.Error(), apiKey))
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxImageResponseBytes+1))
	if err != nil {
		if ctx.Err() != nil {
			return fail("Membuat gambar dibatalkan atau kehabisan waktu (2 menit). Periksa koneksi dan Base URL, lalu coba lagi.")
		}
		return fail("Gagal membaca respons gambar dari provider: " + err.Error())
	}
	if len(data) > maxImageResponseBytes {
		return fail(fmt.Sprintf("Respons gambar dari provider terlalu besar (maks %d MB).", maxImageResponseBytes>>20))
	}
	if resp.StatusCode != http.StatusOK {
		snippet := redactSecret(strings.TrimSpace(string(data)), apiKey)
		if len(snippet) > 300 {
			snippet = snippet[:300]
		}
		if snippet == "" {
			return fail(fmt.Sprintf("Provider menolak permintaan gambar (HTTP %d). Periksa Base URL, API key, dan nama model gambar.", resp.StatusCode))
		}
		return fail(fmt.Sprintf("Provider menolak permintaan gambar (HTTP %d): %s", resp.StatusCode, snippet))
	}
	var parsed struct {
		Data []struct {
			B64JSON string `json:"b64_json"`
			URL     string `json:"url"`
		} `json:"data"`
	}
	if err := json.Unmarshal(data, &parsed); err != nil || len(parsed.Data) == 0 {
		return fail("Respons gambar dari provider tidak dikenali (bukan format OpenAI-compatible data[0].b64_json/url). Periksa apakah model ini memang model gambar.")
	}
	first := parsed.Data[0]
	if b64 := strings.TrimSpace(first.B64JSON); b64 != "" {
		if _, err := base64.StdEncoding.DecodeString(b64); err != nil {
			return fail("Provider mengembalikan data gambar (b64_json) yang rusak dan tidak bisa dibaca.")
		}
		return ImageResult{OK: true, Image: "data:image/png;base64," + b64}
	}
	if imgURL := strings.TrimSpace(first.URL); imgURL != "" {
		u, err := url.Parse(imgURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https" && u.Scheme != "data") {
			return fail("Provider mengembalikan URL gambar yang tidak valid.")
		}
		return ImageResult{OK: true, Image: imgURL}
	}
	return fail("Provider tidak mengembalikan gambar (data kosong). Periksa apakah model ini memang model gambar.")
}
