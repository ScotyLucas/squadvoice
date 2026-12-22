package sfu

import (
	"context"
	"fmt"
	"log/slog"
	"strings"

	"github.com/pion/logging"
)

// slogFactory routes Pion's internal logs into slog. Pion is chatty at info
// level, so its info/debug/trace go to slog debug.
type slogFactory struct{ log *slog.Logger }

func (f slogFactory) NewLogger(scope string) logging.LeveledLogger {
	return pionLogger{log: f.log.With("pion", scope)}
}

type pionLogger struct{ log *slog.Logger }

// Warnings that are expected (our setup, or a peer that just disconnected)
// and only confuse operators; they are logged at debug level.
var quietMessages = []string{
	"should not listening on unspecified address",
	"already closed",
	"closed pipe",
	"canceled by caller",
	"has not started yet",
	"use of closed network connection",
	"Incoming unhandled RTCP", // simulcast sender reports before the layer's first RTP
}

func (l pionLogger) emit(level slog.Level, msg string) {
	if level > slog.LevelDebug {
		for _, q := range quietMessages {
			if strings.Contains(msg, q) {
				level = slog.LevelDebug
				break
			}
		}
	}
	l.log.Log(context.Background(), level, msg)
}

func (l pionLogger) Trace(msg string)                  {}
func (l pionLogger) Tracef(format string, args ...any) {}
func (l pionLogger) Debug(msg string)                  { l.emit(slog.LevelDebug, msg) }
func (l pionLogger) Debugf(format string, args ...any) {
	l.emit(slog.LevelDebug, fmt.Sprintf(format, args...))
}
func (l pionLogger) Info(msg string) { l.emit(slog.LevelDebug, msg) }
func (l pionLogger) Infof(format string, args ...any) {
	l.emit(slog.LevelDebug, fmt.Sprintf(format, args...))
}
func (l pionLogger) Warn(msg string) { l.emit(slog.LevelWarn, msg) }
func (l pionLogger) Warnf(format string, args ...any) {
	l.emit(slog.LevelWarn, fmt.Sprintf(format, args...))
}
func (l pionLogger) Error(msg string) { l.emit(slog.LevelError, msg) }
func (l pionLogger) Errorf(format string, args ...any) {
	l.emit(slog.LevelError, fmt.Sprintf(format, args...))
}
