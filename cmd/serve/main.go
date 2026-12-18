package main

import (
	"flag"
	"log"
	"net/http"
)

func main() {
	addr := flag.String("addr", "localhost:8090", "listen address")
	dir := flag.String("dir", "web", "directory to serve")
	flag.Parse()
	log.Printf("Frame Advance on http://%s", *addr)
	log.Fatal(http.ListenAndServe(*addr, http.FileServer(http.Dir(*dir))))
}
