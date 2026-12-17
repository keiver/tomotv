# External Dependencies

Packages kept in their own repository and installed from npm.

## expo-tvos-search

The native tvOS search screen (SwiftUI `.searchable`).

- **Repository:** [github.com/keiver/expo-tvos-search](https://github.com/keiver/expo-tvos-search)
- **Installed from:** the npm registry, at the range in `package.json`
- **Used in:** `app/(tabs)/search.tsx`, which imports `TvosSearchView` and `isNativeSearchAvailable`
- **Local modifications:** none; there is no patch for it in `patches/`

### Changing it

1. Change the package in its own repository and publish it.
2. In TomoTV, `npm run lib` reinstalls the latest published version and prebuilds tvOS.

To try an unpublished change, point `package.json` at a branch, commit or tag:

```json
"expo-tvos-search": "github:keiver/expo-tvos-search#branch-name"
```
