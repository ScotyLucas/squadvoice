package main

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"squadvoice/server/internal/auth"
	"squadvoice/server/internal/config"
	"squadvoice/server/internal/netutil"
	"squadvoice/server/internal/relay"
	"squadvoice/server/internal/sfu"
)

// runRelay runs the public relay ("squadvoice-server relay"). Its key and
// certificate are stored next to the config path (the folder is created if
// needed; the config file itself is not used).
func runRelay(configPath string, publicPort, controlPort int) error {
	dir := filepath.Dir(configPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	cert, fp, _, err := auth.LoadOrCreateCert(filepath.Join(dir, "relay-cert.pem"), filepath.Join(dir, "relay-key.pem"))
	if err != nil {
		return err
	}
	secretFile := filepath.Join(dir, "relay-secret.txt")
	secret, err := loadOrCreateSecret(secretFile)
	if err != nil {
		return err
	}
	srv, err := relay.NewServer(relay.ServerConfig{
		PublicPort: publicPort, ControlPort: controlPort, Cert: cert, Secret: secret, Logger: log,
	})
	if err != nil {
		return fmt.Errorf("relay: %w", err)
	}
	key := relay.Key{Secret: secret, Fingerprint: fp}

	p := func(format string, a ...any) { fmt.Fprintf(os.Stderr, format+"\n", a...) }
	p("")
	p("==================================================================")
	p("  SquadVoice RELAY %s", Version)
	p("==================================================================")
	p("  Players connect to:      <this host>:%d   (TCP and UDP)", publicPort)
	p("  Home server connects to: <this host>:%d   (TCP)", controlPort)
	p("  Open both ports in this host's firewall / cloud security group.")
	p("")
	p("  Put this into the HOME server's squadvoice.toml and restart it:")
	p("")
	p("    [relay]")
	p("      address = \"<this host>:%d\"", controlPort)
	p("      key = \"%s\"", key.String())
	p("")
	p("  Keep the key secret (it is also in %s).", secretFile)
	p("==================================================================")
	p("")

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	log.Info("relay listening", "public", srv.PublicAddr().String(), "control", srv.ControlAddr().String())
	srv.Run(ctx)
	log.Info("relay stopped")
	return nil
}

func loadOrCreateSecret(file string) ([]byte, error) {
	data, err := os.ReadFile(file)
	if err == nil {
		s, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(string(data)))
		if err != nil || len(s) < 16 {
			return nil, fmt.Errorf("%s is invalid; delete it to create a new key", file)
		}
		return s, nil
	}
	if !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	s, err := relay.NewSecret()
	if err != nil {
		return nil, err
	}
	return s, os.WriteFile(file, []byte(base64.RawURLEncoding.EncodeToString(s)+"\n"), 0o600)
}

// startRelayTunnel connects the home server to its relay and serves the
// relayed signaling and media once connected (reconnecting as needed).
func startRelayTunnel(ctx context.Context, cfg *config.Config, media *sfu.SFU, srv *http.Server, log *slog.Logger) {
	key, err := relay.ParseKey(cfg.Relay.Key)
	if err != nil {
		log.Error("relay disabled: "+err.Error(), "address", cfg.Relay.Address)
		return
	}
	if _, _, err := net.SplitHostPort(cfg.Relay.Address); err != nil {
		cfg.Relay.Address = net.JoinHostPort(cfg.Relay.Address, "9989")
	}
	tun := relay.NewTunnel(relay.TunnelConfig{Address: cfg.Relay.Address, Key: key, Logger: log})
	go tun.Run(ctx)
	go func() {
		select {
		case <-tun.Ready():
		case <-ctx.Done():
			return
		}
		if err := media.AttachRelay(tun.PacketConn()); err != nil {
			log.Error("relay: could not attach media", "err", err)
			return
		}
		go srv.ServeTLS(tun.Listener(), "", "")
		pub := tun.PublicUDPAddr()
		host, _, _ := net.SplitHostPort(cfg.Relay.Address)
		log.Info("relay active: players can connect to "+net.JoinHostPort(host, strconv.Itoa(pub.Port)),
			"relay_ip", pub.IP.String(), "note", "the relay forwards TCP and UDP "+strconv.Itoa(pub.Port))
		if netutil.IsCGNAT(pub.IP.String()) {
			log.Warn("the relay's address is in the CGNAT range: the relay itself must be publicly reachable")
		}
	}()
}
