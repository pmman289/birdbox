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
