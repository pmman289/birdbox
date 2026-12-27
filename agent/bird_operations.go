package main

import (
	"errors"
	"net/netip"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// The Agent independently reconstructs each command. Never interpret a CLI
// string supplied by the controller, including on legacy-enabled installations.
const (
	birdQueryMethod   = "bird.query"
	birdControlMethod = "bird.control"
	birdCompareMethod = "bird.compare"
	birdPageSize      = 100
)

var birdQueries = map[string]string{
	"status": "show status", "protocols": "show protocols", "details": "show protocols all",
	"interfaces": "show interfaces", "links": "show interfaces summary", "memory": "show memory",
	"symbols": "show symbols", "routes": "show route", "static": "show static", "bfd": "show bfd sessions",
	"ospf": "show ospf", "ospf-interface": "show ospf interface", "ospf-neighbors": "show ospf neighbors",
	"ospf-state": "show ospf state", "ospf-topology": "show ospf topology", "ospf-lsadb": "show ospf lsadb",
	"rip-interfaces": "show rip interfaces", "rip-neighbors": "show rip neighbors", "babel-entries": "show babel entries",
	"babel-interfaces": "show babel interfaces", "babel-neighbors": "show babel neighbors", "babel-routes": "show babel routes",
	"mpls": "show mpls ranges", "config-status": "configure status", "config-check": "configure check", "disk-check": "bird -p",
	"service-status": "service status", "logs": "service logs",
	"roa-check": "eval roa_check", "aspa-check": "eval aspa_check",
}
var birdControls = map[string]string{
	"enable": "enable", "disable": "disable", "restart": "restart", "reload": "reload",
	"reload-in": "reload in", "reload-out": "reload out", "debug": "debug", "mrtdump": "mrtdump",
	"configure": "configure", "configure-soft": "configure soft", "configure-undo": "configure undo",
	"configure-confirm": "configure confirm", "down": "down", "graceful-restart": "graceful restart",
	"service-start": "service start", "service-stop": "service stop", "service-restart": "service restart",
	"service-enable": "service enable", "service-disable": "service disable",
}
var birdSymbolFormat = regexp.MustCompile(`^[a-zA-Z0-9_.:-]{1,64}$`)
var birdInterfaceFormat = regexp.MustCompile(`^[a-zA-Z0-9_.:@-]{1,64}$`)
var birdMessageFormat = regexp.MustCompile(`^[\p{L}\p{N} ._:/()#，。、（）-]+$`)
var birdOptionFormat = regexp.MustCompile(`^[!-~]{1,128}$`)
var birdChannels = []string{"ipv4", "ipv6", "ipv4-mc", "ipv6-mc", "ipv4-mpls", "ipv6-mpls", "ipv6-sadr", "vpn4", "vpn6", "vpn4-mc", "vpn6-mc", "vpn4-mpls", "vpn6-mpls", "roa4", "roa6", "flow4", "flow6", "mpls", "aspa", "neighbors", "pri", "sec"}

type birdOperation struct {
	op, text  string
	lines     string
	page      int
	countOnly bool
}

type birdArguments struct {
	values  map[string]string
	invalid bool
	terms   []string
}

func (a *birdArguments) take(key string) string {
	v := a.values[key]
	delete(a.values, key)
	return v
}

func (a *birdArguments) add(s ...string) { a.terms = append(a.terms, s...) }

func (a *birdArguments) flag(key string) bool {
	return a.choice(key, "yes") != ""
}

func (a *birdArguments) choice(key string, allowed ...string) string {
	v := a.take(key)
	if v != "" && !slices.Contains(allowed, v) {
		a.invalid = true
	}
	return v
}

func (a *birdArguments) number(v string, min, max uint64) string {
	n, err := strconv.ParseUint(v, 10, 32)
	if err != nil || n < min || n > max || strconv.FormatUint(n, 10) != v {
		a.invalid = true
	}
	return v
}

func (a *birdArguments) symbol(v string) string {
	if !birdSymbolFormat.MatchString(v) || strings.EqualFold(v, "all") {
		a.invalid = true
		return ""
	}
	if safeBirdName.MatchString(v) {
		return v
	}
	return "'" + v + "'"
}

func (a *birdArguments) protocol(required bool) string {
	v := a.take("protocol")
	if v == "" && !required {
		return ""
	}
	return a.symbol(v)
}

func (a *birdArguments) addProtocol(iface bool) {
	if v := a.protocol(false); v != "" {
		a.add(v)
	}
	if iface {
		a.addInterface(false)
	}
}

func (a *birdArguments) addInterface(bfd bool) {
	if v := a.take("interface"); v != "" {
		if !birdInterfaceFormat.MatchString(v) {
			a.invalid = true
		}
		if bfd {
			a.add("interface")
		}
		a.add(`"` + v + `"`)
	}
}

func (a *birdArguments) address(v string, prefixOnly, ipOnly bool) string {
	ip, err := netip.ParseAddr(v)
	_, errPrefix := netip.ParsePrefix(v)
	if (prefixOnly || err != nil || ip.Zone() != "") && (ipOnly || errPrefix != nil) {
		a.invalid = true
	}
	return v
}

func (a *birdArguments) ospfID(v string) string {
	if ip, err := netip.ParseAddr(v); err == nil && ip.Is4() {
		return v
	}
	return a.number(v, 0, 4294967295)
}

func (a *birdArguments) routeFilter() {
	filter, kind, value := a.take("filter"), a.take("predicate"), a.take("word")
	if filter != "" {
		a.add("filter", a.symbol(filter))
	}
	if kind == "" && value == "" {
		return
	}
	if filter != "" || value == "" {
		a.invalid = true
		return
	}
	switch kind {
	case "as-path":
		a.add("where bgp_path ~ [= *", a.number(value, 1, 4294967295), "* =]")
	case "from":
		a.add("where from =", a.address(value, false, true))
	case "preference":
		a.add("where preference =", a.number(value, 0, 65535))
	case "community", "large-community":
		parts := strings.Split(value, ":")
		n, max, attr := 2, uint64(65535), "bgp_community"
		if kind == "large-community" {
			n, max, attr = 3, 4294967295, "bgp_large_community"
		}
		if len(parts) != n {
			a.invalid = true
			return
		}
		for _, v := range parts {
			a.number(v, 0, max)
		}
		a.add("where ("+strings.Join(parts, ",")+") ~", attr)
	default:
		a.invalid = true
	}
}

func (a *birdArguments) routes(task *birdOperation) {
	target, match := a.take("target"), a.choice("match", "exact", "for", "in")
	if target != "" {
		if match == "" {
			match = "for"
		}
		if match != "exact" {
			a.add(match)
		}
		a.add(a.address(target, match != "for", false))
	} else if match != "" {
		a.invalid = true
	}
	table, view, peer := a.take("table"), a.choice("view", "export", "exported", "preexport", "noexport"), a.take("peer")
	channelTable, channel := a.choice("channelTable", "import", "export"), a.choice("channel", birdChannels...)
	if channelTable != "" && (table != "" || view != "" || channel == "") || (view != "" || channelTable != "") != (peer != "") || channel != "" && peer == "" {
		a.invalid = true
		return
	}
	if peer != "" {
		peer = a.symbol(peer)
	}
	if channel != "" {
		peer += "." + strings.ReplaceAll(channel, "-", "_")
	}
	if table != "" {
		if table != "all" {
			table = a.symbol(table)
		}
		a.add("table", table)
	}
	if channelTable != "" {
		a.add(channelTable, "table", peer)
	}
	if v := a.take("source"); v != "" {
		a.add("protocol", a.symbol(v))
	}
	if view != "" {
		a.add(view, peer)
	}
	a.routeFilter()
	primary := a.flag("primary")
	if primary {
		a.add("primary")
	}
	if a.flag("filtered") {
		if primary || view != "" {
			a.invalid = true
		}
		a.add("filtered")
	}
	if a.flag("verbose") {
		a.add("all")
	}
	if summary := a.choice("summary", "stats", "count"); summary != "" {
		if target != "" && match != "in" {
			a.invalid = true
		}
		task.countOnly = summary == "count"
		a.add(summary)
	}
	if v := a.take("page"); v != "" {
		if task.countOnly {
			a.invalid = true
		}
		task.page, _ = strconv.Atoi(a.number(v, 1, 10001))
	}
}

func (a *birdArguments) mask(debug bool) {
	target := a.protocol(true)
	allowed := []string{"states", "messages"}
	if debug {
		allowed = []string{"states", "routes", "filters", "interfaces", "events", "packets"}
		if v := a.choice("channel", birdChannels...); v != "" {
			target += "." + strings.ReplaceAll(v, "-", "_")
		}
	}
	mask := a.take("mask")
	if mask == "all" || mask == "off" {
		a.add(target, mask)
		return
	}
	names := strings.Split(mask, ",")
	for i, name := range names {
		if !slices.Contains(allowed, name) || slices.Contains(names[:i], name) {
			a.invalid = true
			return
		}
	}
	a.add(target, "{ "+strings.Join(names, ", ")+" }")
}

func (a *birdArguments) lsadb() {
	scope, area := a.choice("scope", "global", "area", "link"), a.take("area")
	if (scope == "area") != (area != "") {
		a.invalid = true
	}
	if scope != "" {
		a.add(scope)
	}
	if area != "" {
		a.add(a.ospfID(area))
	}
	if v := a.take("type"); v != "" {
		a.add("type", a.number(v, 1, 65535))
	}
	if v := a.take("lsid"); v != "" {
		a.add("lsid", a.ospfID(v))
	}
	if v := a.take("router"); v == "self" {
		a.add(v)
	} else if v != "" {
		a.add("router", a.ospfID(v))
	}
	a.addProtocol(false)
}

func parseBirdOperation(method string, params map[string]any) (birdOperation, error) {
	op, _ := params["op"].(string)
	prefix := ""
	switch method {
	case birdControlMethod:
		prefix = birdControls[op]
	case birdQueryMethod:
		prefix = birdQueries[op]
	}
	args, ok := params["args"].(map[string]any)
	invalid := errors.New("invalid BIRD operation or arguments")
	if !ok || prefix == "" || len(args) > 16 {
		return birdOperation{}, invalid
	}
	a := birdArguments{values: make(map[string]string, len(args)), terms: []string{prefix}}
	for k, x := range args {
		v, ok := x.(string)
		if k == "message" {
			if !ok || len(v) > 128 || strings.TrimSpace(v) != v || !birdMessageFormat.MatchString(v) {
				return birdOperation{}, invalid
			}
		} else if !ok || !birdOptionFormat.MatchString(v) {
			return birdOperation{}, invalid
		}
		a.values[k] = v
	}
	t := birdOperation{op: op, page: 1}
	switch op {
	case "protocols", "details", "static", "ospf", "babel-entries", "babel-routes":
		a.addProtocol(false)
	case "ospf-interface", "ospf-neighbors", "rip-neighbors", "rip-interfaces", "babel-interfaces", "babel-neighbors":
		a.addProtocol(true)
	case "ospf-state", "ospf-topology":
		if a.flag("verbose") {
			a.add("all")
		}
		a.addProtocol(false)
	case "ospf-lsadb":
		a.lsadb()
	case "bfd":
		a.addProtocol(false)
		if v := a.take("address"); v != "" {
			a.add("address", a.address(v, false, false))
		}
		a.addInterface(true)
		if v := a.choice("family", "ipv4", "ipv6"); v != "" {
			a.add(v)
		}
		if v := a.choice("scope", "direct", "multihop"); v != "" {
			a.add(v)
		}
		if a.flag("verbose") {
			a.add("all")
		}
	case "symbols":
		if v := a.choice("kind", "table", "protocol", "filter", "function", "template"); v != "" {
			a.add(v)
			break
		}
		fallthrough
	case "mpls":
		if v := a.take("name"); v != "" {
			a.add(a.symbol(v))
		}
	case "routes":
		a.routes(&t)
	case "roa-check":
		table := a.symbol(a.take("table"))
		prefix := a.address(a.take("target"), true, false)
		asn := a.number(a.take("asn"), 1, 4294967295)
		a.add("(" + table + ", " + prefix + ", " + asn + ")")
	case "aspa-check":
		table := a.symbol(a.take("table"))
		path := strings.Split(a.take("path"), ",")
		direction := a.choice("direction", "upstream", "downstream")
		if direction == "" || len(path) > 24 {
			a.invalid = true
		}
		expr := "+empty+"
		for i := len(path) - 1; i >= 0; i-- {
			expr += ".prepend(" + a.number(path[i], 1, 4294967295) + ")"
		}
		a.add("(" + table + ", " + expr + ", " + strconv.FormatBool(direction == "upstream") + ")")
	case "enable", "disable", "restart":
		a.add(a.protocol(true))
		if message := a.take("message"); message != "" {
			a.add(`"` + message + `"`)
		}
	case "reload", "reload-in", "reload-out":
		a.add(a.protocol(true))
	case "debug", "mrtdump":
		a.mask(op == "debug")
	case "configure", "configure-soft":
		if v := a.take("timeout"); v != "" {
			a.add("timeout", a.number(v, 30, 3600))
		}
	case "logs":
		lines := a.take("lines")
		if lines == "" {
			lines = "100"
		}
		t.lines = a.number(lines, 1, 500)
		a.add(t.lines)
	}
	t.text = strings.Join(a.terms, " ")
	if a.invalid || len(a.values) > 0 || len(t.text) > 480 {
		return birdOperation{}, invalid
	}
	return t, nil
}
