// Fixed-concurrency HTTP/1.1 driver. Each worker keeps one TCP connection.
// Save bodies until the clock stops so validation doesn't limit throughput.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"sync"
	"time"
)

func check(err error) {
	if err != nil {
		panic(err)
	}
}

type query struct {
	wire     []byte
	expected []string
	status   int
}

func rows(data []byte) []string {
	if len(data) == 0 || data[len(data)-1] != '\n' {
		panic("expected newline-terminated TSV")
	}
	lines := bytes.Split(data[:len(data)-1], []byte{'\n'})
	out := make([]string, len(lines))
	for i, line := range lines {
		out[i] = string(line)
	}
	sort.Strings(out)
	return out
}

func (q query) verify(reply []byte) {
	if q.status != 200 {
		return
	}
	got := rows(reply)
	if len(got) != len(q.expected) {
		panic(fmt.Sprintf("got %d rows, expected %d", len(got), len(q.expected)))
	}
	for i, v := range got {
		if v != q.expected[i] {
			panic(fmt.Sprintf("got %q, expected %q", v, q.expected[i]))
		}
	}
}

func load(dir string) []query {
	files, err := filepath.Glob(filepath.Join(dir, "*.json"))
	check(err)
	if len(files) == 0 {
		panic("missing queries")
	}
	var qs []query
	for _, path := range files {
		body, err := os.ReadFile(path)
		check(err)
		header := fmt.Sprintf("POST /report HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: keep-alive\r\n\r\n", len(body))
		q := query{wire: append([]byte(header), body...), status: 400}
		if json.Valid(body) && body[0] == '[' {
			q.status = 200
			expected, err := os.ReadFile(path + ".tsv")
			check(err)
			q.expected = rows(expected)
		}
		qs = append(qs, q)
	}
	return qs
}

func main() {
	addr, dir := os.Args[1], os.Args[2]
	workers, err := strconv.Atoi(os.Args[3])
	check(err)
	total, err := strconv.Atoi(os.Args[4])
	check(err)
	qs := load(dir)
	// Rotate each block of 64 so a client sees more than two bodies at concurrency 32.
	queryAt := func(i int) query { return qs[(i+i/len(qs))%len(qs)] }
	latencies := make([]int64, total)
	replies := make([][]byte, total)
	var ready, done sync.WaitGroup
	ready.Add(workers)
	done.Add(workers)
	start := make(chan struct{})
	for w := 0; w < workers; w++ {
		go func(w int) {

			conn, err := net.DialTimeout("tcp", addr, 3*time.Second)
			check(err)
			defer conn.Close()
			check(conn.SetDeadline(time.Now().Add(60 * time.Second)))
			reader := bufio.NewReader(conn)
			send := func(q query) []byte {
				_, err := conn.Write(q.wire)
				check(err)
				response, err := http.ReadResponse(reader, nil)
				check(err)
				if response.StatusCode != q.status || response.Close {
					panic(fmt.Sprintf("expected %d, got %s close=%v", q.status, response.Status, response.Close))
				}
				data, err := io.ReadAll(response.Body)
				check(err)
				check(response.Body.Close())
				return data
			}
			for i := 0; i < 32; i++ {
				q := qs[(w+i)%len(qs)]
				q.verify(send(q))
			}
			ready.Done()
			<-start
			for i := w; i < total; i += workers {
				q := queryAt(i)
				t := time.Now()
				replies[i] = send(q)
				latencies[i] = time.Since(t).Nanoseconds()
			}
			done.Done()
		}(w)
	}
	ready.Wait()
	t := time.Now()
	close(start)
	done.Wait()
	elapsed := time.Since(t)
	for i, reply := range replies {
		queryAt(i).verify(reply)
	}
	sort.Slice(latencies, func(i, j int) bool { return latencies[i] < latencies[j] })
	check(json.NewEncoder(os.Stdout).Encode(map[string]float64{
		"requests_s": float64(total) / elapsed.Seconds(),
		"p50_ms":     float64(latencies[(total-1)/2]) / 1e6,
		"p99_ms":     float64(latencies[(total*99+99)/100-1]) / 1e6,
	}))
}
