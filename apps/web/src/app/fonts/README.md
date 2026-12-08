# Self-hosted fonts

These WOFF2 files come from the official Google Fonts CSS API. Each family
directory includes its SIL Open Font License. The source asset revisions are
Geist v5, Geist Mono v6, Newsreader v26, Noto Sans SC v41, and Noto Serif SC v36.

`layout.tsx` preloads the Latin Geist, Geist Mono, and Newsreader faces.
Newsreader includes both styles and the optical-size axis. `subsets.css`
keeps the upstream Unicode ranges for additional scripts and the two Noto SC
families. The browser fetches those slices only when it needs their glyphs.
The Noto slices total about 10 MiB on disk across both families.
