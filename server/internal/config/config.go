// Package config loads squadvoice.toml (next to the binary by default) and
// creates it with defaults on first run.
package config

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/BurntSushi/toml"
)

// FileName is the default config file name, looked up next to the executable.
const FileName = "squadvoice.toml"

// Config is the full server configuration.
type Config struct {
	Server  ServerConfig  `toml:"server"`
	Network NetworkConfig `toml:"network"`
	TLS     TLSConfig     `toml:"tls"`
	Log     LogConfig     `toml:"log"`
	Relay   RelayConfig   `toml:"relay"`

	// path is the file this config was loaded from; DataDir defaults to its directory.
	path string `toml:"-"`
}

type ServerConfig struct {
	Name           string `toml:"name"`
	WelcomeMessage string `toml:"welcome_message"`
	// Password is the optional server password; empty = no password.
	Password string `toml:"password"`
	// MaxClients is the maximum number of simultaneously connected clients.
	MaxClients int `toml:"max_clients"`
	// AllowDuplicateIdentity lets the same identity connect more than once
	// (e.g. two client windows on one PC). When false, the newer connection
	// replaces the older one.
	AllowDuplicateIdentity bool `toml:"allow_duplicate_identity"`
	// DataDir holds the database, certificates and admin token. Empty = the
	// directory containing the config file.
	DataDir string `toml:"data_dir"`
}

type NetworkConfig struct {
	// BindAddress is the local address to listen on ("" = all interfaces).
	BindAddress string `toml:"bind_address"`
	// SignalingPort is the TCP port for the TLS WebSocket.
	SignalingPort int `toml:"signaling_port"`
	// MediaPort is the single UDP port used for all WebRTC media.
	MediaPort int `toml:"media_port"`
	// PublicIP overrides public IP detection ("" = auto).
	PublicIP string `toml:"public_ip"`
	// UPnP enables automatic router port mapping attempts.
	UPnP bool `toml:"upnp"`
}

// RelayConfig makes the server reachable through a SquadVoice relay on a
// public host (for servers behind CGNAT / double NAT). Empty address = off.
type RelayConfig struct {
	// Address is the relay's control address, "host:port" (port 9989 by default).
	Address string `toml:"address"`
	// Key is the relay key printed by "squadvoice-server relay".
	Key string `toml:"key"`
}

type TLSConfig struct {
	// CertFile/KeyFile: PEM files. Relative paths are resolved against DataDir.
	// If both files are missing a self-signed certificate is generated.
	CertFile string `toml:"cert_file"`
	KeyFile  string `toml:"key_file"`
}

type LogConfig struct {
	// Level: debug, info, warn, error.
	Level string `toml:"level"`
	// File is the log file path, relative to DataDir. Empty disables file logging.
	File       string `toml:"file"`
	MaxSizeMB  int    `toml:"max_size_mb"`
	MaxBackups int    `toml:"max_backups"`
	MaxAgeDays int    `toml:"max_age_days"`
}

// Default returns a config with all default values.
func Default() *Config {
	return &Config{
		Server: ServerConfig{
			Name:                   "SquadVoice Server",
			WelcomeMessage:         "Welcome to SquadVoice!",
			MaxClients:             64,
			AllowDuplicateIdentity: true,
		},
		Network: NetworkConfig{
			SignalingPort: 9988,
			MediaPort:     9988, // same number as signaling: TCP and UDP don't collide
			UPnP:          true,
		},
		TLS: TLSConfig{
			CertFile: "squadvoice-cert.pem",
			KeyFile:  "squadvoice-key.pem",
		},
		Log: LogConfig{
			Level:      "info",
			File:       "logs/squadvoice-server.log",
			MaxSizeMB:  10,
			MaxBackups: 5,
			MaxAgeDays: 30,
		},
	}
}

// DefaultPath returns squadvoice.toml next to the running executable.
func DefaultPath() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	exe, err = filepath.EvalSymlinks(exe)
	if err != nil {
		return "", err
	}
	return filepath.Join(filepath.Dir(exe), FileName), nil
}

// Load reads the config at path. If the file does not exist it is created
// with defaults. created reports whether that happened.
func Load(path string) (cfg *Config, created bool, err error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, false, err
	}
	cfg = Default()
	cfg.path = abs

	data, err := os.ReadFile(abs)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		if err := cfg.write(abs); err != nil {
			return nil, false, fmt.Errorf("create default config: %w", err)
		}
		created = true
	case err != nil:
		return nil, false, err
	default:
		if _, err := toml.Decode(string(data), cfg); err != nil {
			return nil, false, fmt.Errorf("parse %s: %w", abs, err)
		}
	}
	if err := cfg.Validate(); err != nil {
		return nil, false, fmt.Errorf("%s: %w", abs, err)
	}
	return cfg, created, nil
}

func (c *Config) write(path string) error {
	var buf bytes.Buffer
	buf.WriteString("# SquadVoice server configuration. Restart the server after editing.\n\n")
	if err := toml.NewEncoder(&buf).Encode(c); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return os.WriteFile(path, buf.Bytes(), 0o600)
}

// Validate checks value ranges.
func (c *Config) Validate() error {
	c.Server.Name = strings.TrimSpace(c.Server.Name)
	if c.Server.Name == "" {
		return errors.New("server.name must not be empty")
	}
	if c.Server.MaxClients < 1 {
		return errors.New("server.max_clients must be >= 1")
	}
	for name, p := range map[string]int{"network.signaling_port": c.Network.SignalingPort, "network.media_port": c.Network.MediaPort} {
		if p < 1 || p > 65535 {
			return fmt.Errorf("%s must be 1-65535", name)
		}
	}
	switch strings.ToLower(c.Log.Level) {
	case "debug", "info", "warn", "error":
	default:
		return fmt.Errorf("log.level must be debug, info, warn or error")
	}
	return nil
}

// Save writes the current configuration back to its file (used when an admin
// changes server settings from the client).
func (c *Config) Save() error {
	tmp := c.path + ".tmp"
	if err := c.write(tmp); err != nil {
		return err
	}
	return os.Rename(tmp, c.path)
}

// Path returns the file this config was loaded from.
func (c *Config) Path() string { return c.path }

// DataDir returns the absolute data directory.
func (c *Config) DataDir() string {
	if c.Server.DataDir != "" {
		if filepath.IsAbs(c.Server.DataDir) {
			return c.Server.DataDir
		}
		return filepath.Join(filepath.Dir(c.path), c.Server.DataDir)
	}
	return filepath.Dir(c.path)
}

// DataPath resolves p relative to the data directory (absolute paths pass through).
func (c *Config) DataPath(p string) string {
	if p == "" || filepath.IsAbs(p) {
		return p
	}
	return filepath.Join(c.DataDir(), p)
}
