package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
)

const helperVersion = "1.0.0"

func printJSON(v any) {
	raw, _ := json.Marshal(v)
	fmt.Println(string(raw))
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: tmf-sandbox <run|prepare|cleanup|version> [--spec file]")
		os.Exit(2)
	}
	cmd := os.Args[1]
	args := os.Args[2:]
	switch cmd {
	case "version":
		printJSON(map[string]any{"ok": true, "helper": "tmf-sandbox", "version": helperVersion})
	case "prepare":
		fs := flag.NewFlagSet("prepare", flag.ContinueOnError)
		specPath := fs.String("spec", "", "sandbox spec file")
		if err := fs.Parse(args); err != nil || *specPath == "" {
			fmt.Fprintln(os.Stderr, "prepare requires --spec <file>")
			os.Exit(2)
		}
		spec, err := readSpecFile(*specPath)
		if err != nil {
			printJSON(preparedInfo{OK: false, Error: err.Error()})
			fmt.Fprintln(os.Stderr, "[tmf-sandbox] "+err.Error())
			os.Exit(1)
		}
		info := helperPrepare(spec)
		printJSON(info)
		if !info.OK {
			fmt.Fprintln(os.Stderr, "[tmf-sandbox] "+info.Error)
			os.Exit(1)
		}
	case "cleanup":
		fs := flag.NewFlagSet("cleanup", flag.ContinueOnError)
		specPath := fs.String("spec", "", "sandbox spec file")
		if err := fs.Parse(args); err != nil || *specPath == "" {
			fmt.Fprintln(os.Stderr, "cleanup requires --spec <file>")
			os.Exit(2)
		}
		spec, err := readSpecFile(*specPath)
		if err != nil {
			printJSON(preparedInfo{OK: false, Error: err.Error()})
			os.Exit(1)
		}
		removed, err := helperCleanup(spec)
		if err != nil {
			printJSON(preparedInfo{OK: false, Error: err.Error()})
			fmt.Fprintln(os.Stderr, "[tmf-sandbox] "+err.Error())
			os.Exit(1)
		}
		printJSON(preparedInfo{OK: true, Profile: spec.Profile, Removed: removed})
	case "revoke":
		fs := flag.NewFlagSet("revoke", flag.ContinueOnError)
		specPath := fs.String("spec", "", "sandbox spec file")
		if err := fs.Parse(args); err != nil || *specPath == "" {
			fmt.Fprintln(os.Stderr, "revoke requires --spec <file>")
			os.Exit(2)
		}
		spec, err := readSpecFile(*specPath)
		if err != nil {
			printJSON(preparedInfo{OK: false, Error: err.Error()})
			os.Exit(1)
		}
		if err := helperRevoke(spec); err != nil {
			printJSON(preparedInfo{OK: false, Error: err.Error()})
			fmt.Fprintln(os.Stderr, "[tmf-sandbox] "+err.Error())
			os.Exit(1)
		}
		printJSON(preparedInfo{OK: true, Profile: spec.Profile})
	case "grant-elevated":
		fs := flag.NewFlagSet("grant-elevated", flag.ContinueOnError)
		specPath := fs.String("spec", "", "grant spec file")
		if err := fs.Parse(args); err != nil || *specPath == "" {
			fmt.Fprintln(os.Stderr, "grant-elevated requires --spec <file>")
			os.Exit(2)
		}
		if err := runGrantElevated(*specPath); err != nil {
			fmt.Fprintln(os.Stderr, "[tmf-sandbox] "+err.Error())
			os.Exit(1)
		}
	case "run":
		fs := flag.NewFlagSet("run", flag.ContinueOnError)
		specPath := fs.String("spec", "", "sandbox spec file")
		if err := fs.Parse(args); err != nil || *specPath == "" {
			fmt.Fprintln(os.Stderr, "[tmf-sandbox] run requires --spec <file>")
			os.Exit(2)
		}
		spec, err := readSpecFile(*specPath)
		if err != nil {
			fmt.Fprintln(os.Stderr, "[tmf-sandbox] "+err.Error())
			os.Exit(125)
		}
		code, err := launchInSandbox(spec)
		if err != nil {
			fmt.Fprintln(os.Stderr, "[tmf-sandbox] "+err.Error())
			if code == 0 {
				code = 125
			}
			os.Exit(code)
		}
		os.Exit(code)
	default:
		fmt.Fprintln(os.Stderr, "unknown command: "+cmd)
		os.Exit(2)
	}
}
