package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"syscall"
	"time"

	"github.com/kardianos/service"

	"squadvoice/server/internal/auth"
	"squadvoice/server/internal/config"
	"squadvoice/server/internal/permissions"
	"squadvoice/server/internal/store"
)

// Service names: Windows service "SquadVoice Server", systemd unit
// squadvoice-server.service.
func serviceName() string {
	if runtime.GOOS == "windows" {
		return "SquadVoice Server"
	}
	return "squadvoice-server"
}

// program adapts the server to kardianos/service. The same code path runs
// in console mode (Ctrl+C stops it) and under the service manager.
type program struct {
	configPath string
	cancel     context.CancelFunc
	done       chan struct{}
}

func (p *program) Start(service.Service) error {
	ctx, cancel := context.WithCancel(context.Background())
	p.cancel = cancel
	p.done = make(chan struct{})
	console := io.Writer(os.Stderr)
	if !service.Interactive() && runtime.GOOS == "windows" {
		console = io.Discard // no console under the service manager; the log file has everything
	}
	if service.Interactive() && runtime.GOOS == "windows" {
		// Closing the console window arrives as SIGTERM (CTRL_CLOSE_EVENT);
		// shut down gracefully (UPnP mappings, clients) within Windows' grace period.
		sig := make(chan os.Signal, 1)
		signal.Notify(sig, syscall.SIGTERM)
		go func() {
			select {
			case <-sig:
				cancel()
			case <-ctx.Done():
			}
		}()
	}
	go func() {
		defer close(p.done)
		if err := run(ctx, p.configPath, console); err != nil {
			fmt.Fprintln(os.Stderr, "fatal:", err)
			// Let the service manager see the failure (and restart us).
			os.Exit(1)
		}
		if ctx.Err() == nil {
			os.Exit(0) // stopped by itself
		}
	}()
	return nil
}

func (p *program) Stop(service.Service) error {
	p.cancel()
	select {
	case <-p.done:
	case <-time.After(15 * time.Second):
	}
	return nil
}

// newService builds the service definition. The config path is stored
// absolute in the service arguments, so it works from any working directory.
func newService(configPath, user string) (service.Service, error) {
	abs, err := filepath.Abs(configPath)
	if err != nil {
		return nil, err
	}
	cfg := &service.Config{
		Name:        serviceName(),
		DisplayName: "SquadVoice Server",
		Description: "SquadVoice self-hosted voice chat server (signaling TCP, media UDP).",
		Arguments:   []string{"-config", abs},
		UserName:    user,
		Dependencies: []string{
			"After=network-online.target",
			"Wants=network-online.target",
		},
		Option: service.KeyValue{
			// systemd
			"Restart":     "on-failure",
			"LimitNOFILE": 65536,
			// Windows
			"StartType":              "automatic",
			"DelayedAutoStart":       true, // wait for the network after boot
			"OnFailure":              "restart",
			"OnFailureDelayDuration": "5s",
			"OnFailureResetPeriod":   600,
		},
	}
	return service.New(&program{configPath: abs}, cfg)
}

func adminHint() string {
	if runtime.GOOS == "windows" {
		return "run this command from a terminal opened with \"Run as administrator\""
	}
	return "run this command with sudo"
}

// controlService implements install / uninstall / start / stop / restart / status.
func controlService(cmd, configPath, user string, firewall bool) error {
	s, err := newService(configPath, user)
	if err != nil {
		return err
	}
	switch cmd {
	case "status":
		st, err := s.Status()
		if errors.Is(err, service.ErrNotInstalled) {
			fmt.Println("The service is not installed.")
			return nil
		}
		if err != nil {
			return err
		}
		fmt.Println("Service status:", map[service.Status]string{
			service.StatusRunning: "running", service.StatusStopped: "stopped",
		}[st])
		return nil
	case "install":
		if err := s.Install(); err != nil {
			return fmt.Errorf("install failed (%s): %w", adminHint(), err)
		}
		fmt.Printf("Installed service %q (platform: %s).\n", serviceName(), s.Platform())
		if firewall {
			if err := addFirewallRules(configPath); err != nil {
				fmt.Println("Warning: firewall rules not added:", err)
			}
		}
		if err := s.Start(); err != nil {
			return fmt.Errorf("installed, but starting failed: %w", err)
		}
		fmt.Println("Service started. It starts automatically at boot.")
		printServiceNotes(configPath)
		return nil
	case "uninstall":
		_ = s.Stop() // fine if it isn't running
		if err := s.Uninstall(); err != nil {
			return fmt.Errorf("uninstall failed (%s): %w", adminHint(), err)
		}
		fmt.Printf("Removed service %q. Data files were kept.\n", serviceName())
		if firewall {
			if err := removeFirewallRules(); err != nil {
				fmt.Println("Note: firewall rules not removed:", err)
			}
		}
		return nil
	case "start", "stop", "restart":
		if err := service.Control(s, cmd); err != nil {
			return fmt.Errorf("%s failed (%s): %w", cmd, adminHint(), err)
		}
		fmt.Printf("Service %s: done.\n", cmd)
		return nil
	}
	return fmt.Errorf("unknown command %q", cmd)
}

func printServiceNotes(configPath string) {
	dir := filepath.Dir(configPath)
	fmt.Println()
	fmt.Println("Config and data:", dir)
	fmt.Println("Log file:       ", filepath.Join(dir, "logs", "squadvoice-server.log"))
	fmt.Println("Admin token:    ", filepath.Join(dir, "admin-token.txt"), "(until it is redeemed)")
	if runtime.GOOS == "linux" {
		fmt.Println("Service logs:    journalctl -u squadvoice-server -f")
	}
}

// newAdminToken issues a fresh one-time admin token. Works while the server
// runs (the database is shared safely) or is stopped.
func newAdminToken(configPath string) error {
	cfg, _, err := config.Load(configPath)
	if err != nil {
		return err
	}
	st, err := store.Open(cfg.DataPath("squadvoice.db"))
	if err != nil {
		return fmt.Errorf("open database: %w", err)
	}
	defer st.Close()
	file := cfg.DataPath("admin-token.txt")
	tok, err := auth.IssueAdminToken(st, file, permissions.Admin)
	if err != nil {
		return err
	}
	fmt.Println("New admin token (one use):")
	fmt.Println("  " + tok)
	fmt.Println("Redeem it in the client: Use privilege token. Also saved to:", file)
	return nil
}
