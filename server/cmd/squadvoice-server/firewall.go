package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"

	"squadvoice/server/internal/config"
)

const firewallRuleName = "SquadVoice Server"

func ports(configPath string) (tcp, udp int, err error) {
	cfg, _, err := config.Load(configPath)
	if err != nil {
		return 0, 0, err
	}
	return cfg.Network.SignalingPort, cfg.Network.MediaPort, nil
}

func runCmd(name string, args ...string) (string, error) {
	out, err := exec.Command(name, args...).CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

// addFirewallRules opens the signaling (TCP) and media (UDP) ports.
// Windows: netsh rules for this executable. Linux: ufw or firewalld if
// present, otherwise instructions are printed.
func addFirewallRules(configPath string) error {
	tcp, udp, err := ports(configPath)
	if err != nil {
		return err
	}
	switch runtime.GOOS {
	case "windows":
		exe, err := os.Executable()
		if err != nil {
			return err
		}
		_ = removeFirewallRules() // idempotent: replace older rules (other ports / path)
		for _, r := range []struct {
			proto string
			port  int
		}{{"TCP", tcp}, {"UDP", udp}} {
			out, err := runCmd("netsh", "advfirewall", "firewall", "add", "rule",
				"name="+firewallRuleName, "dir=in", "action=allow", "enable=yes", "profile=any",
				"program="+exe, "protocol="+r.proto, "localport="+strconv.Itoa(r.port))
			if err != nil {
				return fmt.Errorf("netsh failed (%s): %s", adminHint(), out)
			}
			fmt.Printf("Windows Firewall: allowed %s %d for %s\n", r.proto, r.port, exe)
		}
		return nil
	case "linux":
		if _, err := exec.LookPath("ufw"); err == nil {
			if out, _ := runCmd("ufw", "status"); strings.Contains(out, "Status: active") {
				for _, a := range []string{strconv.Itoa(tcp) + "/tcp", strconv.Itoa(udp) + "/udp"} {
					if out, err := runCmd("ufw", "allow", a); err != nil {
						return fmt.Errorf("ufw allow %s failed (%s): %s", a, adminHint(), out)
					}
					fmt.Println("ufw: allowed", a)
				}
				return nil
			}
		}
		if _, err := exec.LookPath("firewall-cmd"); err == nil {
			if out, _ := runCmd("firewall-cmd", "--state"); strings.TrimSpace(out) == "running" {
				for _, a := range []string{strconv.Itoa(tcp) + "/tcp", strconv.Itoa(udp) + "/udp"} {
					if out, err := runCmd("firewall-cmd", "--permanent", "--add-port="+a); err != nil {
						return fmt.Errorf("firewall-cmd failed (%s): %s", adminHint(), out)
					}
					fmt.Println("firewalld: allowed", a)
				}
				_, err := runCmd("firewall-cmd", "--reload")
				return err
			}
		}
		fmt.Printf("No active ufw or firewalld found. If you use another firewall, allow TCP %d and UDP %d, e.g.:\n", tcp, udp)
		fmt.Printf("  iptables -A INPUT -p tcp --dport %d -j ACCEPT\n  iptables -A INPUT -p udp --dport %d -j ACCEPT\n", tcp, udp)
		return nil
	}
	return errors.New("not supported on " + runtime.GOOS)
}

// removeFirewallRules deletes the rules added by addFirewallRules (Windows).
func removeFirewallRules() error {
	if runtime.GOOS != "windows" {
		fmt.Println("Remove the ufw/firewalld rules manually if you no longer need them.")
		return nil
	}
	out, err := runCmd("netsh", "advfirewall", "firewall", "delete", "rule", "name="+firewallRuleName)
	if err != nil {
		if strings.Contains(strings.ToLower(out), "no rules match") {
			return nil
		}
		return fmt.Errorf("netsh failed (%s): %s", adminHint(), out)
	}
	return nil
}

// firewallRuleExists reports whether our Windows Firewall rule is present.
func firewallRuleExists() bool {
	if runtime.GOOS != "windows" {
		return true
	}
	_, err := runCmd("netsh", "advfirewall", "firewall", "show", "rule", "name="+firewallRuleName)
	return err == nil
}
