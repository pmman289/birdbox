package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"runtime"
	"strings"
	"syscall"
	"time"
)

var version = "0.1.0"
var buildArch = ""

func handleVersionFlag(args []string) bool {
	if len(args) > 1 && (args[1] == "-version" || args[1] == "--version") {
		fmt.Println(version)
		return true
	}
	return false
}

func main() {
	log.SetFlags(log.LstdFlags | log.LUTC)
	if handleVersionFlag(os.Args) {
		return
	}
	if os.Geteuid() != 0 {
		log.Fatal("birdbox-agent must run as root")
	}
	cfg, err := loadConfig()
	if err != nil {
		log.Fatal(err)
	}
	transport, err := buildTransport()
	if err != nil {
		log.Fatal(err)
	}
	client := NewClientWithTransport(cfg, transport)
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	restoreIPRulesOnStartup(ctx, cfg.NodeID)
	client.serve(ctx, version, sleepContext)
}

func reportedArchitecture() string {
	if buildArch != "" {
		return buildArch
	}
	return runtime.GOARCH
}

func buildTransport() (*http.Transport, error) {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	caFile := strings.TrimSpace(os.Getenv("BIRDBOX_CONTROLLER_CA_FILE"))
	if caFile == "" {
		return transport, nil
	}
	pem, err := os.ReadFile(caFile)
	if err != nil {
		return nil, err
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(pem) {
		return nil, fmt.Errorf("no certificates in %s", caFile)
	}
	transport.TLSClientConfig = &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}
	return transport, nil
}

func sleepContext(ctx context.Context, duration time.Duration) bool {
	t := time.NewTimer(duration)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

type Config struct {
	ControllerURL, NodeID, Token string
	RequireHTTPS                 bool
}

func loadConfig() (Config, error) {
	get := func(name string) string { return strings.TrimSpace(os.Getenv(name)) }
	cfg := Config{ControllerURL: strings.TrimRight(get("BIRDBOX_CONTROLLER_URL"), "/"), NodeID: get("BIRDBOX_NODE_ID"), Token: get("BIRDBOX_AGENT_TOKEN")}
	if cfg.ControllerURL == "" || cfg.NodeID == "" || cfg.Token == "" {
		return cfg, fmt.Errorf("BIRDBOX_CONTROLLER_URL, BIRDBOX_NODE_ID and BIRDBOX_AGENT_TOKEN are required")
	}
	base, err := url.Parse(cfg.ControllerURL)
	if err != nil || (base.Scheme != "https" && base.Scheme != "http") || base.Hostname() == "" || base.User != nil || base.ForceQuery || base.RawQuery != "" || strings.Contains(cfg.ControllerURL, "#") {
		return cfg, fmt.Errorf("BIRDBOX_CONTROLLER_URL must be an HTTP(S) base URL without credentials, query or fragment")
	}
	cfg.RequireHTTPS = strings.EqualFold(get("BIRDBOX_AGENT_REQUIRE_HTTPS"), "true")
	if cfg.RequireHTTPS && base.Scheme != "https" {
		return cfg, fmt.Errorf("BIRDBOX_CONTROLLER_URL must use https when BIRDBOX_AGENT_REQUIRE_HTTPS=true")
	}
	return cfg, nil
}
