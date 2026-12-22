package relay

import (
	"crypto/tls"
	"net/http"
	"path/filepath"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"squadvoice/server/internal/auth"
)

// A TLS WebSocket served through the tunnel must work like a direct one
// (the client's TLS session ends at the home server).
func TestWebSocketThroughRelay(t *testing.T) {
	s, key := startRelay(t)
	tun := startTunnel(t, s, key)
	select {
	case <-tun.Ready():
	case <-time.After(10 * time.Second):
		t.Fatal("tunnel not ready")
	}
	dir := t.TempDir()
	cert, _, _, err := auth.LoadOrCreateCert(filepath.Join(dir, "c.pem"), filepath.Join(dir, "k.pem"))
	if err != nil {
		t.Fatal(err)
	}
	errs := make(chan error, 4)
	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			errs <- err
			return
		}
		defer c.Close()
		for {
			c.SetReadDeadline(time.Now().Add(5 * time.Second))
			mt, msg, err := c.ReadMessage()
			if err != nil {
				errs <- err
				return
			}
			c.SetWriteDeadline(time.Now().Add(5 * time.Second))
			if err := c.WriteMessage(mt, append([]byte("echo:"), msg...)); err != nil {
				errs <- err
				return
			}
		}
	})
	srv := &http.Server{Handler: mux, TLSConfig: &tls.Config{Certificates: []tls.Certificate{cert}}}
	go srv.ServeTLS(tun.Listener(), "", "")
	defer srv.Close()

	d := websocket.Dialer{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, HandshakeTimeout: 5 * time.Second}
	c, _, err := d.Dial("wss://"+s.PublicAddr().String()+"/ws", nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer c.Close()
	for i := 0; i < 3; i++ {
		if err := c.WriteMessage(websocket.TextMessage, []byte("hi")); err != nil {
			t.Fatalf("write %d: %v", i, err)
		}
		c.SetReadDeadline(time.Now().Add(5 * time.Second))
		_, msg, err := c.ReadMessage()
		if err != nil {
			select {
			case se := <-errs:
				t.Fatalf("read %d: %v (server: %v)", i, err, se)
			case <-time.After(200 * time.Millisecond):
				t.Fatalf("read %d: %v", i, err)
			}
		}
		if string(msg) != "echo:hi" {
			t.Fatalf("got %q", msg)
		}
	}
}
