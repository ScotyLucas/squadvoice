package netutil

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"sync"
	"time"

	"github.com/huin/goupnp/dcps/internetgateway2"
)

// PortSpec is one port to forward.
type PortSpec struct {
	Protocol string // "TCP" or "UDP"
	Port     uint16
}

// router is the subset shared by WANIPConnection1/2 and WANPPPConnection1.
type router interface {
	AddPortMappingCtx(ctx context.Context, remoteHost string, externalPort uint16, protocol string,
		internalPort uint16, internalClient string, enabled bool, description string, leaseSeconds uint32) error
	DeletePortMappingCtx(ctx context.Context, remoteHost string, externalPort uint16, protocol string) error
	GetExternalIPAddressCtx(ctx context.Context) (string, error)
	LocalAddr() net.IP
}

// Mapping is an active set of UPnP port mappings. Close removes them.
type Mapping struct {
	// ExternalIP is the router's WAN address as reported by the router.
	ExternalIP string
	// InternalIP is the local address the ports are forwarded to.
	InternalIP string

	r      router
	ports  []PortSpec
	desc   string
	log    *slog.Logger
	stop   chan struct{}
	wg     sync.WaitGroup
	closed sync.Once
}

const (
	leaseSeconds  = 3600
	renewInterval = 30 * time.Minute
)

// discover finds an Internet Gateway Device on the LAN.
func discover(ctx context.Context) (router, error) {
	type result struct {
		r   router
		err error
	}
	ch := make(chan result, 3)
	go func() {
		cs, _, err := internetgateway2.NewWANIPConnection2ClientsCtx(ctx)
		if err == nil && len(cs) > 0 {
			ch <- result{r: cs[0]}
			return
		}
		ch <- result{err: err}
	}()
	go func() {
		cs, _, err := internetgateway2.NewWANIPConnection1ClientsCtx(ctx)
		if err == nil && len(cs) > 0 {
			ch <- result{r: cs[0]}
			return
		}
		ch <- result{err: err}
	}()
	go func() {
		cs, _, err := internetgateway2.NewWANPPPConnection1ClientsCtx(ctx)
		if err == nil && len(cs) > 0 {
			ch <- result{r: cs[0]}
			return
		}
		ch <- result{err: err}
	}()
	var firstErr error
	for range 3 {
		res := <-ch
		if res.r != nil {
			return res.r, nil
		}
		if firstErr == nil && res.err != nil {
			firstErr = res.err
		}
	}
	if firstErr != nil {
		return nil, fmt.Errorf("no UPnP router found: %w", firstErr)
	}
	return nil, errors.New("no UPnP router found (UPnP may be disabled on the router)")
}

// MapPorts discovers the router and forwards ports to this machine. The
// mappings are renewed in the background until Close.
func MapPorts(ctx context.Context, log *slog.Logger, desc string, ports ...PortSpec) (*Mapping, error) {
	r, err := discover(ctx)
	if err != nil {
		return nil, err
	}
	local := r.LocalAddr()
	if local == nil || local.To4() == nil {
		return nil, errors.New("could not determine the local address facing the router")
	}
	m := &Mapping{InternalIP: local.String(), r: r, ports: ports, desc: desc, log: log, stop: make(chan struct{})}
	if err := m.add(ctx); err != nil {
		return nil, err
	}
	if ip, err := r.GetExternalIPAddressCtx(ctx); err == nil {
		m.ExternalIP = ip
	}
	m.wg.Add(1)
	go m.renew()
	return m, nil
}

func (m *Mapping) add(ctx context.Context) error {
	for i, p := range m.ports {
		err := m.r.AddPortMappingCtx(ctx, "", p.Port, p.Protocol, p.Port, m.InternalIP, true, m.desc, leaseSeconds)
		if err != nil {
			// Some routers only accept permanent mappings.
			err = m.r.AddPortMappingCtx(ctx, "", p.Port, p.Protocol, p.Port, m.InternalIP, true, m.desc, 0)
		}
		if err != nil {
			for _, q := range m.ports[:i] {
				m.r.DeletePortMappingCtx(ctx, "", q.Port, q.Protocol)
			}
			return fmt.Errorf("router refused to map %s %d: %w", p.Protocol, p.Port, err)
		}
	}
	return nil
}

func (m *Mapping) renew() {
	defer m.wg.Done()
	t := time.NewTicker(renewInterval)
	defer t.Stop()
	for {
		select {
		case <-m.stop:
			return
		case <-t.C:
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			if err := m.add(ctx); err != nil {
				m.log.Warn("UPnP: renewing port mappings failed", "err", err)
			}
			cancel()
		}
	}
}

// Close removes the port mappings.
func (m *Mapping) Close() {
	m.closed.Do(func() {
		close(m.stop)
		m.wg.Wait()
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		for _, p := range m.ports {
			m.r.DeletePortMappingCtx(ctx, "", p.Port, p.Protocol)
		}
	})
}
