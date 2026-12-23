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

In a container, mount the directory:

```yaml
proxy:
  image: <registry>/biz-ecosystem-logic-proxy:<tag>
  volumes:
    - ./themes:/opt/themes
  environment:
    - BAE_WEB__THEMES_DIR=/opt/themes
    - BAE_LP_THEME=acme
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
