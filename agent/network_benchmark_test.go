package main

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"testing"
)

// The kernel adapter is in-memory. The metric counts actual planned kernel
// changes on an unchanged table, independent of CPU or filesystem speed.
func BenchmarkIPRuleReapply(b *testing.B) {
	for _, count := range []int{128, 1024} {
		b.Run(fmt.Sprint(count), func(b *testing.B) {
			rules := make([]ipRuleInput, count)
			installed := make([]map[string]any, count)
			for i := range rules {
				rules[i] = ipRuleInput{Priority: int64(10000 + i), Source: fmt.Sprintf("198.18.%d.%d/32", i/256, i%256), Table: 200}
				installed[i] = map[string]any{"priority": rules[i].Priority, "src": rules[i].Source, "table": rules[i].Table}
			}
			data, err := json.Marshal(installed)
			if err != nil {
				b.Fatal(err)
			}
			mutations := 0
			listing := string(data)
			manager := ipRuleManager{path: filepath.Join(b.TempDir(), "state.json"), nodeID: "fixture", run: func(_ context.Context, args []string) commandResult {
				if len(args) == 11 {
					mutations++
				}
				if len(args) == 4 && args[0] == "-j" {
					return commandResult{ok: true, stdout: listing}
				}
				return commandResult{ok: true}
			}}
			if err := manager.save(ipRuleState{Version: 1, NodeID: "fixture", Rules: rules}); err != nil {
				b.Fatal(err)
			}
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if err := manager.apply(context.Background(), rules, rules); err != nil {
					b.Fatal(err)
				}
			}
			b.ReportMetric(float64(mutations)/float64(b.N), "mutations/op")
		})
	}
}
