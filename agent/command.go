package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"time"
)

type commandResult struct {
	stdout string
	stderr string
	code   any
	ok     bool
}

func commandBinary(name string) string {
	for _, candidate := range []string{"/usr/sbin/" + name, "/usr/bin/" + name, name} {
		if candidate == name {
			return candidate
		}
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate
		}
	}
	return name
}

func runCommand(parent context.Context, executable string, args []string, timeout time.Duration, max int64) commandResult {
	return runCommandInDir(parent, executable, args, timeout, max, "")
}

func runCommandInDir(parent context.Context, executable string, args []string, timeout time.Duration, max int64, directory string) commandResult {
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, commandBinary(executable), args...)
	if directory != "" {
		cmd.Dir = directory
	}
	return runLimited(ctx, cmd, max)
}

func runLimited(ctx context.Context, cmd *exec.Cmd, max int64) commandResult {
	var stdout bytes.Buffer
	writer := &limitedWriter{target: &stdout, remaining: max}
	result := runWithOutput(ctx, cmd, writer, max)
	result.stdout = stdout.String()
	if result.ok && writer.truncated {
		result.ok, result.code, result.stderr = false, "OUTPUT_LIMIT", "command output exceeded limit"
	}
	return result
}

func runWithOutput(ctx context.Context, cmd *exec.Cmd, output io.Writer, max int64) commandResult {
	if err := ctx.Err(); err != nil {
		return commandResult{code: "TIMEOUT", stderr: err.Error()}
	}
	// A child may exit while a descendant keeps one of its pipes open.
	// Waiting indefinitely here would block the next serialized change.
	cmd.WaitDelay = time.Second
	var stderr bytes.Buffer
	cmd.Stdout = output
	diagnostics := &limitedWriter{target: &stderr, remaining: max}
	cmd.Stderr = diagnostics
	err := cmd.Run()
	result := commandResult{stderr: stderr.String(), ok: err == nil}
	if diagnostics.truncated {
		result.stderr += "\n...[birdbox-agent: diagnostics truncated]"
	}
	if ctx.Err() != nil || errors.Is(err, exec.ErrWaitDelay) {
		result.code = "TIMEOUT"
		result.ok = false
	} else if err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			result.code = exit.ExitCode()
		} else {
			result.code = "EXEC_FAILED"
		}
	}
	return result
}

type limitedWriter struct {
	target    *bytes.Buffer
	remaining int64
	truncated bool
}

func (w *limitedWriter) Write(p []byte) (int, error) {
	n := int64(len(p))
	if n > w.remaining {
		n = w.remaining
		w.truncated = true
	}
	_, _ = w.target.Write(p[:n])
	w.remaining -= n
	return len(p), nil
}
