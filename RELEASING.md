# Release procedure

1. Update `package.json`, `CHANGELOG.md`, `INSTALL.txt`, README release reference, and the source archive notes together. Do not reuse a published version/tag.
2. Run on Node 23.6 and current Node 24: `npm test`, `npm run poke`, `node scripts/smoke.mjs`, and strict `tsc` using the versions pinned in `.github/workflows/release.yml`. Run `npm run test:live` against an explicitly selected, already loaded model if one is available. Do not mark external web-search blocking as a passing search result.
3. Run `python scripts/release.py`; test both archives; inspect the ZIP file lists and SHA-256. Release artifacts are immutable: bump the package version if an artifact already exists and differs.
4. Create a signed-off annotated tag matching `legacy-v<package.json version>` and push the tag. GitHub Actions runs the platform matrix, builds both archives, and opens a **draft** release with checksum files.
5. Inspect the source/application archives, checksum, workflow run, changelog, and draft release page. Publish the draft after review.

Do not add credentials, generated reports, model data, `node_modules`, or the `dist/` artifacts to the Git source commit. Attach the release ZIPs and checksums to the GitHub release instead.
