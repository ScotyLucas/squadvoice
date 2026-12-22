// Package netutil contains network helpers: local/public address detection
// and UPnP port mapping.
package netutil

import (
	"net"
	"net/netip"
)

// PrimaryLANIP returns the IPv4 address of the interface used for the default
// route ("" if there is none). No packet is sent: connecting a UDP socket only
// selects a route.
func PrimaryLANIP() string {
	c, err := net.Dial("udp4", "192.0.2.1:9") // TEST-NET-1, never routed
	if err != nil {
		return ""
	}
	defer c.Close()
	a, ok := c.LocalAddr().(*net.UDPAddr)
	if !ok || a.IP.IsUnspecified() || a.IP.IsLoopback() {
		return ""
	}
	return a.IP.String()
}

var cgnat = netip.MustParsePrefix("100.64.0.0/10")

// IsPublicIPv4 reports whether s is a globally routable IPv4 address (not
// private, CGNAT, loopback, link-local or otherwise special).
func IsPublicIPv4(s string) bool {
	a, err := netip.ParseAddr(s)
	if err != nil || !a.Is4() {
		return false
	}
	return a.IsGlobalUnicast() && !a.IsPrivate() && !cgnat.Contains(a)
}

// IsCGNAT reports whether s is in the carrier-grade NAT range 100.64.0.0/10.
func IsCGNAT(s string) bool {
	a, err := netip.ParseAddr(s)
	return err == nil && cgnat.Contains(a)
}

// LocalIPv4s returns the non-loopback, non-link-local IPv4 addresses of this machine.
func LocalIPv4s() []string {
	var out []string
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return out
	}
	for _, a := range addrs {
		ipn, ok := a.(*net.IPNet)
		if !ok || ipn.IP.IsLoopback() || ipn.IP.To4() == nil || ipn.IP.IsLinkLocalUnicast() {
			continue
		}
		out = append(out, ipn.IP.String())
	}
	return out
}
