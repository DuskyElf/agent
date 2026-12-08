// Vendored from github.com/sig-0/boring-avatars-go at 55017c0 and trimmed to
// the beam, bauhaus and ring styles. See NOTICE.md beside this file.
package avatars

import (
	"errors"
)

var ErrUnknownStyle = errors.New("unknown style")

type (
	// Style represents a distinct avatar style
	Style string

	// Palette is the hex color palette
	Palette []string
)

var DefaultPalette = Palette{
	"#FFB703", "#219EBC", "#8ECAE6", "#023047", "#FB8500",
}

const (
	Beam    Style = "beam"
	Bauhaus Style = "bauhaus"
	Ring    Style = "ring"
)

// Generate generates an avatar based on the requested style and params
func Generate(
	style Style,
	name string,
	palette Palette,
	size int,
	square bool,
) (string, error) {
	switch style {
	case Beam:
		return GenerateBeam(name, palette, size, square), nil
	case Bauhaus:
		return GenerateBauhaus(name, palette, size, square), nil
	case Ring:
		return GenerateRing(name, palette, size, square), nil
	default:
		return "", ErrUnknownStyle
	}
}

// ValidStyle checks if the style is a valid boring avatar variant
func ValidStyle(style Style) bool {
	switch style {
	case Beam, Bauhaus, Ring:
		return true
	default:
		return false
	}
}
