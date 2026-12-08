# Vendored boring-avatars-go

This directory is a partial copy of
https://github.com/sig-0/boring-avatars-go, taken at commit
`55017c0dcdf1ff909cc7631135c39b29d85b1ade`, committed 2026-05-04, the tip
of `main` when the copy was taken (`Bump golang.org/x/sync from 0.18.0 to
0.19.0 in the golang-x group (#24)`).

Upstream is Apache-2.0. `LICENSE` in this directory is the upstream license,
copied unchanged.

## What was kept

| file | upstream path |
| --- | --- |
| `avatars.go` | `avatars/avatars.go` |
| `util.go` | `avatars/util.go` |
| `beam.go` | `avatars/beam.go` |
| `bauhaus.go` | `avatars/bauhaus.go` |
| `ring.go` | `avatars/ring.go` |

`util.go`, `beam.go`, `bauhaus.go` and `ring.go` are byte for byte upstream.
They hold the shared helpers (`NameToID`, `IDToDigit`, `IDToBoolean`,
`IDToPoint`, `Contrast`), the `Style` and `Palette` types, `DefaultPalette`,
and the three generators.

## What was dropped

The marble, pixel and sunset generators, their tests, the HTTP server
(`server/`), the command line and config (`cmd/`), the Dockerfiles, the CI
workflows, the README, `go.mod` and `go.sum`. Nothing here speaks HTTP or reads
configuration, so the module has no dependencies outside the standard library.

## What was changed

Only `avatars.go`:

- the `Marble`, `Pixel` and `Sunset` style constants are gone, and
  `ValidStyle` accepts only the three kept styles
- `Generate` returns `(string, error)` and answers `ErrUnknownStyle` instead of
  falling back to marble, so a caller cannot get a style it did not ask for

The generated SVG markup is unchanged, so the same name and palette produce the
same picture as upstream.
