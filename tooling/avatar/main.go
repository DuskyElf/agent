// avatar writes one square PNG profile picture from a name.
//
//	avatar NAME --out PATH [--variant beam|bauhaus|ring] [--colors #a,#b,#c]
//
// The SVG comes from the vendored boring-avatars-go generators in avatars,
// and rsvg-convert turns it into a 128px PNG. The same name, variant and
// palette always give the same bytes: nothing here reads the clock or the
// network, and the style is the caller's choice, never a random one.
//
// RSVG_CONVERT names the converter, and defaults to rsvg-convert on the PATH.
package main

import (
	"bytes"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"

	"avatar/avatars"
)

// pngSize is both the width and the height of the PNG. Discord shows a profile
// picture at 128px, and the generators draw a square canvas, so one number
// covers both axes.
const pngSize = 128

// styles is what the vendored copy can draw, in the order the help lists them.
var styles = []avatars.Style{avatars.Beam, avatars.Bauhaus, avatars.Ring}

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

// run is main without the exit, so every path returns an exit code instead of
// ending the process. A bad invocation answers 2, a run that failed answers 1,
// and help answers 0.
func run(args []string, stdout, stderr io.Writer) int {
	// Help is answered before the name check, so both `avatar --help` and
	// `avatar NAME --help` write the usage to stdout and exit 0.
	for _, arg := range args {
		if arg == "-h" || arg == "--help" {
			fmt.Fprint(stdout, usageText())
			return 0
		}
	}
	// The name comes first, so the flags are parsed from what follows it.
	if len(args) == 0 || strings.HasPrefix(args[0], "-") {
		fmt.Fprint(stderr, usageText())
		return 2
	}
	name := args[0]

	flags := flag.NewFlagSet("avatar", flag.ContinueOnError)
	flags.SetOutput(stderr)
	flags.Usage = func() { fmt.Fprint(stderr, usageText()) }
	out := flags.String("out", "", "where to write the PNG")
	variant := flags.String("variant", string(avatars.Beam), "one of "+styleNames())
	colors := flags.String("colors", "", "comma separated #RRGGBB palette")
	if err := flags.Parse(args[1:]); err != nil {
		return 2
	}
	if flags.NArg() > 0 {
		return misuse(stderr, fmt.Errorf("unexpected argument %q", flags.Arg(0)))
	}
	if strings.TrimSpace(name) == "" {
		return misuse(stderr, errors.New("the name is empty"))
	}
	if *out == "" {
		return misuse(stderr, errors.New("--out is required"))
	}

	style := avatars.Style(*variant)
	if !avatars.ValidStyle(style) {
		return misuse(stderr, fmt.Errorf(
			"unknown variant %q, want %s", *variant, styleNames()))
	}
	palette, err := parsePalette(*colors)
	if err != nil {
		return misuse(stderr, err)
	}
	if err := writePNG(style, name, palette, *out); err != nil {
		return fail(stderr, err)
	}

	fmt.Fprintln(stdout, *out)
	return 0
}

// parsePalette turns a comma separated list into hex colours, or nil for the
// generator's own default palette. A leading # is optional, the result has it.
func parsePalette(list string) (avatars.Palette, error) {
	if strings.TrimSpace(list) == "" {
		return nil, nil
	}
	var palette avatars.Palette
	for _, item := range strings.Split(list, ",") {
		hex := strings.TrimPrefix(strings.TrimSpace(item), "#")
		if len(hex) != 6 {
			return nil, fmt.Errorf("colour %q is not #RRGGBB", item)
		}
		for _, digit := range strings.ToLower(hex) {
			if !strings.ContainsRune("0123456789abcdef", digit) {
				return nil, fmt.Errorf("colour %q is not #RRGGBB", item)
			}
		}
		palette = append(palette, "#"+strings.ToUpper(hex))
	}
	return palette, nil
}

// writePNG renders the SVG for one name and hands it to rsvg-convert.
func writePNG(style avatars.Style, name string, palette avatars.Palette, out string) error {
	svg, err := avatars.Generate(style, name, palette, 0, true)
	if err != nil {
		return err
	}

	converter := os.Getenv("RSVG_CONVERT")
	if converter == "" {
		converter = "rsvg-convert"
	}
	command := exec.Command(
		converter,
		"-w", strconv.Itoa(pngSize),
		"-h", strconv.Itoa(pngSize),
		"-o", out,
	)
	command.Stdin = strings.NewReader(svg)
	var detail bytes.Buffer
	command.Stderr = &detail
	if err := command.Run(); err != nil {
		// rsvg-convert may have left a half written file behind.
		os.Remove(out)
		if message := oneLine(detail.String()); message != "" {
			return fmt.Errorf("rsvg-convert: %s", message)
		}
		return fmt.Errorf("rsvg-convert: %w", err)
	}
	return nil
}

func fail(stderr io.Writer, err error) int {
	fmt.Fprintf(stderr, "avatar: %s\n", oneLine(err.Error()))
	return 1
}

// misuse is a bad invocation: the same one line, but exit 2 so a script can
// tell it apart from a run that failed.
func misuse(stderr io.Writer, err error) int {
	fail(stderr, err)
	return 2
}

// styleNames is "beam, bauhaus, ring" for the help and the unknown variant
// answer, so the list of styles lives in one place.
func styleNames() string {
	names := make([]string, len(styles))
	for index, style := range styles {
		names[index] = string(style)
	}
	return strings.Join(names, ", ")
}

func usageText() string {
	return "usage: avatar NAME --out PATH [--variant " + styleNames() + "] [--colors #a,#b,#c]\n"
}

// oneLine keeps an error message to the single line the caller prints.
func oneLine(text string) string {
	return strings.Join(strings.Fields(text), " ")
}
