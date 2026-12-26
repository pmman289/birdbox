package main

import (
	"bytes"
	"fmt"
	"regexp"
	"strings"
)

var activeDeviceProtocol = regexp.MustCompile(`(?m)^\s*protocol\s+device(?:\s+[A-Za-z_][A-Za-z0-9_]*)?\s*\{`)

// BIRD comments are removed before checking declarations so commented
// examples cannot make an Include node appear ready. Strings are preserved
// because a quoted value may contain comment-like characters.
func stripBirdComments(source string) string {
	var out strings.Builder
	inBlock, quoted, escaped := false, false, false
	for i := 0; i < len(source); i++ {
		ch := source[i]
		if inBlock {
			if ch == '*' && i+1 < len(source) && source[i+1] == '/' {
				inBlock = false
				i++
				out.WriteString("  ")
			} else if ch == '\n' {
				out.WriteByte('\n')
			} else {
				out.WriteByte(' ')
			}
			continue
		}
		if quoted {
			out.WriteByte(ch)
			if escaped {
				escaped = false
			} else if ch == '\\' {
				escaped = true
			} else if ch == '"' {
				quoted = false
			}
			continue
		}
		if ch == '"' {
			quoted = true
			out.WriteByte(ch)
			continue
		}
		if ch == '/' && i+1 < len(source) && source[i+1] == '*' {
			inBlock = true
			i++
			out.WriteString("  ")
			continue
		}
		if ch == '/' && i+1 < len(source) && source[i+1] == '/' || ch == '#' {
			for i < len(source) && source[i] != '\n' {
				i++
			}
			if i < len(source) {
				out.WriteByte('\n')
			}
			continue
		}
		out.WriteByte(ch)
	}
	return out.String()
}

// replaceActiveBirdInclude replaces only an active BIRD include directive.
// A plain byte search is unsafe here because generated.conf may be mentioned
// in a commented example; the preflight must not treat that as an include.
func replaceActiveBirdInclude(source []byte, target, replacement string) ([]byte, bool) {
	out, matched := rewriteBirdIncludes(source, map[string]string{target: replacement})
	return out, matched[target]
}

// Rewrite all resource paths in one pass, regardless of the number of IRR sets.
func rewriteBirdIncludes(source []byte, replacements map[string]string) ([]byte, map[string]bool) {
	matched := make(map[string]bool)
	if len(replacements) == 0 {
		return source, matched
	}
	var out bytes.Buffer
	last := 0
	isWord := func(value byte) bool {
		return value == '_' || value >= 'a' && value <= 'z' || value >= 'A' && value <= 'Z' || value >= '0' && value <= '9'
	}
	for i := 0; i < len(source); {
		if source[i] == '#' || (source[i] == '/' && i+1 < len(source) && source[i+1] == '/') {
			for i < len(source) && source[i] != '\n' {
				i++
			}
			continue
		}
		if source[i] == '/' && i+1 < len(source) && source[i+1] == '*' {
			i += 2
			for i+1 < len(source) && !(source[i] == '*' && source[i+1] == '/') {
				i++
			}
			if i+1 < len(source) {
				i += 2
			}
			continue
		}
		if source[i] == '"' {
			i++
			for i < len(source) {
				if source[i] == '\\' {
					i += 2
					continue
				}
				if source[i] == '"' {
					i++
					break
				}
				i++
			}
			continue
		}
		if i+7 <= len(source) && string(source[i:i+7]) == "include" &&
			(i == 0 || !isWord(source[i-1])) && (i+7 == len(source) || !isWord(source[i+7])) {
			j := i + 7
			for j < len(source) && (source[j] == ' ' || source[j] == '\t' || source[j] == '\r' || source[j] == '\n') {
				j++
			}
			if j < len(source) && source[j] == '"' {
				quoteStart := j
				j++
				for j < len(source) {
					if source[j] == '\\' {
						j += 2
						continue
					}
					if source[j] == '"' {
						break
					}
					j++
				}
				if j < len(source) {
					value := string(source[quoteStart+1 : j])
					if replacement, ok := replacements[value]; ok {
						matched[value] = true
						if value != replacement {
							out.Write(source[last : quoteStart+1])
							out.WriteString(replacement)
							last = j
						}
					}
					i = j + 1
					continue
				}
			}
		}
		i++
	}
	if last == 0 {
		return source, matched
	}
	out.Write(source[last:])
	return out.Bytes(), matched
}

// Recheck the actual main file before each include deployment. It may have
// changed since staging, and a detached generated file can still parse.
func requireIncludeConfig(mainConfig, generated string) error {
	data, err := readBirdFile(mainConfig, true)
	if err != nil {
		return err
	}
	if !activeDeviceProtocol.MatchString(stripBirdComments(string(data))) {
		return fmt.Errorf("BIRD 主配置缺少活动 protocol device 协议。OSPF/接口发现需要 protocol device，请在主配置中添加 protocol device { }; 后重新预检")
	}
	if _, found := replaceActiveBirdInclude(data, generated, generated); !found {
		return fmt.Errorf("BIRD 主配置缺少活动 Include：%s", generated)
	}
	return nil
}
