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
// v2.4.0: Request boleh memuat projectPath/projectName/
// approvedSensitiveFiles; CompleteWithProject (project.go) memberi agent
// tools baca/tulis folder proyek aktif dengan izin per file, progress
// nyata, fallback jujur bila provider menolak tools, dan batas waktu
// total/per-permintaan. Complete/CompleteDetailed dipertahankan untuk
// pemanggil lama (Board): tanpa callback izin, file sensitif tidak dibaca
// dan penulisan selalu ditolak.
//
// Keamanan (v2.1.0):
//   - Base URL wajib https, kecuali host lokal (localhost/127.0.0.1/::1,
//     mis. Ollama). Userinfo (user:pass@host), query, dan fragment ditolak.
//   - Redirect provider ditolak bila lintas host, berubah skema
//     (termasuk turun https -> http), memuat userinfo, atau permintaan
//     asalnya ber-body (POST chat/embedding/gambar: body berisi pesan,
//     isi proyek, dan gambar tidak pernah diteruskan ke tujuan redirect,
//     bahkan host yang sama). Redirect GET tanpa body hanya boleh
//     sesama host+skema, maks 5 kali.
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
	"net"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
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
	// memakainya memilih API key secret "provider:<id>" (key legacy
	// hanya untuk profil asal migrasi). Paket ini tidak membaca secret.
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
	// ProjectPath opsional (v2.4.0): folder proyek aktif yang boleh
	// dibaca/diubah agent lewat tools (lihat project.go). Kosong berarti
	// chat biasa tanpa konteks proyek.
	ProjectPath string `json:"projectPath,omitempty"`
	// ProjectName opsional (v2.4.0): nama proyek untuk prompt/event;
	// path absolut tidak dikirim ke provider.
	ProjectName string `json:"projectName,omitempty"`
	// ApprovedSensitiveFiles dipertahankan untuk kompatibilitas kontrak,
	// tetapi TIDAK dipercaya backend (audit 2027-01-01): daftar ini bisa
	// berasal dari state impor, jadi persetujuan baca file sensitif
	// selalu diminta ulang lewat callback ApproveSensitive per chat,
	// terikat target teresolusi + hash isi.
	ApprovedSensitiveFiles []string `json:"approvedSensitiveFiles,omitempty"`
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
	// Code/Status/RetryAfterSeconds: bentuk terstruktur kegagalan provider
	// (mis. Code "http_503", Status 503) agar frontend bisa menerjemahkan
	// pesan tanpa mengurai teks. Kosong/0 pada keberhasilan.
	Code              string `json:"code,omitempty"`
	Status            int    `json:"status,omitempty"`
	RetryAfterSeconds int    `json:"retryAfterSeconds,omitempty"`
}

// TestResult adalah hasil TestConnection.
type TestResult struct {
	OK      bool     `json:"ok"`
	Message string   `json:"message"`
	Models  []string `json:"models,omitempty"`
	// Code/Status/RetryAfterSeconds: lihat ImageResult.
	Code              string `json:"code,omitempty"`
	Status            int    `json:"status,omitempty"`
	RetryAfterSeconds int    `json:"retryAfterSeconds,omitempty"`
}

// ModelsResult adalah hasil ListModels: kontrak binding frontend
// {"ok":bool,"models":[string],"message":string}. Models tidak pernah nil.
type ModelsResult struct {
	OK      bool     `json:"ok"`
	Models  []string `json:"models"`
	Message string   `json:"message"`
	// Code/Status/RetryAfterSeconds: lihat ImageResult.
	Code              string `json:"code,omitempty"`
	Status            int    `json:"status,omitempty"`
	RetryAfterSeconds int    `json:"retryAfterSeconds,omitempty"`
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

// httpClient mengembalikan salinan klien dengan kebijakan redirect
// provider yang ketat (audit 2027-01-01 P0): body permintaan (pesan,
// isi file proyek, gambar, memory embedding) dan API key tidak pernah
// diteruskan mengikuti redirect. Aturan:
//   - Permintaan ber-body (POST): redirect apa pun ditolak.
//   - Lintas host (termasuk beda port) ditolak.
//   - Perubahan skema apa pun ditolak (https->http downgrade maupun
//     http->https); tujuan harus skema+host persis asal.
//   - Userinfo pada URL tujuan ditolak.
//   - Maks 5 redirect (hanya GET /models yang bisa mengalaminya).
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
		orig := via[0]
		if orig.Body != nil && orig.ContentLength != 0 {
			return errors.New("redirect provider ditolak: permintaan ber-body (isi chat/proyek) tidak diteruskan mengikuti redirect; periksa Base URL provider")
		}
		if req.URL.User != nil {
			return errors.New("redirect provider ditolak: URL tujuan memuat userinfo")
		}
		if req.URL.Scheme != orig.URL.Scheme {
			return fmt.Errorf("redirect provider ditolak: skema berubah %s -> %s", orig.URL.Scheme, req.URL.Scheme)
		}
		if !strings.EqualFold(req.URL.Host, orig.URL.Host) {
			return fmt.Errorf("redirect provider ditolak: host berubah %s -> %s", orig.URL.Host, req.URL.Host)
		}
		return nil
	}
	return &clone
}

// isLocalHost melaporkan apakah host adalah mesin sendiri.
func isLocalHost(host string) bool {
	host = strings.ToLower(strings.TrimSpace(host))
	host = strings.TrimSuffix(host, ".")
	if host == "localhost" {
		return true
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.IsLoopback()
	}
	return false
}

// ProviderReady melaporkan apakah provider siap dipanggil backend:
// provider lokal (loopback, mis. Ollama/LM Studio) siap TANPA API key;
// provider jauh wajib punya key. Inilah logika hasKey yang benar untuk
// frontend: hasKey mentah dari secret store membuat provider lokal
// tidak pernah dipanggil dan jawaban template lokal menyamar sebagai
// jawaban model (audit 2027-01-01 P0).
func ProviderReady(baseURL, apiKey string) bool {
	if strings.TrimSpace(apiKey) != "" {
		_, err := validateBaseURL(baseURL)
		return err == nil
	}
	return IsLocalBaseURL(baseURL)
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
var chatIDRe = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)

func validateRequest(req Request) error {
	if req.ID != "" && !chatIDRe.MatchString(req.ID) {
		return fmt.Errorf("id chat tidak valid: %q", req.ID)
	}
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
	if len(req.ProjectPath) > 4096 {
		return errors.New("path proyek terlalu panjang")
	}
	if len(req.ProjectName) > 256 {
		return errors.New("nama proyek terlalu panjang (maks 256 karakter)")
	}
	if len(req.ApprovedSensitiveFiles) > 64 {
		return errors.New("terlalu banyak file sensitif yang disetujui (maks 64)")
	}
	for _, rel := range req.ApprovedSensitiveFiles {
		if len(rel) > 1024 {
			return errors.New("path file sensitif yang disetujui terlalu panjang")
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
	// ToolCalls terisi pada pesan assistant yang memanggil tool (v2.4.0);
	// Content nil menjadi null sesuai format OpenAI.
	ToolCalls []toolCall `json:"tool_calls,omitempty"`
	// ToolCallID terisi pada pesan role "tool" (hasil tool, v2.4.0).
	ToolCallID string `json:"tool_call_id,omitempty"`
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

// Kode error provider terstruktur (v2.5.1). Frontend menerjemahkan
// berdasarkan kode ini, bukan mengurai teks pesan:
//   - "http_<status>"  penolakan HTTP provider (401/403/404/429/5xx...)
//   - "timeout"        batas per permintaan / total / konteks tercapai
//   - "cancelled"      dibatalkan pengguna (Stop)
//   - "network"        tidak bisa menghubungi / membaca respons provider
//   - "provider_error" provider mengembalikan field error (SSE/JSON 200)
//   - "invalid_response" respons tidak dikenali / terlalu besar / kosong
//   - "missing_api_key"  API key belum diatur
//   - "invalid_request"  konfigurasi/permintaan tidak valid (base URL dll)
//
// Pesan error chat diawali "[provider:<kode>]" agar tetap terstruktur
// saat melewati binding Wails sebagai string; event chat:<id> juga
// membawa field code/status/retryAfterSeconds terpisah (lihat app.go).
func httpErrorCode(status int) string { return fmt.Sprintf("http_%d", status) }

// providerError adalah penolakan HTTP dari provider; snippet sudah
// dibersihkan dari API key. Dipakai untuk memutuskan retry tanpa
// reasoning_effort / fallback tools.
type providerError struct {
	status     int
	snippet    string
	retryAfter int // detik dari header Retry-After, 0 bila tidak ada
}

func (e *providerError) Error() string {
	msg := fmt.Sprintf("[provider:%s] provider menolak (HTTP %d)", httpErrorCode(e.status), e.status)
	if e.snippet != "" {
		msg += ": " + e.snippet
	}
	if e.retryAfter > 0 {
		msg += fmt.Sprintf(" (coba lagi setelah ±%d detik)", e.retryAfter)
	}
	return msg
}

// providerFailure adalah kegagalan provider non-HTTP berkode terstruktur.
type providerFailure struct {
	code    string
	status  int
	retry   int
	message string
}

func (e *providerFailure) Error() string {
	return fmt.Sprintf("[provider:%s] %s", e.code, e.message)
}

func failf(code, format string, args ...any) error {
	return &providerFailure{code: code, message: fmt.Sprintf(format, args...)}
}

// ErrorInfo mengekstrak kode/status/Retry-After terstruktur dari error
// chat. Kode kosong berarti error bukan kegagalan provider (mis. validasi
// lokal); frontend menampilkan pesan apa adanya untuk yang itu.
func ErrorInfo(err error) (code string, status int, retryAfterSeconds int) {
	if err == nil {
		return "", 0, 0
	}
	var perr *providerError
	if errors.As(err, &perr) {
		return httpErrorCode(perr.status), perr.status, perr.retryAfter
	}
	var pfail *providerFailure
	if errors.As(err, &pfail) {
		return pfail.code, pfail.status, pfail.retry
	}
	if errors.Is(err, errRequestTimeout) || errors.Is(err, context.DeadlineExceeded) {
		return "timeout", 0, 0
	}
	if errors.Is(err, context.Canceled) {
		return "cancelled", 0, 0
	}
	return "", 0, 0
}

// parseRetryAfter membaca header Retry-After (detik atau tanggal HTTP),
// dijepit 0..3600 detik. 0 berarti tidak ada/tidak valid.
func parseRetryAfter(h http.Header) int {
	v := strings.TrimSpace(h.Get("Retry-After"))
	if v == "" {
		return 0
	}
	if secs, err := strconv.Atoi(v); err == nil {
		if secs < 0 {
			return 0
		}
		if secs > 3600 {
			return 3600
		}
		return secs
	}
	if when, err := http.ParseTime(v); err == nil {
		secs := int(time.Until(when).Seconds())
		if secs > 0 && secs <= 3600 {
			return secs
		}
	}
	return 0
}

// ctxFailureCode mengklasifikasikan error context menjadi kode terstruktur.
func ctxFailureCode(err error) string {
	if errors.Is(err, context.DeadlineExceeded) {
		return "timeout"
	}
	return "cancelled"
}

// redactErr membersihkan API key dari pesan error provider sambil
// mempertahankan kode terstrukturnya.
func redactErr(err error, apiKey string) error {
	if err == nil || strings.TrimSpace(apiKey) == "" || !strings.Contains(err.Error(), strings.TrimSpace(apiKey)) {
		return err
	}
	code, status, retry := ErrorInfo(err)
	msg := redactSecret(err.Error(), apiKey)
	// Buang awalan "[provider:<kode>] " lama; providerFailure menambahkannya lagi.
	if code != "" {
		msg = strings.TrimPrefix(msg, "[provider:"+code+"] ")
		return &providerFailure{code: code, status: status, retry: retry, message: msg}
	}
	return errors.New(msg)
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
// reasoning_effort, atau bila konteks proyek jatuh ke mode fallback.
// Pemanggil lama (Board) tetap memakai tanda tangan ini; tanpa callback
// izin, file sensitif tidak dibaca dan penulisan file selalu ditolak.
func (c *Client) CompleteDetailed(ctx context.Context, req Request, apiKey string, onChunk func(string)) (string, string, error) {
	res, err := c.CompleteWithProject(ctx, req, apiKey, Options{
		OnEvent: func(ev Event) {
			if ev.Type == "chunk" && onChunk != nil {
				onChunk(ev.Data)
			}
		},
	})
	return res.Text, res.Note, err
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
					return sb.String(), failf("provider_error", "provider error: %s", chunk.Error.Message)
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
			return sb.String(), failf("network", "membaca stream provider: %s", readErr)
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
	fail := func(code string, status, retry int, msg string) ModelsResult {
		return ModelsResult{OK: false, Models: []string{}, Message: msg,
			Code: code, Status: status, RetryAfterSeconds: retry}
	}
	base, err := validateBaseURL(baseURL)
	if err != nil {
		return fail("invalid_request", 0, 0, err.Error())
	}
	if strings.TrimSpace(apiKey) == "" && !isLocalBase(base) {
		return fail("missing_api_key", 0, 0, "API key belum tersimpan. Isi API key lalu simpan, baru ambil daftar model.")
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/models", nil)
	if err != nil {
		return fail("invalid_request", 0, 0, "Base URL provider tidak bisa dipakai: "+err.Error())
	}
	setAuthHeaders(httpReq.Header, apiKey)
	httpReq.Header.Set("Accept", "application/json")
	resp, err := c.httpClient().Do(httpReq)
	if err != nil {
		if ctx.Err() != nil {
			return fail(ctxFailureCode(ctx.Err()), 0, 0, "Mengambil daftar model dibatalkan atau kehabisan waktu (15 detik). Periksa koneksi dan Base URL.")
		}
		return fail("network", 0, 0, "Tidak bisa menghubungi provider untuk daftar model: "+redactSecret(err.Error(), apiKey))
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxModelsBytes))
	if err != nil {
		if ctx.Err() != nil {
			return fail(ctxFailureCode(ctx.Err()), 0, 0, "Mengambil daftar model dibatalkan atau kehabisan waktu (15 detik). Periksa koneksi dan Base URL.")
		}
		return fail("network", 0, 0, "Gagal membaca respons daftar model dari provider: "+redactSecret(err.Error(), apiKey))
	}
	if resp.StatusCode != http.StatusOK {
		snippet := redactSecret(strings.TrimSpace(string(data)), apiKey)
		if len(snippet) > 300 {
			snippet = snippet[:300]
		}
		retry := parseRetryAfter(resp.Header)
		if snippet == "" {
			return fail(httpErrorCode(resp.StatusCode), resp.StatusCode, retry,
				fmt.Sprintf("Provider menolak permintaan daftar model (HTTP %d). Periksa Base URL dan API key, atau isi nama model manual.", resp.StatusCode))
		}
		return fail(httpErrorCode(resp.StatusCode), resp.StatusCode, retry,
			fmt.Sprintf("Provider menolak permintaan daftar model (HTTP %d): %s", resp.StatusCode, snippet))
	}
	models, err := parseModels(data)
	if err != nil {
		return fail("invalid_response", resp.StatusCode, 0, "Respons daftar model dari provider tidak dikenali (bukan format OpenAI-compatible). Isi nama model manual.")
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
		return TestResult{OK: false, Message: res.Message, Code: res.Code,
			Status: res.Status, RetryAfterSeconds: res.RetryAfterSeconds}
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
	fail := func(code string, status, retry int, msg string) ImageResult {
		return ImageResult{OK: false, Message: msg, Code: code, Status: status, RetryAfterSeconds: retry}
	}
	model := strings.TrimSpace(req.Model)
	if model == "" {
		return fail("invalid_request", 0, 0, "Model gambar belum diisi. Isi nama model gambar di Settings → Providers (mis. model image provider Anda), lalu coba lagi.")
	}
	if len(model) > maxModelNameBytes {
		return fail("invalid_request", 0, 0, fmt.Sprintf("Nama model gambar terlalu panjang (maks %d karakter).", maxModelNameBytes))
	}
	prompt := strings.TrimSpace(req.Prompt)
	if prompt == "" {
		return fail("invalid_request", 0, 0, "Prompt gambar kosong. Tulis deskripsi gambar yang ingin dibuat.")
	}
	if len(prompt) > maxPromptBytes {
		return fail("invalid_request", 0, 0, fmt.Sprintf("Prompt gambar terlalu panjang (maks %d byte); persingkat deskripsinya.", maxPromptBytes))
	}
	base, err := validateBaseURL(req.BaseURL)
	if err != nil {
		return fail("invalid_request", 0, 0, err.Error())
	}
	if strings.TrimSpace(apiKey) == "" && !isLocalBase(base) {
		return fail("missing_api_key", 0, 0, "API key belum diatur; isi di Settings → Providers")
	}
	payload, err := json.Marshal(map[string]any{
		"model":  model,
		"prompt": prompt,
		"n":      1,
	})
	if err != nil {
		return fail("invalid_request", 0, 0, "Permintaan gambar tidak bisa disusun: "+err.Error())
	}
	ctx, cancel := context.WithTimeout(ctx, imageTimeout)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/images/generations", bytes.NewReader(payload))
	if err != nil {
		return fail("invalid_request", 0, 0, "Base URL provider tidak bisa dipakai: "+err.Error())
	}
	httpReq.Header.Set("Content-Type", "application/json")
	setAuthHeaders(httpReq.Header, apiKey)
	httpReq.Header.Set("Accept", "application/json")
	resp, err := c.httpClient().Do(httpReq)
	if err != nil {
		if ctx.Err() != nil {
			return fail(ctxFailureCode(ctx.Err()), 0, 0, "Membuat gambar dibatalkan atau kehabisan waktu (2 menit). Periksa koneksi dan Base URL, lalu coba lagi.")
		}
		return fail("network", 0, 0, "Tidak bisa menghubungi provider untuk membuat gambar: "+redactSecret(err.Error(), apiKey))
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxImageResponseBytes+1))
	if err != nil {
		if ctx.Err() != nil {
			return fail(ctxFailureCode(ctx.Err()), 0, 0, "Membuat gambar dibatalkan atau kehabisan waktu (2 menit). Periksa koneksi dan Base URL, lalu coba lagi.")
		}
		return fail("network", 0, 0, "Gagal membaca respons gambar dari provider: "+redactSecret(err.Error(), apiKey))
	}
	if len(data) > maxImageResponseBytes {
		return fail("invalid_response", resp.StatusCode, 0, fmt.Sprintf("Respons gambar dari provider terlalu besar (maks %d MB).", maxImageResponseBytes>>20))
	}
	if resp.StatusCode != http.StatusOK {
		snippet := redactSecret(strings.TrimSpace(string(data)), apiKey)
		if len(snippet) > 300 {
			snippet = snippet[:300]
		}
		retry := parseRetryAfter(resp.Header)
		if snippet == "" {
			return fail(httpErrorCode(resp.StatusCode), resp.StatusCode, retry,
				fmt.Sprintf("Provider menolak permintaan gambar (HTTP %d). Periksa Base URL, API key, dan nama model gambar.", resp.StatusCode))
		}
		return fail(httpErrorCode(resp.StatusCode), resp.StatusCode, retry,
			fmt.Sprintf("Provider menolak permintaan gambar (HTTP %d): %s", resp.StatusCode, snippet))
	}
	var parsed struct {
		Data []struct {
			B64JSON string `json:"b64_json"`
			URL     string `json:"url"`
		} `json:"data"`
	}
	if err := json.Unmarshal(data, &parsed); err != nil || len(parsed.Data) == 0 {
		return fail("invalid_response", resp.StatusCode, 0, "Respons gambar dari provider tidak dikenali (bukan format OpenAI-compatible data[0].b64_json/url). Periksa apakah model ini memang model gambar.")
	}
	first := parsed.Data[0]
	if b64 := strings.TrimSpace(first.B64JSON); b64 != "" {
		if _, err := base64.StdEncoding.DecodeString(b64); err != nil {
			return fail("invalid_response", resp.StatusCode, 0, "Provider mengembalikan data gambar (b64_json) yang rusak dan tidak bisa dibaca.")
		}
		return ImageResult{OK: true, Image: "data:image/png;base64," + b64}
	}
	if imgURL := strings.TrimSpace(first.URL); imgURL != "" {
		u, err := url.Parse(imgURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https" && u.Scheme != "data") {
			return fail("invalid_response", resp.StatusCode, 0, "Provider mengembalikan URL gambar yang tidak valid.")
		}
		return ImageResult{OK: true, Image: imgURL}
	}
	return fail("invalid_response", resp.StatusCode, 0, "Provider tidak mengembalikan gambar (data kosong). Periksa apakah model ini memang model gambar.")
}
