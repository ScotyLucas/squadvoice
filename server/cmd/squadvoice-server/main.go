// Command squadvoice-server is the SquadVoice self-hosted voice server.
package main

import (
	"context"
	"crypto/tls"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/kardianos/service"

	"squadvoice/server/internal/auth"
	"squadvoice/server/internal/channels"
	"squadvoice/server/internal/config"
	"squadvoice/server/internal/netutil"
	"squadvoice/server/internal/permissions"
	"squadvoice/server/internal/sfu"
	"squadvoice/server/internal/signaling"
	"squadvoice/server/internal/store"
)

// Version is set at build time via -ldflags "-X main.Version=...".
var Version = "0.1.0-dev"

const usage = `SquadVoice server %s

Usage:
  squadvoice-server [command] [-config path]

Commands:
  (none)                run in this console (Ctrl+C stops)
  install               install as a system service (Windows service "SquadVoice Server" /
                        systemd unit squadvoice-server.service), open the firewall and start it
  uninstall             stop and remove the service (data files are kept)
  start | stop | restart | status
                        control the installed service
  add-firewall-rule     allow the TCP signaling and UDP media ports in the firewall
                        (Windows: netsh; Linux: ufw or firewalld)
  remove-firewall-rule  remove the Windows Firewall rules again
  new-admin-token       create a new one-time admin token (e.g. if nobody is admin anymore)
  relay                 run as a relay on a public host, for a home server behind
                        CGNAT / double NAT (see docs/hosting.md)
  version               print the version

Options:
`

func main() {
	cmd := ""
	args := os.Args[1:]
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		cmd, args = args[0], args[1:]
	}
	fs := flag.NewFlagSet("squadvoice-server", flag.ExitOnError)
	configPath := fs.String("config", "", "path to squadvoice.toml (default: next to the executable)")
	user := fs.String("user", "", "install: run the service as this (existing) user, Linux only")
	noFirewall := fs.Bool("no-firewall", false, "install/uninstall: don't touch firewall rules")
	showVersion := fs.Bool("version", false, "print version and exit")
	fs.Usage = func() {
		fmt.Fprintf(os.Stderr, usage, Version)
		fs.PrintDefaults()
	}
	relayPort := fs.Int("relay-port", 9988, "relay: public port for clients (TCP and UDP)")
	controlPort := fs.Int("control-port", 9989, "relay: port the home server connects to (TCP)")
	fs.Parse(args)
	if cmd == "" && fs.NArg() > 0 {
		cmd = fs.Arg(0) // flags before the command (Docker entrypoint)
	}

	if *configPath == "" {
		p, err := config.DefaultPath()
		if err != nil {
			fatal(err)
		}
		*configPath = p
	}

	var err error
	switch cmd {
	case "":
		if *showVersion {
			fmt.Println("squadvoice-server", Version)
			return
		}
		err = runService(*configPath)
	case "version":
		fmt.Println("squadvoice-server", Version)
	case "help", "-h", "--help":
		fs.Usage()
	case "install", "uninstall", "start", "stop", "restart", "status":
		if *user != "" && runtime.GOOS == "windows" {
			fatal(errors.New("-user is only supported on Linux"))
		}
		err = controlService(cmd, *configPath, *user, !*noFirewall)
	case "add-firewall-rule":
		err = addFirewallRules(*configPath)
	case "remove-firewall-rule":
		err = removeFirewallRules()
	case "relay":
		err = runRelay(*configPath, *relayPort, *controlPort)
	case "new-admin-token":
		err = newAdminToken(*configPath)
	default:
		fs.Usage()
		os.Exit(2)
	}
	if err != nil {
		fatal(err)
	}
}

func fatal(err error) {
	fmt.Fprintln(os.Stderr, "error:", err)
	os.Exit(1)
}

// runService runs the server, in the console or under the service manager.
func runService(configPath string) error {
	s, err := newService(configPath, "")
	if err != nil {
		return err
	}
	return s.Run()
}

// run loads the config and serves until ctx is cancelled.
func run(ctx context.Context, configPath string, console io.Writer) error {
	cfg, created, err := config.Load(configPath)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(cfg.DataDir(), 0o755); err != nil {
		return err
	}
	log, logCloser := setupLogging(cfg, console)
	defer logCloser.Close()
	if created {
		log.Info("created default config", "path", cfg.Path())
	}
	log.Info("starting SquadVoice server", "version", Version, "config", cfg.Path(), "data_dir", cfg.DataDir(),
		"mode", map[bool]string{true: "console", false: "service"}[service.Interactive()])
	return serve(ctx, cfg, log, console)
}

// serve runs the server until ctx is cancelled.
func serve(ctx context.Context, cfg *config.Config, log *slog.Logger, console io.Writer) error {
	st, err := store.Open(cfg.DataPath("squadvoice.db"))
	if err != nil {
		return fmt.Errorf("open database: %w", err)
	}
	defer st.Close()

	serverID, err := st.GetMeta("server_id")
	if err != nil {
		return err
	}
	if serverID == "" {
		if serverID, err = auth.NewServerID(); err != nil {
			return err
		}
		if err := st.SetMeta("server_id", serverID); err != nil {
			return err
		}
	}

	cert, fingerprint, generated, err := auth.LoadOrCreateCert(cfg.DataPath(cfg.TLS.CertFile), cfg.DataPath(cfg.TLS.KeyFile))
	if err != nil {
		return err
	}
	if generated {
		log.Info("generated self-signed TLS certificate", "file", cfg.DataPath(cfg.TLS.CertFile))
	}

	tree, err := channels.NewTree(st)
	if err != nil {
		return fmt.Errorf("load channels: %w", err)
	}
	tps, err := st.GroupTalkPowers()
	if err != nil {
		return err
	}
	perms := permissions.NewRegistry(tps)

	if cfg.Network.PublicIP != "" && !netutil.IsPublicIPv4(cfg.Network.PublicIP) {
		log.Warn("network.public_ip is not a public IPv4 address; advertising it anyway", "public_ip", cfg.Network.PublicIP)
	}
	media, err := sfu.New(sfu.Config{
		BindAddress: cfg.Network.BindAddress,
		Port:        cfg.Network.MediaPort,
		PublicIP:    cfg.Network.PublicIP,
		Logger:      log,
	})
	if err != nil {
		return fmt.Errorf("media: %w", err)
	}
	defer media.Close()
	log.Info("media listening", "addr", media.LocalAddr().String(), "proto", "udp (WebRTC, ICE-lite, single port)")

	tokenFile := cfg.DataPath("admin-token.txt")
	adminToken, fresh, err := auth.EnsureAdminToken(st, tokenFile, permissions.Admin)
	if err != nil {
		return fmt.Errorf("admin token: %w", err)
	}

	hub := signaling.NewHub(signaling.Deps{
		Config:      cfg,
		Store:       st,
		Tree:        tree,
		Presence:    channels.NewPresence(),
		Perms:       perms,
		Logger:      log,
		ServerID:    serverID,
		Fingerprint: fingerprint,
		Version:     Version,
		SFU:         media,
		OnTokenRedeemed: func(hash string) {
			if err := auth.RemoveAdminTokenFileIf(tokenFile, hash); err != nil {
				log.Warn("could not remove admin token file", "file", tokenFile, "err", err)
			}
		},
	})

	mux := http.NewServeMux()
	mux.Handle("/ws", hub)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		fmt.Fprintf(w, "SquadVoice server %s is running.\nConnect with the SquadVoice app.\n", Version)
	})

	addr := net.JoinHostPort(cfg.Network.BindAddress, strconv.Itoa(cfg.Network.SignalingPort))
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return fmt.Errorf("listen on TCP %s: %w", addr, err)
	}
	srv := &http.Server{
		Handler:           mux,
		TLSConfig:         &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12},
		ReadHeaderTimeout: 10 * time.Second,
		ErrorLog:          slog.NewLogLogger(log.Handler(), slog.LevelDebug),
	}

	printBanner(console, cfg, fingerprint, adminToken, fresh, tokenFile)
	if adminToken != "" && !service.Interactive() {
		log.Info("admin token not redeemed yet; it is in the token file", "file", tokenFile)
	}
	if service.Interactive() && runtime.GOOS == "windows" && !firewallRuleExists() {
		log.Warn("no Windows Firewall rule for SquadVoice found: others on your network may not reach this server. " +
			"Allow it when Windows asks, or run (as administrator): squadvoice-server-windows-amd64.exe add-firewall-rule")
	}

	var upnp atomic.Pointer[netutil.Mapping]
	if cfg.Network.UPnP {
		go func() {
			if m := mapPorts(ctx, cfg, media, log); m != nil {
				upnp.Store(m)
			}
		}()
	} else if cfg.Network.PublicIP == "" {
		log.Info("UPnP disabled and no network.public_ip set; forward the ports manually for internet access",
			"tcp", cfg.Network.SignalingPort, "udp", cfg.Network.MediaPort)
	}
	defer func() {
		if m := upnp.Load(); m != nil {
			m.Close()
			log.Info("UPnP: port mappings removed")
		}
	}()

	if cfg.Relay.Address != "" {
		startRelayTunnel(ctx, cfg, media, srv, log)
	}

	errCh := make(chan error, 1)
	go func() { errCh <- srv.ServeTLS(ln, "", "") }()
	log.Info("signaling listening", "addr", ln.Addr().String(), "proto", "wss", "path", "/ws")

	select {
	case <-ctx.Done():
		log.Info("shutting down")
	case err := <-errCh:
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
	}
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	hub.Shutdown(shutdownCtx)
	if err := srv.Shutdown(shutdownCtx); err != nil {
		log.Warn("http shutdown", "err", err)
	}
	log.Info("stopped")
	return nil
}

// mapPorts tries to forward both ports with UPnP and logs clearly whether it
// worked and which address people outside the LAN should use.
func mapPorts(ctx context.Context, cfg *config.Config, media *sfu.SFU, log *slog.Logger) *netutil.Mapping {
	tcp, udp := cfg.Network.SignalingPort, cfg.Network.MediaPort
	dctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	m, err := netutil.MapPorts(dctx, log, "SquadVoice Server",
		netutil.PortSpec{Protocol: "TCP", Port: uint16(tcp)},
		netutil.PortSpec{Protocol: "UDP", Port: uint16(udp)})
	if ctx.Err() != nil {
		if m != nil {
			m.Close()
		}
		return nil
	}
	if err != nil {
		log.Warn("UPnP port mapping FAILED: people outside your network can only connect if you forward the ports on your router manually",
			"tcp", tcp, "udp", udp, "err", err)
		return nil
	}
	ext := m.ExternalIP
	switch {
	case ext == "":
		log.Info("UPnP port mapping OK, but the router did not report its public address: "+
			"others connect to your public IP on these ports", "forwarded_to", m.InternalIP, "tcp", tcp, "udp", udp)
	case netutil.IsPublicIPv4(ext):
		if cfg.Network.PublicIP == "" {
			if err := media.SetPublicIP(ext); err != nil {
				log.Warn("could not advertise public IP", "err", err)
			}
		}
		log.Info("UPnP port mapping OK: others on the internet connect to "+net.JoinHostPort(ext, strconv.Itoa(tcp)),
			"forwarded_to", m.InternalIP, "tcp", tcp, "udp", udp)
	case netutil.IsCGNAT(ext):
		log.Warn("UPnP mapped the ports, but your router's WAN address is behind carrier-grade NAT (CGNAT): "+
			"people on the internet cannot reach this server directly. See docs/hosting.md.", "router_wan_ip", ext)
	default:
		log.Warn("UPnP mapped the ports, but the router's WAN address is not public (double NAT?): "+
			"the upstream router also needs port forwarding.", "router_wan_ip", ext)
	}
	return m
}

func printBanner(w io.Writer, cfg *config.Config, fingerprint, adminToken string, fresh bool, tokenFile string) {
	p := func(format string, a ...any) { fmt.Fprintf(w, format+"\n", a...) }
	p("")
	p("==================================================================")
	p("  SquadVoice server %s  -  %q", Version, cfg.Server.Name)
	p("==================================================================")
	p("  Signaling (TCP): %d    Media (UDP): %d", cfg.Network.SignalingPort, cfg.Network.MediaPort)
	p("  Certificate fingerprint (clients will be asked to trust this):")
	p("    %s", fingerprint)
	if cfg.Network.PublicIP != "" {
		p("  Public address (configured): %s", net.JoinHostPort(cfg.Network.PublicIP, strconv.Itoa(cfg.Network.SignalingPort)))
	}
	p("  Addresses on this machine:")
	for _, ip := range localIPs() {
		p("    %s", net.JoinHostPort(ip, strconv.Itoa(cfg.Network.SignalingPort)))
	}
	if adminToken != "" {
		p("")
		if fresh {
			p("  ADMIN TOKEN (one-time, shown because this is the first start):")
		} else {
			p("  ADMIN TOKEN (not redeemed yet):")
		}
		p("    %s", adminToken)
		p("  Redeem it in the client (Server -> Use privilege token) to become")
		p("  Server Admin. Also saved to: %s", tokenFile)
	}
	p("==================================================================")
	p("")
}

// localIPs returns non-loopback unicast IPv4 addresses of this machine.
func localIPs() []string {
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
	if len(out) == 0 {
		out = append(out, "127.0.0.1")
	}
	return out
}
