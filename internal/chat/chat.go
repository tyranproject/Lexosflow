// Package chat memanggil API AI OpenAI-compatible:
// POST {baseURL}/chat/completions (stream SSE) dan GET {baseURL}/models.
// API key diambil pemanggil dari secret store; paket ini tidak menyimpannya.
package chat

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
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

const maxResponseBytes = 8 << 20 // 8 MB

// Client adalah klien API AI; HTTP bisa diganti untuk test.
type Client struct {
	HTTP *http.Client
}

// NewClient membuat Client dengan timeout longgar untuk streaming.
func NewClient() *Client {
	return &Client{HTTP: &http.Client{Timeout: 10 * time.Minute}}
}

func validateBaseURL(baseURL string) (string, error) {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if baseURL == "" {
		return "", errors.New("base URL provider kosong")
	}
	u, err := url.Parse(baseURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", fmt.Errorf("base URL provider tidak valid: %q", baseURL)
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

// isLocalBase melaporkan apakah base URL menunjuk mesin sendiri
// (mis. Ollama lokal yang tidak butuh API key).
func isLocalBase(base string) bool {
	u, err := url.Parse(base)
	if err != nil {
		return false
	}
	host := strings.ToLower(u.Hostname())
	return host == "localhost" || host == "127.0.0.1" || host == "::1"
}

// Complete menjalankan chat streaming; onChunk dipanggil per potongan teks.
// Mengembalikan jawaban final utuh.
func (c *Client) Complete(ctx context.Context, req Request, apiKey string, onChunk func(string)) (string, error) {
	base, err := validateBaseURL(req.BaseURL)
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(req.Model) == "" {
		return "", errors.New("model kosong")
	}
	if len(req.Messages) == 0 {
		return "", errors.New("pesan chat kosong")
	}
	for _, m := range req.Messages {
		switch m.Role {
		case "system", "user", "assistant", "tool":
		default:
			return "", fmt.Errorf("role pesan tidak valid: %q", m.Role)
		}
	}
	if strings.TrimSpace(apiKey) == "" {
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

	resp, err := c.HTTP.Do(httpReq)
	if err != nil {
		return "", fmt.Errorf("menghubungi provider: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return "", fmt.Errorf("provider menolak (HTTP %d): %s", resp.StatusCode, strings.TrimSpace(string(snippet)))
	}
	// Sebagian provider mengabaikan stream dan membalas JSON biasa.
	if strings.Contains(resp.Header.Get("Content-Type"), "application/json") {
		data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
		if err != nil {
			return "", err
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
	return ParseSSE(io.LimitReader(resp.Body, maxResponseBytes), onChunk)
}

// ParseSSE membaca stream SSE OpenAI-compatible: baris "data: {json}" dengan
// choices[0].delta.content, diakhiri "data: [DONE]".
func ParseSSE(r io.Reader, onChunk func(string)) (string, error) {
	var sb strings.Builder
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "[DONE]" {
			break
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
		if err := json.Unmarshal([]byte(data), &chunk); err != nil {
			continue // lewati baris rusak, jangan gagalkan seluruh jawaban
		}
		if chunk.Error != nil && chunk.Error.Message != "" {
			return sb.String(), fmt.Errorf("provider error: %s", chunk.Error.Message)
		}
		if len(chunk.Choices) == 0 {
			continue
		}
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
	if err := sc.Err(); err != nil {
		return sb.String(), fmt.Errorf("membaca stream provider: %w", err)
	}
	return sb.String(), nil
}

// TestConnection memeriksa GET {baseURL}/models (key dipakai bila ada).
func (c *Client) TestConnection(ctx context.Context, baseURL, model, apiKey string) TestResult {
	base, err := validateBaseURL(baseURL)
	if err != nil {
		return TestResult{OK: false, Message: err.Error()}
	}
	if strings.TrimSpace(apiKey) == "" && !isLocalBase(base) {
		return TestResult{OK: false, Message: "API key belum tersimpan. Isi API key lalu klik Simpan key, baru Test Connection."}
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/models", nil)
	if err != nil {
		return TestResult{OK: false, Message: err.Error()}
	}
	setAuthHeaders(httpReq.Header, apiKey)
	resp, err := c.HTTP.Do(httpReq)
	if err != nil {
		return TestResult{OK: false, Message: "Tidak bisa menghubungi provider: " + err.Error()}
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
	if resp.StatusCode != http.StatusOK {
		snippet := strings.TrimSpace(string(data))
		if len(snippet) > 300 {
			snippet = snippet[:300]
		}
		return TestResult{OK: false, Message: fmt.Sprintf("Provider menolak (HTTP %d): %s", resp.StatusCode, snippet)}
	}
	var parsed struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	_ = json.Unmarshal(data, &parsed)
	models := []string{}
	for _, m := range parsed.Data {
		if m.ID != "" {
			models = append(models, m.ID)
		}
		if len(models) >= 200 {
			break
		}
	}
	msg := fmt.Sprintf("Terhubung; %d model tersedia.", len(models))
	if model != "" {
		found := false
		for _, m := range models {
			if m == model {
				found = true
				break
			}
		}
		if len(models) > 0 && !found {
			msg = fmt.Sprintf("Terhubung, tetapi model %q tidak ada di daftar provider (%d model).", model, len(models))
		} else if found {
			msg = fmt.Sprintf("Terhubung; model %q tersedia.", model)
		}
	}
	return TestResult{OK: true, Message: msg, Models: models}
}
