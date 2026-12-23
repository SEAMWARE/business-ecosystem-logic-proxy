# Development environment

A Docker Compose file with the proxy and what it needs to be tried by hand:

| Service | Address | What it is |
|---|---|---|
| `proxy` | http://localhost:8004 | The proxy, built from [`docker/Dockerfile`](../docker/Dockerfile) |
| `mongo` | localhost:27017 | The database of the proxy |
| `tmforum` | http://localhost:8081 | The TMForum APIs (all in one process), over `scorpio` and `postgis` |
| `keycloak` | http://keycloak.localhost:8180 | The login, with the realm [`bae`](./keycloak/bae-realm.json) |

It is for development: the secrets are in the compose file and the users of the realm have a known password.

## Start it

```
docker compose up --build
```

Open http://localhost:8004 and log in with one of the users of the realm, all with the password `password`:

| User | Roles |
|---|---|
| `customer` | customer |
| `seller` | seller |
| `admin` | admin, seller, customer |

The administration console of Keycloak is at http://keycloak.localhost:8180 (`admin` / `admin`).

To stop it, `docker compose down`; add `-v` to also delete the data of MongoDB and PostgreSQL.

## Notes

- The proxy builds the login URL and calls the realm with the same address (`auth.idp.server`). `keycloak.localhost` is
  127.0.0.1 for the browser, and the proxy container reaches it through `extra_hosts`, so nothing is needed in `/etc/hosts`.
- The charging backend and the other services the proxy can use are not here; the routes that need them answer with an error.
- Any setting of the proxy is an environment variable of the `proxy` service (`BAE_<SECTION>__<KEY>`, see
  [`config/default.yaml`](../config/default.yaml)).
- The images of Keycloak, Scorpio, PostGIS and the TMForum APIs can be changed with `KEYCLOAK_IMAGE`, `SCORPIO_IMAGE`,
  `POSTGIS_IMAGE` and `TMFORUM_IMAGE`.
