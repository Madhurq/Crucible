package engine

import (
	"archive/tar"
	"bytes"
	"io"
	"reflect"
	"testing"
	"time"
)

type stubEngine struct {
	name      string
	image     string
	types     []string
	spec      ContainerSpec
	buildErr  error
	summary   string
	parseErr  error
	parseArgs []any
}

func (s *stubEngine) Name() string             { return s.name }
func (s *stubEngine) DefaultImage() string     { return s.image }
func (s *stubEngine) SupportedTypes() []string { return append([]string(nil), s.types...) }
func (s *stubEngine) BuildSpec(req Request) (ContainerSpec, error) {
	return s.spec, s.buildErr
}
func (s *stubEngine) ParseSummary(exitCode int64, stdout, stderr string) (string, error) {
	s.parseArgs = []any{exitCode, stdout, stderr}
	return s.summary, s.parseErr
}

func TestRegistry(t *testing.T) {
	registry := NewRegistry()
	listed := registry.List()
	if len(listed) != 2 {
		t.Fatalf("engines = %d, want 2", len(listed))
	}
	if listed[0].Name() != HurlEngineName || listed[1].Name() != K6EngineName {
		t.Fatalf("engine order = %q, %q", listed[0].Name(), listed[1].Name())
	}
	hurl, ok := registry.Get(" HURL ")
	if !ok || hurl.Name() != HurlEngineName {
		t.Fatalf("Get(HURL) = %v, %v", hurl, ok)
	}
	k6, ok := registry.Get("k6")
	if !ok || k6.Name() != K6EngineName {
		t.Fatalf("Get(k6) = %v, %v", k6, ok)
	}
	if _, ok := registry.Get("missing"); ok {
		t.Fatal("Get(missing) unexpectedly succeeded")
	}
	if got := hurl.SupportedTypes(); !reflect.DeepEqual(got, []string{TestTypeSmoke}) {
		t.Fatalf("hurl types = %v", got)
	}
	wantK6Types := []string{TestTypeLoad, TestTypeStress, TestTypeSpike, TestTypeSoak}
	if got := k6.SupportedTypes(); !reflect.DeepEqual(got, wantK6Types) {
		t.Fatalf("k6 types = %v", got)
	}
	if hurl.DefaultImage() != "ghcr.io/orange-opensource/hurl:latest" {
		t.Fatalf("hurl image = %q", hurl.DefaultImage())
	}
	if k6.DefaultImage() != "grafana/k6:2.4.0" {
		t.Fatalf("k6 image = %q", k6.DefaultImage())
	}

	if err := registry.Register(nil); err == nil {
		t.Fatal("Register(nil) succeeded")
	}
	if err := registry.Register(&stubEngine{name: "  ", types: []string{TestTypeSmoke}}); err == nil {
		t.Fatal("Register(empty name) succeeded")
	}
	if err := registry.Register(&stubEngine{name: "empty", types: nil}); err == nil {
		t.Fatal("Register(no types) succeeded")
	}
	if err := registry.Register(&stubEngine{name: "K6", types: []string{TestTypeLoad}}); err == nil {
		t.Fatal("Register(duplicate) succeeded")
	}
	custom := &stubEngine{name: "Custom", image: "example/custom:1", types: []string{TestTypeSmoke}}
	if err := registry.Register(custom); err != nil {
		t.Fatalf("Register(custom): %v", err)
	}
	if got := registry.List(); len(got) != 3 || got[0].Name() != "Custom" || got[1].Name() != HurlEngineName {
		t.Fatalf("List with custom = %v", got)
	}
	found, ok := registry.Get("custom")
	if !ok || found != custom {
		t.Fatalf("Get(custom) = %v, %v", found, ok)
	}
}

func TestBuildInjectionTar(t *testing.T) {
	files := []File{
		{Path: "/tmp/test.hurl", Content: []byte("GET http://demo-api:8080/health\n"), Mode: 0o644},
		{Path: "/tmp/nested/data.txt", Content: []byte("abc")},
	}
	first, err := buildInjectionTar(files)
	if err != nil {
		t.Fatalf("buildInjectionTar: %v", err)
	}
	second, err := buildInjectionTar(files)
	if err != nil {
		t.Fatalf("buildInjectionTar second: %v", err)
	}
	if !bytes.Equal(first, second) {
		t.Fatal("tar archive is not deterministic")
	}

	type entry struct {
		name     string
		mode     int64
		typeflag byte
		content  string
	}
	reader := tar.NewReader(bytes.NewReader(first))
	var entries []entry
	for {
		header, err := reader.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("read tar: %v", err)
		}
		content, err := io.ReadAll(reader)
		if err != nil {
			t.Fatalf("read tar content: %v", err)
		}
		if !header.ModTime.Equal(time.Unix(0, 0).UTC()) {
			t.Fatalf("modtime = %v, want epoch", header.ModTime)
		}
		entries = append(entries, entry{header.Name, header.Mode, header.Typeflag, string(content)})
	}
	want := []entry{
		{"tmp/", 0o755, tar.TypeDir, ""},
		{"tmp/test.hurl", 0o644, tar.TypeReg, "GET http://demo-api:8080/health\n"},
		{"tmp/nested/", 0o755, tar.TypeDir, ""},
		{"tmp/nested/data.txt", 0o644, tar.TypeReg, "abc"},
	}
	if !reflect.DeepEqual(entries, want) {
		t.Fatalf("entries = %#v, want %#v", entries, want)
	}

	empty, err := buildInjectionTar(nil)
	if err != nil || len(empty) != 0 {
		t.Fatalf("empty archive = %d bytes, %v", len(empty), err)
	}

	invalid := [][]File{
		{{Path: "tmp/relative", Content: []byte("x")}},
		{{Path: "/", Content: []byte("x")}},
		{{Path: "/tmp/", Content: []byte("x")}},
		{{Path: "/tmp//file", Content: []byte("x")}},
		{{Path: "/tmp/../etc/passwd", Content: []byte("x")}},
		{{Path: "/tmp/./file", Content: []byte("x")}},
		{{Path: "/tmp\\file", Content: []byte("x")}},
		{{Path: "/tmp/file", Content: []byte("x")}, {Path: "/tmp/file", Content: []byte("y")}},
	}
	for _, tc := range invalid {
		if _, err := buildInjectionTar(tc); err == nil {
			t.Fatalf("buildInjectionTar(%v) succeeded", tc)
		}
	}
}

func TestValidateTargetURL(t *testing.T) {
	for _, raw := range []string{"http://demo-api:8080", "https://example.com/base?x=1"} {
		if _, err := validateTargetURL(raw); err != nil {
			t.Fatalf("validateTargetURL(%q): %v", raw, err)
		}
	}
	for _, raw := range []string{"", "ftp://example.com", "demo-api:8080", "http://", "http://x/a\nb", "http://x/\x00"} {
		if _, err := validateTargetURL(raw); err == nil {
			t.Fatalf("validateTargetURL(%q) succeeded", raw)
		}
	}
}

func TestDecodeConfigRejectsUnknownAndTrailing(t *testing.T) {
	var target hurlConfig
	if err := decodeConfig(`{"checks":[]}`, &target); err != nil {
		t.Fatalf("decodeConfig: %v", err)
	}
	if err := decodeConfig(`{"checks":[],"extra":1}`, &target); err == nil {
		t.Fatal("decodeConfig accepted unknown field")
	}
	if err := decodeConfig(`{"checks":[]} {"checks":[]}`, &target); err == nil {
		t.Fatal("decodeConfig accepted trailing data")
	}
	if err := decodeConfig("", &target); err == nil {
		t.Fatal("decodeConfig accepted empty config")
	}
}
