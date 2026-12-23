# Add a theme to the portal

A theme of the portal is a folder with data and CSS. The proxy serves the files and the portal reads them, so adding one needs no build.

This page covers the proxy. The [theme reference of the portal](https://github.com/SEAMWARE/BAE-Frontend/blob/main/docs/themes/README.md)
describes what goes in the folder: every key of `theme.json`, the colors and the translations.

## The files

```
/opt/themes/             the directory named in web.themesDir
  acme/                  one folder per theme; its name is the id of the theme
    theme.json           required
    theme.css            optional, named by "stylesheet" in theme.json
    i18n/
      en.json            optional, listed in "i18n" in theme.json
      es.json            optional, listed in "i18n" in theme.json
    assets/              optional: logos, favicon, backgrounds, fonts
```

The name of the folder has lowercase letters, digits and hyphens.

## Steps

1. Copy the [example theme](https://github.com/SEAMWARE/BAE-Frontend/tree/main/docs/themes/example) to a directory of the server and
   change it as the reference explains.
2. Start the proxy with the directory and the name of the theme:

   ```
   BAE_WEB__THEMES_DIR=/opt/themes
   BAE_LP_THEME=acme
   ```

3. Open the portal.

With Docker Compose, mount the directory:

```yaml
proxy:
  image: <registry>/biz-ecosystem-logic-proxy:<tag>
  volumes:
    - ./themes:/opt/themes
  environment:
    - BAE_WEB__THEMES_DIR=/opt/themes
    - BAE_LP_THEME=acme
```

## On Kubernetes

The theme has to reach the pod as a directory. There are two ways, and the proxy needs no different configuration for either beyond
`BAE_WEB__THEMES_DIR` and the name of the theme. Check that your chart lets you add volumes and init containers to the proxy.

| | ConfigMap | Image with the theme |
|---|---|---|
| Size | Up to 1 MiB in total | No practical limit |
| Fits | Colors, texts and SVG logos | Themes with photos or fonts |
| To change it | Update the ConfigMap | Build an image and change its tag |

### With a ConfigMap

A key of a ConfigMap cannot contain `/`, so `items` rebuilds the folders of the theme:

```bash
kubectl create configmap acme-theme \
  --from-file=theme.json=acme/theme.json \
  --from-file=theme.css=acme/theme.css \
  --from-file=es.json=acme/i18n/es.json \
  --from-file=logo.svg=acme/assets/logo.svg
```

```yaml
containers:
  - name: proxy
    env:
      - { name: BAE_WEB__THEMES_DIR, value: /opt/themes }
      - { name: BAE_LP_THEME, value: acme }
    volumeMounts:
      - { name: themes, mountPath: /opt/themes, readOnly: true }
volumes:
  - name: themes
    configMap:
      name: acme-theme
      items:
        - { key: theme.json, path: acme/theme.json }
        - { key: theme.css, path: acme/theme.css }
        - { key: es.json, path: acme/i18n/es.json }
        - { key: logo.svg, path: acme/assets/logo.svg }
```

Every file of the theme needs its line in `items`. An image that does not fit can stay out of the ConfigMap, because the paths under
`assets` in `theme.json` also accept `https:` URLs.

Kubernetes updates the mounted files some time after the ConfigMap changes, and browsers see them when they reload. Do not mount it with
`subPath`, which never updates.

### With an image

Build an image that only holds the themes, from a directory with one folder per theme:

```dockerfile
FROM busybox:1.36
COPY themes/ /themes/
```

An init container copies them to a volume that the proxy reads:

```yaml
initContainers:
  - name: theme
    image: <registry>/acme-theme:1.0.0
    command: ["sh", "-c", "cp -r /themes/. /opt/themes/"]
    volumeMounts:
      - { name: themes, mountPath: /opt/themes }
containers:
  - name: proxy
    env:
      - { name: BAE_WEB__THEMES_DIR, value: /opt/themes }
      - { name: BAE_LP_THEME, value: acme }
    volumeMounts:
      - { name: themes, mountPath: /opt/themes, readOnly: true }
volumes:
  - name: themes
    emptyDir: {}
```

## Configuration

| Key | Variable | What it is |
|---|---|---|
| `web.themesDir` | `BAE_WEB__THEMES_DIR` | The directory with your themes. A relative path is read from the working directory. Empty, there are only the themes of the portal. |
| `portal.theme` | `BAE_PORTAL__THEME`, or `BAE_LP_THEME` | The theme in use. The proxy sends it to the portal in `GET /config`. Empty, the portal uses `bae`. |

## Where a theme is loaded from

The portal asks for `/themes/<theme>/theme.json`. The proxy looks for the file in this order:

1. `web.themesDir`.
2. The `themes` folder of the portal it serves: the `@seamware/bae-frontend` package, or `web.staticFiles`. `dome` comes from here.

A folder of yours with the name of a theme of the portal replaces it. `bae` cannot be replaced: it is built into the portal, requests no
files and is the base of every other theme.

Everything in the directory is public. Do not put secrets in it.

## When the theme does not show

- A warning in the log of the proxy at start-up says that there is no `theme.json` for the configured theme.
- A warning in the console of the browser says why the portal rejected the file.

In both cases the portal uses `bae`. The portal needs to be a version of `@seamware/bae-frontend` that loads themes at runtime.
