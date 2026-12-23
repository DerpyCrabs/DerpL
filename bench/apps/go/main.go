package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
)

type reportEvent struct {
	Tenant string `json:"tenant"`
	Status int    `json:"status"`
	Bytes  uint64 `json:"bytes"`
	Ms     uint64 `json:"ms"`
}

type sessionEvent struct {
	Tenant string `json:"tenant"`
	User   string `json:"user"`
	Status int    `json:"status"`
	Bytes  uint64 `json:"bytes"`
	Ms     uint64 `json:"ms"`
	Path   string `json:"path"`
}

type tenantStats struct {
	count  uint64
	errors uint64
	bytes  uint64
	maxMs  uint64
}

type session struct {
	tenant string
	path   string
	ms     uint64
	bytes  uint64
}

func aggregateReport(stats map[string]*tenantStats, events []reportEvent) {
	for i := range events {
		ev := &events[i]
		st := stats[ev.Tenant]
		if st == nil {
			st = &tenantStats{}
			stats[ev.Tenant] = st
		}
		st.count++
		if ev.Status >= 500 {
			st.errors++
		}
		st.bytes += ev.Bytes
		if ev.Ms > st.maxMs {
			st.maxMs = ev.Ms
		}
	}
}

func formatReportTSV(stats map[string]*tenantStats) []byte {
	buf := make([]byte, 0, len(stats)*48)
	for tenant, st := range stats {
		buf = append(buf, tenant...)
		buf = append(buf, '\t')
		buf = strconv.AppendUint(buf, st.count, 10)
		buf = append(buf, '\t')
		buf = strconv.AppendUint(buf, st.errors, 10)
		buf = append(buf, '\t')
		buf = strconv.AppendUint(buf, st.bytes, 10)
		buf = append(buf, '\t')
		buf = strconv.AppendUint(buf, st.maxMs, 10)
		buf = append(buf, '\n')
	}
	return buf
}

func runReport(dir, outPath string) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}

	stats := make(map[string]*tenantStats)
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, entry.Name()))
		if err != nil {
			return err
		}
		var events []reportEvent
		if err := json.Unmarshal(data, &events); err != nil {
			return err
		}
		if events == nil {
			return errors.New("expected JSON array")
		}
		aggregateReport(stats, events)
	}

	out := formatReportTSV(stats)
	return os.WriteFile(outPath, out, 0o644)
}

func runSessions(dir, outPath string) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}

	sessions := make(map[string]session)
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, entry.Name()))
		if err != nil {
			return err
		}
		var events []sessionEvent
		if err := json.Unmarshal(data, &events); err != nil {
			return err
		}
		if events == nil {
			return errors.New("expected JSON array")
		}
		for i := range events {
			ev := &events[i]
			if ev.Status == 403 {
				delete(sessions, ev.User)
				continue
			}
			sessions[ev.User] = session{
				tenant: ev.Tenant,
				path:   ev.Path,
				ms:     ev.Ms,
				bytes:  ev.Bytes,
			}
		}
	}

	buf := make([]byte, 0, len(sessions)*64)
	for user, s := range sessions {
		buf = append(buf, user...)
		buf = append(buf, '\t')
		buf = append(buf, s.tenant...)
		buf = append(buf, '\t')
		buf = append(buf, s.path...)
		buf = append(buf, '\t')
		buf = strconv.AppendUint(buf, s.ms, 10)
		buf = append(buf, '\t')
		buf = strconv.AppendUint(buf, s.bytes, 10)
		buf = append(buf, '\n')
	}

	return os.WriteFile(outPath, buf, 0o644)
}

func handleReport(w http.ResponseWriter, r *http.Request) {
	var body []byte
	var err error
	if r.ContentLength >= 0 && r.ContentLength <= 1<<20 {
		body = make([]byte, r.ContentLength)
		_, err = io.ReadFull(r.Body, body)
	} else {
		body, err = io.ReadAll(r.Body)
	}
	if err != nil {
		w.Header().Set("Content-Length", "0")
		w.WriteHeader(http.StatusBadRequest)
		return
	}

	var events []reportEvent
	if err := json.Unmarshal(body, &events); err != nil || events == nil {
		w.Header().Set("Content-Length", "0")
		w.WriteHeader(http.StatusBadRequest)
		return
	}

	stats := make(map[string]*tenantStats, 32)
	aggregateReport(stats, events)
	out := formatReportTSV(stats)

	w.Header().Set("Content-Type", "text/tab-separated-values")
	w.Header().Set("Content-Length", strconv.Itoa(len(out)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(out)
}

func runServe(portStr string) error {
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 {
		return fmt.Errorf("invalid port: %s", portStr)
	}

	ln, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
	if err != nil {
		return err
	}

	mux := http.NewServeMux()
	mux.HandleFunc("POST /report", handleReport)

	srv := &http.Server{
		Handler: mux,
	}
	return srv.Serve(ln)
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: app <report DIR OUT | sessions DIR OUT | serve PORT>")
		os.Exit(1)
	}

	var err error
	switch os.Args[1] {
	case "report":
		if len(os.Args) != 4 {
			err = errors.New("usage: app report DIR OUT")
		} else {
			err = runReport(os.Args[2], os.Args[3])
		}
	case "sessions":
		if len(os.Args) != 4 {
			err = errors.New("usage: app sessions DIR OUT")
		} else {
			err = runSessions(os.Args[2], os.Args[3])
		}
	case "serve":
		if len(os.Args) != 3 {
			err = errors.New("usage: app serve PORT")
		} else {
			err = runServe(os.Args[2])
		}
	default:
		err = fmt.Errorf("unknown mode: %s", os.Args[1])
	}

	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
