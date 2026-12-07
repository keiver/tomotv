---
paths:
  - "services/jellyfin/**"
  - "services/jellyfinApi.ts"
  - "contexts/AuthContext.tsx"
---

# Jellyfin calls and auth

## Where the code lives

- Auth: `contexts/AuthContext.tsx` `AuthProvider`, `useAuth`; `services/jellyfin/auth.ts`, `services/jellyfin/accounts.ts`.

## Platform Facts

- Jellyfin auth in URLs is `ApiKey=` (lowercase `api_key` 401s on Jellyfin 12). Never rename the SecureStore key `jellyfin_api_key`.
- Item ids are MD5(type + path): identical across servers. State keyed only by id survives a server switch; scope it to the session.
- Jellyfin attaches a sidecar only when its filename starts with the video's full filename then `.`.
- HTTP is allowed to all networks (HTTPS recommended for public servers: HTTP sends credentials in plaintext). Only Jellyfin servers are supported.
