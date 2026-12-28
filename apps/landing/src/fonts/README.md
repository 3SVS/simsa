# Self-hosted fonts

These `.woff2` files are the Latin-subset variable fonts from the `@fontsource-variable/*`
packages (v6), copied into the repo so the build never fetches from Google Fonts
(the fetch failed intermittently in CI). All are licensed under the SIL Open Font
License 1.1 (OFL-1.1): https://openfontlicense.org

To update: `npm pack @fontsource-variable/<name>` and copy `files/<name>-latin-wght-*.woff2`.
