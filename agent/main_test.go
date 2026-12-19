package main

import "testing"

func TestHandleVersionFlag(t *testing.T) {
	if !handleVersionFlag([]string{"birdbox-agent", "--version"}) {
		t.Fatal("--version must be handled before loading configuration")
	}
	if handleVersionFlag([]string{"birdbox-agent"}) {
		t.Fatal("normal startup must not be treated as version output")
	}
}

func TestLoadConfigValidatesControllerBase(t *testing.T) {
	t.Setenv("BIRDBOX_NODE_ID", "test-node")
	t.Setenv("BIRDBOX_AGENT_TOKEN", "test-token")
	t.Setenv("BIRDBOX_AGENT_REQUIRE_HTTPS", "true")
	for _, raw := range []string{"http://controller.test", "https:///path", "https://:443", "https://controller.test/?x=y", "https://controller.test#fragment", "https://user:pass@controller.test"} {
		t.Setenv("BIRDBOX_CONTROLLER_URL", raw)
		if _, err := loadConfig(); err == nil {
			t.Errorf("accepted invalid controller %q", raw)
		}
	}
	t.Setenv("BIRDBOX_CONTROLLER_URL", "https://[::1]:443/birdbox/")
	if cfg, err := loadConfig(); err != nil || cfg.ControllerURL != "https://[::1]:443/birdbox" || !cfg.RequireHTTPS {
		t.Errorf("valid controller base failed: %v", err)
	}
	t.Setenv("BIRDBOX_AGENT_REQUIRE_HTTPS", "false")
	t.Setenv("BIRDBOX_CONTROLLER_URL", "http://controller.test")
	if _, err := loadConfig(); err != nil {
		t.Fatal(err)
	}
}
