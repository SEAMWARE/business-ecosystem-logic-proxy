# Add a theme to the portal

A theme of the portal is a folder with data and CSS. The proxy only serves the files; the portal reads them.

1. Copy the [example theme](https://github.com/SEAMWARE/BAE-Frontend/tree/main/docs/themes/example) to a directory of the server, keeping
   one folder per theme. The name of the folder is the `id` of the theme, in lowercase letters, digits and hyphens:

   ```
   /opt/themes/
     acme/
       theme.json
       theme.css     optional
       i18n/         optional
       assets/
   ```

2. Start the proxy with the directory and the name of the theme:

   ```
   BAE_WEB__THEMES_DIR=/opt/themes
   BAE_LP_THEME=acme
   ```

3. Open the portal. A theme that is missing shows as a warning in the log of the proxy at start-up; one that is not valid shows as a
   warning in the console of the browser. In both cases the portal uses its default theme, `bae`.

The files are served under `/themes`, before those the portal brings, so a folder here replaces the theme of the same name (`dome`).
`bae` cannot be replaced: it is built into the portal, and every theme extends it.

Everything in the directory is public. Do not put secrets in it.

The fields of `theme.json` and the colors a theme can set are in the
[guide of the portal](https://github.com/SEAMWARE/BAE-Frontend#application-theming-system).

The portal needs to be a version of `@seamware/bae-frontend` that loads themes at runtime.
