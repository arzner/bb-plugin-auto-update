# Releasing

A new `version` in `package.json` that reaches `main` is a release: after
`check` and `livecheck`, CI tags the commit `vX.Y.Z` and publishes a GitHub
release. The bb marketplace reads the listing from that tag.

1. Set `version` in `package.json` and run `npm install`.
2. Add `## X.Y.Z (bb A.B.C)` on top of `CHANGELOG.md`; it becomes the release notes.
3. If the interface changed, commit and run `npm run livecheck -- --images`. It
   captures `screenshots/`, `docs/hero.png` and `docs/social-preview.png` from the
   throwaway bbs. Look at every image before committing it.
4. Open a pull request and wait for CI.

The maintainer uploads `docs/social-preview.png` under Settings → Social preview.

Marketplace verdict, usually within 30 minutes of the release:

```sh
curl -s https://getbb.app/marketplace/index/v1/report.json | jq '.sources["github:arzner/bb-plugin-auto-update"]'
```
