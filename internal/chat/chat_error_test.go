package chat

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// Error provider harus membawa status HTTP terstruktur (code + status +
// Retry-After) agar frontend bisa menerjemahkannya, tanpa membocorkan
// API key yang digemakan provider di body error.
func TestProviderErrorTerstruktur(t *testing.T) {
	const key = "sk-rahasia-jangan-bocor"
	for _, status := range []int{401, 403, 404, 429, 500, 503} {
		t.Run(fmt.Sprintf("HTTP%d", status), func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if status == 429 || status == 503 {
					w.Header().Set("Retry-After", "17")
				}
				w.WriteHeader(status)
				fmt.Fprintf(w, `{"error":{"message":"gagal untuk key %s"}}`, key)
			}))
			defer srv.Close()
			c := NewClient()
			_, err := c.Complete(context.Background(), Request{
				ID: "1", BaseURL: srv.URL + "/v1", Model: "model-a",
				Messages: []Message{{Role: "user", Content: "hai"}},
			}, key, nil)
			if err == nil {
				t.Fatal("harus error")
			}
			wantCode := fmt.Sprintf("http_%d", status)
			if !strings.Contains(err.Error(), "[provider:"+wantCode+"]") {
				t.Fatalf("error harus berawalan kode terstruktur %s: %v", wantCode, err)
			}
			if !strings.Contains(err.Error(), fmt.Sprintf("HTTP %d", status)) {
				t.Fatalf("error harus menyebut status HTTP: %v", err)
			}
			if strings.Contains(err.Error(), key) {
				t.Fatalf("API key bocor di error: %v", err)
			}
			code, gotStatus, retry := ErrorInfo(err)
			if code != wantCode || gotStatus != status {
				t.Fatalf("ErrorInfo = %q,%d mau %q,%d", code, gotStatus, wantCode, status)
			}
			if (status == 429 || status == 503) && retry != 17 {
				t.Fatalf("Retry-After = %d, mau 17", retry)
			}

			// Jalur ListModels/TestConnection: field terstruktur di JSON hasil.
			res := c.ListModels(context.Background(), srv.URL+"/v1", key)
			if res.OK || res.Code != wantCode || res.Status != status {
				t.Fatalf("ListModels = %+v, mau code=%s status=%d", res, wantCode, status)
			}
			if strings.Contains(res.Message, key) {
				t.Fatalf("API key bocor di pesan ListModels: %s", res.Message)
			}
			if (status == 429 || status == 503) && res.RetryAfterSeconds != 17 {
				t.Fatalf("ListModels RetryAfterSeconds = %d, mau 17", res.RetryAfterSeconds)
			}
			tres := c.TestConnection(context.Background(), srv.URL+"/v1", "model-a", key)
			if tres.OK || tres.Code != wantCode || tres.Status != status {
				t.Fatalf("TestConnection = %+v, mau code=%s status=%d", tres, wantCode, status)
			}
			ires := c.GenerateImage(context.Background(), ImageRequest{
				BaseURL: srv.URL + "/v1", Model: "img-a", Prompt: "kucing",
			}, key)
			if ires.OK || ires.Code != wantCode || ires.Status != status {
				t.Fatalf("GenerateImage = %+v, mau code=%s status=%d", ires, wantCode, status)
			}
			if strings.Contains(ires.Message, key) {
				t.Fatalf("API key bocor di pesan GenerateImage: %s", ires.Message)
			}
		})
	}
}

func TestProviderTimeoutTerstruktur(t *testing.T) {
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select { // provider tidak pernah menjawab
		case <-r.Context().Done():
		case <-release:
		}
	}))
	defer func() { close(release); srv.Close() }()
	_, err := NewClient().CompleteWithProject(context.Background(), Request{
		ID: "1", BaseURL: srv.URL + "/v1", Model: "model-a",
		Messages: []Message{{Role: "user", Content: "hai"}},
	}, "sk-test", Options{requestTimeout: 150 * time.Millisecond, totalTimeout: 5 * time.Second})
	if err == nil {
		t.Fatal("harus timeout")
	}
	code, status, _ := ErrorInfo(err)
	if code != "timeout" || status != 0 {
		t.Fatalf("ErrorInfo timeout = %q,%d (err=%v)", code, status, err)
	}
	if !strings.Contains(err.Error(), "[provider:timeout]") {
		t.Fatalf("error timeout harus berkode terstruktur: %v", err)
	}
}

func TestProviderNetworkTerstruktur(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	url := srv.URL
	srv.Close() // koneksi ditolak
	_, err := NewClient().Complete(context.Background(), Request{
		ID: "1", BaseURL: url + "/v1", Model: "model-a",
		Messages: []Message{{Role: "user", Content: "hai"}},
	}, "sk-test", nil)
	if err == nil {
		t.Fatal("harus error jaringan")
	}
	if code, _, _ := ErrorInfo(err); code != "network" {
		t.Fatalf("ErrorInfo network = %q (err=%v)", code, err)
	}
	res := NewClient().ListModels(context.Background(), url+"/v1", "sk-test")
	if res.OK || res.Code != "network" {
		t.Fatalf("ListModels network = %+v", res)
	}
}

// Error di dalam stream SSE / body JSON 200 juga tidak boleh membocorkan key.
func TestProviderStreamErrorTidakBocorKey(t *testing.T) {
	const key = "sk-stream-rahasia"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: {\"error\":{\"message\":\"key %s ditolak\"}}\n\n", key)
	}))
	defer srv.Close()
	_, err := NewClient().Complete(context.Background(), Request{
		ID: "1", BaseURL: srv.URL + "/v1", Model: "model-a",
		Messages: []Message{{Role: "user", Content: "hai"}},
	}, key, nil)
	if err == nil {
		t.Fatal("harus error")
	}
	if strings.Contains(err.Error(), key) {
		t.Fatalf("API key bocor lewat error stream: %v", err)
	}
	if code, _, _ := ErrorInfo(err); code != "provider_error" {
		t.Fatalf("ErrorInfo stream = %q (err=%v)", code, err)
	}
}
