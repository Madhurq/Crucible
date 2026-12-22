package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

func TestEndpoints(t *testing.T) {
	mux := newMux()
	for _, tc := range []struct {
		method, path string
		status       int
		body         string
	}{
		{"GET", "/health", 200, `{"status":"ok"}`},
		{"GET", "/fast", 200, `{"ok":true,"mode":"fast"}`},
		{"GET", "/slow?ms=1", 200, `{"slept_ms":1}`},
		{"GET", "/slow?ms=0", 200, `{"slept_ms":0}`},
		{"GET", "/cpu-burn?ms=0", 200, `{"burned_ms":0,"iterations":0}`},
	} {
		t.Run(tc.path, func(t *testing.T) {
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, httptest.NewRequest(tc.method, tc.path, nil))
			var got, want map[string]any
			if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal([]byte(tc.body), &want); err != nil {
				t.Fatal(err)
			}
			if w.Code != tc.status || w.Header().Get("Content-Type") != "application/json" || len(got) != len(want) {
				t.Fatalf("status = %d, body = %v", w.Code, got)
			}
			for key, value := range want {
				if got[key] != value {
					t.Fatalf("%s = %v, want %v", key, got[key], value)
				}
			}
		})
	}
}

func TestQueryBounds(t *testing.T) {
	for _, tc := range []struct {
		input string
		want  int
	}{
		{"12", 12}, {"bad", 500}, {"-1", 500}, {"99999", 10000}, {"999999999999999999999999", 500},
	} {
		r := httptest.NewRequest("GET", "/slow?ms="+tc.input, nil)
		if got := queryInt(r, "ms", 500, 10000); got != tc.want {
			t.Errorf("input %q: got %d, want %d", tc.input, got, tc.want)
		}
	}
}

func TestCPUBurn(t *testing.T) {
	w := httptest.NewRecorder()
	newMux().ServeHTTP(w, httptest.NewRequest("GET", "/cpu-burn?ms=20", nil))
	var body struct {
		Burned     int    `json:"burned_ms"`
		Iterations uint64 `json:"iterations"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || w.Code != 200 || body.Burned != 20 || body.Iterations == 0 {
		t.Fatalf("status = %d, body = %s, error = %v", w.Code, w.Body, err)
	}
}

type observedContext struct {
	context.Context
	once    sync.Once
	entered chan struct{}
}

func (c *observedContext) Done() <-chan struct{} {
	c.once.Do(func() { close(c.entered) })
	return c.Context.Done()
}

func TestCanceledRequests(t *testing.T) {
	for _, path := range []string{"/slow?ms=10000", "/cpu-burn?ms=10000"} {
		t.Run(path, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			observed := &observedContext{Context: ctx, entered: make(chan struct{})}
			req := httptest.NewRequest(http.MethodGet, path, nil).WithContext(observed)
			w := httptest.NewRecorder()
			done := make(chan struct{})
			go func() {
				newMux().ServeHTTP(w, req)
				close(done)
			}()
			select {
			case <-observed.entered:
			case <-time.After(time.Second):
				t.Fatal("request did not start")
			}
			cancel()
			select {
			case <-done:
				if w.Body.Len() != 0 {
					t.Fatalf("unexpected response: %s", w.Body)
				}
			case <-time.After(time.Second):
				t.Fatal("request did not stop")
			}
		})
	}
}

func TestMemoryEndpoints(t *testing.T) {
	mux := newMux()
	defer mux.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("POST", "/mem-reset", nil))
	mux.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("POST", "/mem-reset", nil))
	for _, tc := range []struct {
		path                string
		status, size, count int
	}{
		{"/mem-leak?mb=1", 200, 1, 1},
		{"/mem-leak?mb=0", 400, 1, 1},
		{"/mem-reset", 200, 0, 0},
	} {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest("POST", tc.path, nil))
		retainedMu.Lock()
		size, count := retainedSize, len(retained)
		retainedMu.Unlock()
		if w.Code != tc.status || size != tc.size || count != tc.count {
			t.Fatalf("%s: status %d, size %d, count %d", tc.path, w.Code, size, count)
		}
	}
}
