package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"runtime"
	"strconv"
	"sync"
	"syscall"
	"time"
)

var (
	retainedMu   sync.Mutex
	retained     [][]byte
	retainedSize int
)

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// queryInt parses ?key=<n>, clamping to [0, max] and falling back on invalid input.
func queryInt(r *http.Request, key string, fallback, max int) int {
	n, err := strconv.Atoi(r.URL.Query().Get(key))
	if err != nil || n < 0 {
		return fallback
	}
	if n > max {
		return max
	}
	return n
}

func newMux() *http.ServeMux {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"status": "ok"})
	})

	mux.HandleFunc("GET /fast", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "mode": "fast"})
	})

	mux.HandleFunc("GET /slow", func(w http.ResponseWriter, r *http.Request) {
		ms := queryInt(r, "ms", 500, 10000)
		timer := time.NewTimer(time.Duration(ms) * time.Millisecond)
		defer timer.Stop()
		select {
		case <-timer.C:
		case <-r.Context().Done():
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"slept_ms": ms})
	})

	mux.HandleFunc("GET /cpu-burn", func(w http.ResponseWriter, r *http.Request) {
		ms := queryInt(r, "ms", 200, 10000)
		deadline := time.Now().Add(time.Duration(ms) * time.Millisecond)
		var iterations uint64
		for time.Now().Before(deadline) {
			select {
			case <-r.Context().Done():
				return
			default:
			}
			for i := 0; i < 100_000; i++ {
				iterations++
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{"burned_ms": ms, "iterations": iterations})
	})

	mux.HandleFunc("POST /mem-leak", func(w http.ResponseWriter, r *http.Request) {
		mb := queryInt(r, "mb", 10, 1024)
		if mb == 0 {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "mb must be at least 1"})
			return
		}
		buf := make([]byte, mb<<20)
		for i := 0; i < len(buf); i += 4096 {
			buf[i] = 1 // Touch each page so the memory is actually committed.
		}
		retainedMu.Lock()
		retained = append(retained, buf) // Intentional leak for load/chaos testing.
		retainedSize += mb
		total := retainedSize
		retainedMu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"leaked_mb": mb, "retained_mb": total})
	})

	mux.HandleFunc("POST /mem-reset", func(w http.ResponseWriter, _ *http.Request) {
		retainedMu.Lock()
		retained = nil
		retainedSize = 0
		retainedMu.Unlock()
		runtime.GC()
		writeJSON(w, http.StatusOK, map[string]any{"retained_mb": 0, "reset": true})
	})

	return mux
}

func main() {
	mux := newMux()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}
	srv := &http.Server{
		Addr:              ":" + port,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	shutdownDone := make(chan struct{})
	go func() {
		defer close(shutdownDone)
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			log.Printf("graceful shutdown failed: %v", err)
			_ = srv.Close()
		}
	}()

	log.Printf("demo-api listening on :%s", port)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("server error: %v", err)
	}
	<-shutdownDone
}
