package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

const birdRepairMethod = "bird.repair"

// A failed birdc query alone does not mean the daemon is stopped. Require
// positive service evidence and an absent socket before touching files.
func checkBirdStopped(out commandResult, socket string) error {
	fields := make(map[string]string)
	for _, line := range strings.Split(out.stdout, "\n") {
		if key, value, ok := strings.Cut(line, "="); ok {
			fields[key] = value
		}
	}
	if !out.ok || fields["LoadState"] != "loaded" || (fields["ActiveState"] != "inactive" && fields["ActiveState"] != "failed") ||
		(fields["Manager"] != "procd" && (fields["Manager"] != "systemd" || fields["MainPID"] != "0")) {
		return errors.New("离线修复需要先确认绑定的 BIRD 服务已停止")
	}
	if _, err := os.Lstat(socket); !os.IsNotExist(err) {
		return errors.New("控制套接字仍存在或不可核对，拒绝离线修复")
	}
	return nil
}

func birdRepairTask(parent context.Context, params map[string]any, r result) result {
	mode, main, _, _, _, err := birdPaths(params)
	if err != nil || mode != "include" {
		r.Code, r.Stderr = "INVALID_BIRD_INSTANCE", "离线修复仅适用于受管 Include 实例"
		return r
	}
	ready := func(ctx context.Context, socket string) error {
		name, systemd, err := detectBirdService(main, socket)
		if err != nil {
			return err
		}
		return checkBirdStopped(birdServiceCommand(ctx, birdOperation{op: "service-status"}, name, systemd, runCommand), socket)
	}
	return repairBirdFiles(parent, params, main, r, ready, runCommandInDir)
}

func repairBirdFiles(parent context.Context, params map[string]any, main string, r result, ready birdReadiness, parser parserRunner) result {
	// A repair can only re-stage the current inventory; it cannot remove
	// files or apply changes to Linux policy rules.
	phase, _ := params["phase"].(string)
	bundle, err := parseBirdBundle(params)
	id, _ := params["deploymentId"].(string)
	if err != nil || bundle.Main == "" || len(bundle.RemovedResources) > 0 ||
		(phase != "stage" && phase != "apply" && phase != "rollback") || (phase != "stage" && id == "") {
		r.Code, r.Stderr = "INVALID_REPAIR", "离线修复内容或部署阶段无效"
		return r
	}
	if phase == "stage" {
		return stageBirdTaskWith(parent, params, r, ready, parser)
	}
	offline := birdConfigCommands{
		offline: true, ready: ready,
		check: func(ctx context.Context, _, _, socket string) commandResult {
			if err := ready(ctx, socket); err != nil {
				return commandResult{code: "BIRD_CONFIG_BUSY", stderr: err.Error()}
			}
			// A rollback must restore even an invalid, pre-existing file.
			if phase == "rollback" {
				return commandResult{ok: true}
			}
			return parser(ctx, "bird", []string{"-p", "-c", main}, birdConfigureTimeout, maintenanceOutputLimit, filepath.Dir(main))
		},
	}
	return offline.change(parent, params, r, phase == "rollback")
}
